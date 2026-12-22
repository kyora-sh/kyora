use super::fs::{self, failed};
use super::tar::{self, Header, Kind};
use super::windows_names::WindowsNames;
use crate::core::output::{Error, Result};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

/// skipped when the directory is not a git repo, where .gitignore would have said so
const SKIP_DIRS: [&str; 5] = [".git", "node_modules", "target", ".venv", "dist"];
const CHUNK: usize = 256 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Git,
    Walk,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Git => "git",
            Self::Walk => "walk",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Entry {
    /// its path in the archive, with `/` between the parts
    pub rel: String,
    pub abs: PathBuf,
    pub kind: Kind,
    pub mode: u32,
    /// a regular file's size, 0 for anything else
    pub size: u64,
    pub mtime: i64,
    /// a symlink's target, and whether that is outside the upload
    link: Option<(String, bool)>,
    /// the file's device and inode
    id: (u64, u64),
    /// fails the upload when another file is at the path by the time it is packed
    pub verify_identity: bool,
}

impl Entry {
    fn new(rel: String, abs: PathBuf, stats: &Metadata) -> Self {
        let kind = kind(stats);
        Self {
            rel,
            abs,
            kind,
            mode: mode(stats),
            size: if kind == Kind::File { stats.len() } else { 0 },
            mtime: mtime(stats),
            link: None,
            id: id(stats),
            verify_identity: false,
        }
    }

    pub fn read(rel: String, abs: PathBuf) -> io::Result<Self> {
        let stats = std::fs::symlink_metadata(&abs)?;
        Ok(Self::new(rel, abs, &stats))
    }
}

/// what an upload sends, sorted by path
#[derive(Clone, Debug)]
pub struct Listing {
    pub mode: Mode,
    /// shared with the threads that pack them; change them through `Arc::make_mut`
    pub entries: Arc<Vec<Entry>>,
    /// file bytes before compression
    pub bytes: u64,
    /// files in git's index that are behind a symlink, and so left out of the entries
    pub behind_links: Vec<PathBuf>,
}

impl Listing {
    fn new(mode: Mode, entries: Vec<Entry>, behind_links: Vec<PathBuf>) -> Self {
        let mut listing = Self {
            mode,
            entries: Arc::new(entries),
            bytes: 0,
            behind_links,
        };
        listing.settle();
        listing
    }

    fn settle(&mut self) {
        let order = |a: &Entry, b: &Entry| a.rel.encode_utf16().cmp(b.rel.encode_utf16());
        Arc::make_mut(&mut self.entries).sort_by(order);
        self.bytes = self.entries.iter().map(|entry| entry.size).sum();
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// keeps the entries whose path is wanted
    pub fn retain(&mut self, mut keep: impl FnMut(&str) -> bool) {
        Arc::make_mut(&mut self.entries).retain(|entry| keep(&entry.rel));
        self.settle();
    }

    pub fn add(&mut self, entries: impl IntoIterator<Item = Entry>) {
        Arc::make_mut(&mut self.entries).extend(entries);
        self.settle();
    }

    /// why a Windows sandbox can't take these files: its agent's own rule, over the whole listing
    pub fn windows_fault(&self) -> Option<String> {
        let mut names = WindowsNames::default();
        let fault = (self.entries.iter())
            .find_map(|entry| names.fault(&entry.rel, entry.kind == Kind::Dir))?;
        Some(format!("a Windows sandbox can't take these files: {fault}"))
    }
}

fn kind(stats: &Metadata) -> Kind {
    if stats.is_symlink() {
        Kind::Symlink
    } else if stats.is_dir() {
        Kind::Dir
    } else if stats.is_file() {
        Kind::File
    } else {
        Kind::Other
    }
}

/// setuid, setgid and sticky mean nothing in the guest; exec bits are the point
#[cfg(unix)]
fn mode(stats: &Metadata) -> u32 {
    std::os::unix::fs::MetadataExt::mode(stats) & 0o777
}
#[cfg(windows)]
fn mode(stats: &Metadata) -> u32 {
    if stats.permissions().readonly() {
        0o444
    } else {
        0o666
    }
}

#[cfg(unix)]
pub fn id(stats: &Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (stats.dev(), stats.ino())
}
#[cfg(windows)]
pub fn id(stats: &Metadata) -> (u64, u64) {
    use std::os::windows::fs::MetadataExt;
    (stats.creation_time(), 0)
}

fn mtime(stats: &Metadata) -> i64 {
    let Ok(at) = stats.modified() else { return 0 };
    match at.duration_since(UNIX_EPOCH) {
        Ok(since) => since.as_secs() as i64,
        Err(before) => -(before.duration().as_secs_f64().ceil() as i64),
    }
}

/// how a git command ended; one that never started failed with the reason
#[derive(Debug, Default)]
pub struct Git {
    pub ok: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Clone, Copy, Default)]
pub struct GitOptions<'a> {
    pub cancel: Option<&'a CancellationToken>,
    /// a home of its own: none of the user's or the system's config, no `GIT_*` variable pointing it elsewhere
    pub home: Option<&'a Path>,
    pub stdin: Option<&'a str>,
}

/// what keeps git to the objects and refs a repository holds: it has no transport, and fetches no object that is missing
pub const LOCAL_ONLY: [(&str, &str); 2] =
    [("GIT_NO_LAZY_FETCH", "1"), ("GIT_ALLOW_PROTOCOL", "none")];

/// Git with the user's config but never their fsmonitor, on what the repository holds: it has no transport, and fetches no
/// object that is missing. It is killed when dropped.
pub fn git_command(args: &[&str], cwd: &Path, home: Option<&Path>) -> Command {
    let mut command = Command::new("git");
    if let Some(home) = home {
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("GIT_") {
                command.env_remove(name);
            }
        }
        command
            .env("HOME", home)
            .env("XDG_CONFIG_HOME", home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_NO_REPLACE_OBJECTS", "1");
    }
    command
        .args(["-c", "core.fsmonitor=false"])
        .args(args)
        .current_dir(cwd)
        // no index.lock from the refresh ls-files does, so the user's own git is never blocked
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .envs(LOCAL_ONLY)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

/// runs git in `cwd`; only a cancelled call is an error
pub async fn git(args: &[&str], cwd: &Path, options: GitOptions<'_>) -> Result<Git> {
    let mut command = git_command(args, cwd, options.home);
    if options.stdin.is_some() {
        command.stdin(Stdio::piped());
    }
    let run = async {
        let mut child = command.spawn()?;
        let pipe = child.stdin.take();
        let feed = async {
            if let (Some(mut pipe), Some(text)) = (pipe, options.stdin) {
                pipe.write_all(text.as_bytes()).await?;
            }
            io::Result::Ok(())
        };
        let (fed, output) = tokio::join!(feed, child.wait_with_output());
        let output = output?;
        if output.status.success() {
            fed?;
        }
        io::Result::Ok(Git {
            ok: output.status.success(),
            code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        })
    };
    let ended = match options.cancel {
        Some(cancel) => tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(Error::Interrupted),
            ended = run => ended,
        },
        None => run.await,
    };
    Ok(ended.unwrap_or_else(|error| Git {
        stderr: format!("spawn git {}", fs::code(&error)),
        ..Git::default()
    }))
}

/// what to do about a git failure in a partial clone, which may lack the objects it needed; empty in any other repo
pub async fn partial_clone_hint(dir: &Path, options: GitOptions<'_>) -> Result<&'static str> {
    let args = ["config", "--get-regexp", r"^remote\..*\.promisor$"];
    Ok(if git(&args, dir, options).await?.ok {
        "; this is a partial clone, get the objects it lacks with git fetch --refetch --no-filter"
    } else {
        ""
    })
}

fn exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Git mode whenever git recognises the directory. Inside a repo git cannot read (not installed, dubious ownership, a
/// broken .git) we stop rather than walk, because walking would upload exactly what .gitignore keeps out: .env files,
/// keys, local credentials. `--no-git` is the explicit way to walk anyway.
async fn pack_mode(dir: &Path, use_git: bool) -> Result<Mode> {
    if !use_git {
        return Ok(Mode::Walk);
    }
    let asked = git(
        &["rev-parse", "--is-inside-work-tree"],
        dir,
        GitOptions::default(),
    )
    .await?;
    if asked.ok && asked.stdout.trim() == "true" {
        return Ok(Mode::Git);
    }
    // a directory, or a file in worktrees and submodules
    let Some(repo) = dir.ancestors().find(|dir| exists(&dir.join(".git"))) else {
        return Ok(Mode::Walk);
    };
    let reason = match asked.stderr.lines().next() {
        _ if asked.ok => "git says it is not a work tree",
        None | Some("") => "git failed",
        Some(line) => line,
    };
    Err(Error::failed(format!(
        "{} is in the git repo at {}, but git could not list its files ({reason}). Nothing was uploaded, since .gitignore could not be applied; fix git, or pass --no-git to upload everything except {}",
        dir.display(),
        repo.display(),
        SKIP_DIRS.join(", ")
    )))
}

/// A path git itself never puts in an index: one that leaves the directory, or is in a .git. Windows has more names for
/// those: it drops dots and spaces at the end, and has short ones.
fn unusable(path: &str, windows: bool) -> bool {
    if windows && path.contains(['\\', ':']) {
        return true;
    }
    path.split('/').any(|part| {
        let part = part.to_ascii_lowercase();
        if !windows {
            return matches!(&*part, "" | "." | ".." | ".git");
        }
        let name = part.trim_end_matches(['.', ' ']);
        let short = name.split_once('~').is_some_and(|(stem, count)| {
            let hash = stem.strip_prefix("gi").unwrap_or_default();
            let hashed = hash.len() == 4 && hash.bytes().all(|c| c.is_ascii_hexdigit());
            let counted = !count.is_empty() && count.bytes().all(|c| c.is_ascii_digit());
            counted && (stem == "git" || hashed)
        });
        matches!(name, "" | ".git") || short
    })
}

/// whether every directory above `path` in `dir` is one itself, not a link to one; `known` keeps what was looked up
fn in_directory(dir: &Path, path: &str, known: &mut HashMap<String, bool>) -> bool {
    let Some((parent, _)) = path.rsplit_once('/') else {
        return true;
    };
    if let Some(real) = known.get(parent) {
        return *real;
    }
    let real = path.match_indices('/').all(|(end, _)| {
        let above = &path[..end];
        known.get(above).copied().unwrap_or_else(|| {
            let stats = std::fs::symlink_metadata(dir.join(above));
            let real = stats.is_ok_and(|stats| stats.is_dir());
            known.insert(above.to_owned(), real);
            real
        })
    });
    known.insert(parent.to_owned(), real);
    real
}

struct Repo {
    dir: PathBuf,
    prefix: String,
    /// the repo around it, by its place in the list
    outer: Option<usize>,
    /// it, or a repo it is in, when untracked there, and the place of the repo that has it so
    untracked: Option<(String, usize)>,
}

/// Tracked plus untracked-but-not-ignored files, exactly what `git status` would consider part of the worktree. Submodules
/// and nested repos show up as a single directory entry, so those are listed with their own git; what is untracked there is
/// held to the ignore rules of the repos around it as well.
fn git_entries(dir: &Path, runtime: &Handle) -> Result<(Vec<Entry>, Vec<PathBuf>)> {
    const LIST: [&str; 6] = [
        "ls-files",
        "-z",
        "-t",
        "--cached",
        "--others",
        "--exclude-standard",
    ];
    let (mut entries, mut behind_links) = (Vec::new(), Vec::new());
    // each with what is untracked, the file or a repo it is in, and the repo that has it so
    let mut untracked: Vec<(Entry, String, usize)> = Vec::new();
    let mut repos = vec![Repo {
        dir: dir.to_owned(),
        prefix: String::new(),
        outer: None,
        untracked: None,
    }];
    let mut at = 0;
    while let Some(repo) = repos.get(at) {
        let (dir, prefix, around) = (
            repo.dir.clone(),
            repo.prefix.clone(),
            repo.untracked.clone(),
        );
        let listed = runtime.block_on(git(&LIST, &dir, GitOptions::default()))?;
        if !listed.ok {
            return Err(git_failed("ls-files", &dir, &listed, runtime));
        }
        let (mut seen, mut known) = (HashSet::new(), HashMap::new());
        for listed in listed.stdout.split('\0') {
            // `H path`, or `? path` for an untracked one
            let Some((tag, path)) = listed.split_once(' ') else {
                continue;
            };
            let path = path.trim_end_matches('/');
            if path.is_empty() || !seen.insert(path) {
                continue;
            }
            if tag != "?" && unusable(path, cfg!(windows)) {
                return Err(Error::failed(format!(
                    "{}: git's index names {}, which is no path for a file in it; nothing was uploaded",
                    dir.display(),
                    serde_json::Value::from(path)
                )));
            }
            // behind a symlink that took a directory's place it is deleted, as git status says
            if !in_directory(&dir, path, &mut known) {
                behind_links.extend(Some(dir.join(path)).filter(|path| exists(path)));
                continue;
            }
            // gone from the worktree but still in the index
            let Ok(entry) = Entry::read(format!("{prefix}{path}"), dir.join(path)) else {
                continue;
            };
            let place = if tag == "?" {
                Some((entry.rel.clone(), at))
            } else {
                around.clone()
            };
            if entry.kind == Kind::Dir && exists(&entry.abs.join(".git")) {
                repos.push(Repo {
                    dir: entry.abs,
                    prefix: format!("{}/", entry.rel),
                    outer: Some(at),
                    untracked: place,
                });
            } else if let Some((path, repo)) = place {
                untracked.push((entry, path, repo));
            } else {
                entries.push(entry);
            }
        }
        at += 1;
    }

    let mut asked = vec![BTreeSet::new(); repos.len()];
    for (_, path, repo) in &untracked {
        let mut outer = repos[*repo].outer;
        while let Some(at) = outer {
            asked[at].insert(&path[repos[at].prefix.len()..]);
            outer = repos[at].outer;
        }
    }
    let mut ignored = HashSet::new();
    for (repo, paths) in repos.iter().zip(&asked) {
        if paths.is_empty() {
            continue;
        }
        // `./`, so that a name such as `:x` is not read as pathspec magic
        let paths: String = paths.iter().flat_map(|path| ["./", path, "\0"]).collect();
        let options = GitOptions {
            stdin: Some(&paths),
            ..GitOptions::default()
        };
        let args = ["check-ignore", "--no-index", "-z", "--stdin"];
        let found = runtime.block_on(git(&args, &repo.dir, options))?;
        // 1 is for none of them
        if !found.ok && found.code != Some(1) {
            return Err(git_failed("check-ignore", &repo.dir, &found, runtime));
        }
        let paths = found.stdout.split('\0');
        let paths = paths.filter_map(|path| path.strip_prefix("./"));
        ignored.extend(paths.map(|path| format!("{}{path}", repo.prefix)));
    }
    untracked.retain(|(_, path, _)| !ignored.contains(path));
    entries.extend(untracked.into_iter().map(|(entry, ..)| entry));
    Ok((entries, behind_links))
}

fn git_failed(command: &str, dir: &Path, done: &Git, runtime: &Handle) -> Error {
    match runtime.block_on(partial_clone_hint(dir, GitOptions::default())) {
        Ok(hint) => Error::failed(format!(
            "git {command} failed in {}: {}{hint}",
            dir.display(),
            done.stderr
        )),
        Err(error) => error,
    }
}

/// where the symlinks lead, each through the others
fn read_links(entries: &mut [Entry]) {
    let links: HashMap<String, String> = entries
        .iter()
        .filter(|entry| entry.kind == Kind::Symlink)
        .filter_map(|entry| {
            let target = std::fs::read_link(&entry.abs).ok()?;
            let mut target = target.to_string_lossy().into_owned();
            if cfg!(windows) {
                target = target.replace('\\', "/");
            }
            Some((entry.rel.clone(), target))
        })
        .collect();
    for entry in entries {
        entry.link = links.get(&entry.rel).map(|target| {
            let outside = fs::link_leads_out(&entry.rel, target, &links);
            (target.clone(), outside)
        });
    }
}

fn walk_entries(root: &Path) -> Result<Vec<Entry>> {
    let mut entries = Vec::new();
    let mut dirs = vec![(root.to_owned(), String::new())];
    while let Some((dir, prefix)) = dirs.pop() {
        for found in std::fs::read_dir(&dir).map_err(failed("scandir", &dir))? {
            let found = found.map_err(failed("scandir", &dir))?;
            let name = found.file_name().to_string_lossy().into_owned();
            let Ok(entry) = Entry::read(format!("{prefix}{name}"), dir.join(&name)) else {
                continue;
            };
            if entry.kind == Kind::Dir {
                if SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                dirs.push((entry.abs.clone(), format!("{}/", entry.rel)));
            }
            entries.push(entry);
        }
    }
    Ok(entries)
}

/// The files of `dir` an upload sends: what git tracks or would (`git`), or all but the directories never worth sending.
pub async fn list_files(dir: &Path, git: bool) -> Result<Listing> {
    if !std::fs::symlink_metadata(dir).is_ok_and(|stats| stats.is_dir()) {
        return Err(Error::failed(format!(
            "{} is not a directory",
            dir.display()
        )));
    }
    let mode = pack_mode(dir, git).await?;
    let (dir, runtime) = (dir.to_owned(), Handle::current());
    let listed = tokio::task::spawn_blocking(move || {
        let (mut entries, behind_links) = match mode {
            Mode::Git => git_entries(&dir, &runtime)?,
            Mode::Walk => (walk_entries(&dir)?, Vec::new()),
        };
        read_links(&mut entries);
        Ok(Listing::new(mode, entries, behind_links))
    });
    listed
        .await
        .unwrap_or_else(|error| Err(Error::failed(error.to_string())))
}

/// a file swapped for a symlink since it was listed is not followed, one swapped for a pipe not waited on
pub fn open(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        libc::O_NOFOLLOW | libc::O_NONBLOCK,
    );
    options.open(path)
}

/// Writes the entries as a tar. Nothing is read from the disk before `out` takes what came before it.
pub fn pack<'a>(
    entries: impl Iterator<Item = &'a Entry>,
    out: &mut impl Write,
    warn: &dyn Fn(String),
) -> io::Result<()> {
    let mut buffer = vec![0; CHUNK];
    for entry in entries {
        let header = Header {
            name: &entry.rel,
            kind: entry.kind,
            link: "",
            mode: entry.mode,
            size: 0,
            mtime: entry.mtime,
        };
        match entry.kind {
            Kind::Dir => {
                let name = format!("{}/", entry.rel);
                let mode = entry.mode | 0o700;
                tar::write_header(
                    out,
                    &Header {
                        name: &name,
                        mode,
                        ..header
                    },
                )?;
            }
            Kind::Symlink => {
                let Some((link, outside)) = &entry.link else {
                    continue;
                };
                if *outside {
                    warn(format!(
                        "skipped symlink {} -> {link}: it points outside the upload",
                        entry.rel
                    ));
                    continue;
                }
                tar::write_header(
                    out,
                    &Header {
                        link,
                        mode: 0o777,
                        ..header
                    },
                )?;
            }
            Kind::File => pack_file(entry, out, &mut buffer, warn)?,
            Kind::Hardlink | Kind::Other => {}
        }
    }
    tar::write_end(out)
}

fn pack_file(
    entry: &Entry,
    out: &mut impl Write,
    buffer: &mut [u8],
    warn: &dyn Fn(String),
) -> io::Result<()> {
    let name = &entry.rel;
    let mut file = match open(&entry.abs) {
        Ok(file) => file,
        Err(error) => {
            warn(format!("skipped {name}: {}", fs::code(&error)));
            return Ok(());
        }
    };
    let stats = file.metadata()?;
    if entry.verify_identity && (!stats.is_file() || id(&stats) != entry.id) {
        return Err(io::Error::other(format!("{name} changed during upload")));
    }
    if !stats.is_file() {
        warn(format!("skipped {name}: it is not a file any more"));
        return Ok(());
    }
    let size = stats.len();
    let header = Header {
        name,
        kind: Kind::File,
        link: "",
        mode: mode(&stats),
        size,
        mtime: mtime(&stats),
    };
    tar::write_header(out, &header)?;
    let mut left = size;
    while left > 0 {
        let most = left.min(buffer.len() as u64) as usize;
        let read = match file.read(&mut buffer[..most]) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            read => read?,
        };
        if read == 0 {
            warn(format!(
                "{name} shrank while it was being packed; the rest is zeros"
            ));
            io::copy(&mut io::repeat(0).take(left), out)?;
            break;
        }
        out.write_all(&buffer[..read])?;
        left -= read as u64;
    }
    tar::write_padding(out, size)
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::extract::extract;
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::sync::Mutex;

    fn write(root: &Path, name: &str, body: &str, mode: u32) {
        let path = root.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    fn names(listing: &Listing) -> Vec<&str> {
        listing.entries.iter().map(|entry| &*entry.rel).collect()
    }

    async fn run_git(args: &[&str], dir: &Path) {
        let done = git(args, dir, GitOptions::default()).await.unwrap();
        assert!(done.ok, "git {args:?}: {}", done.stderr);
    }

    #[test]
    fn the_paths_git_would_not_put_in_an_index() {
        let everywhere = [
            "/a",
            "../a",
            "a/../b",
            "a//b",
            "./a",
            ".git/config",
            "a/.GIT/b",
        ];
        let on_windows = [
            "a\\b",
            "C:/a",
            "C:a",
            "a/.. /b",
            ".git./config",
            ".git /config",
            "GIT~1/config",
            "GI0A1B~1/config",
        ];
        let fine = [
            "a",
            "a/b",
            "git~notes",
            ".gitignore",
            ".github/a",
            "a..b",
            "...a/b",
            "a/git",
        ];
        for windows in [true, false] {
            for path in everywhere {
                assert!(unusable(path, windows), "{path} {windows}");
            }
            for path in on_windows {
                assert_eq!(unusable(path, windows), windows, "{path}");
            }
            for path in fine {
                assert!(!unusable(path, windows), "{path} {windows}");
            }
        }
    }

    #[tokio::test]
    async fn a_repo_sends_what_git_status_would_show_and_a_plain_directory_all_but_build_output() {
        let dir = tempfile::tempdir().unwrap();
        let root = &dir.path().join("repo");
        write(root, "src/main.rs", "fn main() {}", 0o644);
        write(root, "untracked.txt", "new", 0o644);
        write(root, "secret.env", "TOKEN", 0o600);
        write(root, ".gitignore", "secret.env\n", 0o644);
        write(root, "target/app", "elf", 0o755);
        write(root, "gone.txt", "", 0o644);
        write(root, "nested/inner.txt", "", 0o644);
        let walked = list_files(root, false).await.unwrap();
        assert_eq!(walked.mode, Mode::Walk);
        assert_eq!(
            names(&walked),
            [
                ".gitignore",
                "gone.txt",
                "nested",
                "nested/inner.txt",
                "secret.env",
                "src",
                "src/main.rs",
                "untracked.txt"
            ]
        );
        assert_eq!(walked.bytes, 31);
        for repo in [&root.join("nested"), root] {
            run_git(&["init", "--quiet"], repo).await;
        }
        run_git(&["add", "src", "gone.txt"], root).await;
        std::fs::remove_file(root.join("gone.txt")).unwrap();
        let mut listing = list_files(root, true).await.unwrap();
        assert_eq!(listing.mode, Mode::Git);
        let tracked = [
            ".gitignore",
            "nested/inner.txt",
            "src/main.rs",
            "target/app",
            "untracked.txt",
        ];
        assert_eq!(names(&listing), tracked);
        assert_eq!(
            names(&list_files(&root.join("src"), true).await.unwrap()),
            ["main.rs"]
        );
        listing.retain(|path| path.starts_with("src/"));
        assert_eq!((listing.len(), listing.bytes), (1, 12));
        std::fs::write(root.join(".git/HEAD"), "broken").unwrap();
        let refused = list_files(root, true).await.unwrap_err().to_string();
        assert!(refused.contains("Nothing was uploaded"), "{refused}");
    }

    #[tokio::test]
    async fn an_archive_holds_the_files_as_they_are() {
        let dir = tempfile::tempdir().unwrap();
        let (root, out) = (&dir.path().join("tree"), dir.path().join("out"));
        write(root, "build.sh", "#!/bin/sh\n", 0o755);
        write(root, "big.bin", &"x".repeat(CHUNK + 700), 0o640);
        write(root, "swapped", "", 0o644);
        write(root, "went", "", 0o644);
        symlink("build.sh", root.join("link")).unwrap();
        symlink("../../outside", root.join("escape")).unwrap();
        let listing = list_files(root, false).await.unwrap();
        std::fs::remove_file(root.join("swapped")).unwrap();
        symlink("/etc/passwd", root.join("swapped")).unwrap();
        std::fs::remove_file(root.join("went")).unwrap();
        std::fs::create_dir(root.join("went")).unwrap();
        let warnings = Mutex::new(Vec::new());
        let warn = |warning| warnings.lock().unwrap().push(warning);
        let mut archive = Vec::new();
        pack(listing.entries.iter(), &mut archive, &warn).unwrap();
        assert_eq!(
            *warnings.lock().unwrap(),
            [
                "skipped symlink escape -> ../../outside: it points outside the upload",
                "skipped swapped: ELOOP",
                "skipped went: it is not a file any more"
            ]
        );
        let done = extract(&archive[..], &out, &mut str::to_owned, None);
        let done = done.unwrap_or_else(|_| panic!("the archive is whole"));
        assert_eq!(done.written, ["big.bin", "build.sh", "link"]);
        assert_eq!(
            std::fs::read(out.join("big.bin")).unwrap().len(),
            CHUNK + 700
        );
        let mode = std::fs::metadata(out.join("build.sh"))
            .unwrap()
            .permissions();
        assert_eq!(mode.mode() & 0o777, 0o755);

        let mut entry = listing.entries[1].clone();
        entry.verify_identity = true;
        pack([&entry].into_iter(), &mut io::sink(), &warn).unwrap();
        std::fs::write(root.join("new"), "").unwrap();
        std::fs::rename(root.join("new"), &entry.abs).unwrap();
        let changed = pack([&entry].into_iter(), &mut io::sink(), &warn);
        assert_eq!(
            changed.unwrap_err().to_string(),
            "build.sh changed during upload"
        );
    }
}
