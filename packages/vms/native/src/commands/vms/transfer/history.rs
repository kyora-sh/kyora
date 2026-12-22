use super::pack::{Entry, GitOptions, Listing, Mode, git, git_command, partial_clone_hint};
use crate::commands::vms::stream::{Command, collect, timeout_grace};
use crate::core::client::Api;
use crate::core::config::env;
use crate::core::output::{Error, Result};
use crate::core::units::{format_bytes, format_duration, parse_size};
use reqwest::Url;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio_util::sync::CancellationToken;

/// where the history travels inside the upload; the setup command removes it
const IMPORT: &str = ".git/kyora-import";
/// history over this size is refused before a sandbox is created; KYORA_VMS_GIT_MAX changes it
const GIT_MAX: u64 = 1 << 30;
const SETUP_TIMEOUT: Duration = Duration::from_secs(20 * 60);
/// Run in the sandbox, in the directory the tree went to, once the upload is in. `git status` and `git diff` then see the
/// local changes and untracked files as they are here. Whatever an earlier .git in that directory held goes.
///
/// $1 object format, $2 HEAD's commit, $3 its branch or "", $4 origin's URL or ""
const SETUP: &str = include_str!("setup.sh");

/// a commit to send as HEAD on a branch, with an index that is exactly its tree, instead of the repo's own HEAD and index
#[derive(Clone, Debug)]
pub struct At {
    pub commit: String,
    /// the whole ref, `refs/heads/...`
    pub branch: String,
}

#[derive(Clone, Debug)]
pub struct HistoryOptions {
    /// --git-depth: the last N commits of HEAD (at least, with a base)
    pub depth: Option<u64>,
    /// --git-base: this commit too, and every commit between it, HEAD and their merge base
    pub base: Option<String>,
    /// the bundle may be at most this big
    pub max_bytes: u64,
    pub at: Option<At>,
}

#[derive(Clone, Debug)]
pub struct Base {
    pub rev: String,
    pub sha: String,
    /// the ref it gets in the sandbox
    pub name: String,
}

/// What `--git` sends besides the tree: a git bundle made in a repository of our own, and what the setup command needs to
/// build `.git` around it. The local `.git` itself never goes up: not its config (remotes with tokens, credential
/// helpers), not its hooks. The files are removed when this is dropped.
pub struct History {
    /// the commit HEAD is at
    pub head: String,
    /// the branch HEAD is on (refs/heads/...); None when it is detached
    pub branch: Option<String>,
    pub base: Option<Base>,
    /// remote.origin.url without credentials
    origin: Option<String>,
    object_format: String,
    pub commits: usize,
    /// the history stops short of the root
    pub shallow: bool,
    /// paths staged in the sandbox as they are here, and paths taken out of its index
    pub staged: usize,
    /// the bundle's size
    pub bytes: u64,
    files: Option<TempDir>,
}

/// the most history an upload may carry: KYORA_VMS_GIT_MAX (`2G`, `500M`; a bare number is GiB), else 1 GiB
pub fn git_max() -> Result<u64> {
    let text = env("KYORA_VMS_GIT_MAX").map(|text| text.trim().to_owned());
    match text.filter(|text| !text.is_empty()) {
        Some(text) => Ok(parse_size(&text, "KYORA_VMS_GIT_MAX")? as u64),
        None => Ok(GIT_MAX),
    }
}

fn refused(message: impl std::fmt::Display) -> Error {
    Error::failed(format!("--git: {message}"))
}

/// The remote's URL as it may go into the sandbox: no userinfo (tokens sit there), no query or fragment, and only
/// transports that name a server. ssh keeps the conventional `git@` and nothing else.
fn clean_remote_url(raw: &str) -> Option<String> {
    let url = raw.trim();
    if url.is_empty() || url.contains(|c: char| c.is_whitespace() || c.is_ascii_control()) {
        return None;
    }
    let is_scheme = |scheme: &str| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && (scheme.chars()).all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    };
    let scheme = url.split_once("://").map(|(scheme, _)| scheme);
    let clean = if let Some(scheme) = scheme.filter(|scheme| is_scheme(scheme)) {
        let scheme = scheme.to_ascii_lowercase();
        if !matches!(&*scheme, "https" | "http" | "ssh" | "git") {
            return None;
        }
        let url = Url::parse(url).ok()?;
        let named = |host: &&str| !host.is_empty() && !host.starts_with('-') && !host.contains('%');
        let host = url.host_str().filter(named)?;
        let git =
            scheme == "ssh" && url.username() == "git" && url.password().unwrap_or("").is_empty();
        let user = if git { "git@" } else { "" };
        let port = url
            .port()
            .map(|port| format!(":{port}"))
            .unwrap_or_default();
        format!("{scheme}://{user}{host}{port}{}", url.path())
    } else {
        // a remote helper (ext::, fd::) or a local path
        if url.contains("::") || url.starts_with(['/', '.']) {
            return None;
        }
        // [user@]host:path, no slash before the colon; a host of one letter is a Windows drive
        let (server, path) = url.split_once(':')?;
        let path = path.split(['?', '#']).next().unwrap_or_default();
        let (user, host) = match server.split_once('@') {
            Some((user, host)) => (Some(user), host),
            None => (None, server),
        };
        let bad = |part: &str| part.is_empty() || part.contains(['@', '/']);
        let no_server = host.len() == 1 || host.starts_with('-') || host.contains('\\');
        if user.is_some_and(bad) || bad(host) || no_server || path.is_empty() {
            return None;
        }
        let user = if user == Some("git") { "git@" } else { "" };
        format!("{user}{host}:{path}")
    };
    // an @ anywhere else could be the end of a credential
    let rest = clean.strip_prefix("ssh://").unwrap_or(&clean);
    let rest = rest.strip_prefix("git@").unwrap_or(rest);
    (!rest.contains('@')).then_some(clean)
}

fn first_line(text: &str) -> Option<&str> {
    text.lines().find(|line| !line.trim().is_empty())
}

fn lines<T: AsRef<str>>(items: impl IntoIterator<Item = T>) -> String {
    let mut text = String::new();
    for item in items {
        text.push_str(item.as_ref());
        text.push('\n');
    }
    text
}

fn count(n: usize, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}

/// stdout of a git command that has to work
async fn git_out(args: &[&str], cwd: &Path, what: &str, options: GitOptions<'_>) -> Result<String> {
    let done = git(args, cwd, options).await?;
    if done.ok {
        return Ok(done.stdout);
    }
    let said =
        first_line(&done.stderr).map_or_else(|| format!("git {} failed", args[0]), str::to_owned);
    Err(refused(format_args!("{what} failed: {said}")))
}

/// a git command's stdout line by line, until `each` says to stop
async fn git_lines(
    args: &[&str],
    cwd: &Path,
    what: &str,
    options: GitOptions<'_>,
    mut each: impl FnMut(&str) -> bool,
) -> Result<()> {
    let read = async {
        let failed = |said: String| refused(format_args!("{what} failed: {said}"));
        let mut child = (git_command(args, cwd, options.home).spawn())
            .map_err(|error| failed(format!("spawn git {}", super::fs::code(&error))))?;
        let (Some(stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
            return Err(failed("git has no output".to_owned()));
        };
        let said = tokio::spawn(async move {
            let mut said = Vec::new();
            let _ = stderr.read_to_end(&mut said).await;
            String::from_utf8_lossy(&said).into_owned()
        });
        let mut lines = BufReader::new(stdout).lines();
        while let Some(line) = lines.next_line().await? {
            if !line.is_empty() && !each(&line) {
                return Ok(());
            }
        }
        let status = child.wait().await?;
        if status.success() {
            return Ok(());
        }
        let said = said.await.unwrap_or_default();
        Err(failed(first_line(&said).map_or_else(
            || format!("git exited {}", status.code().unwrap_or(1)),
            str::to_owned,
        )))
    };
    match options.cancel {
        Some(cancel) => tokio::select! {
            biased;
            () = cancel.cancelled() => Err(Error::Interrupted),
            read = read => read,
        },
        None => read.await,
    }
}

/// the symlinks in a directory and below it, or the directory itself when it is one
fn links_in(dir: PathBuf) -> Vec<PathBuf> {
    let (mut links, mut paths) = (Vec::new(), vec![dir]);
    while let Some(path) = paths.pop() {
        match path.symlink_metadata() {
            Ok(stats) if stats.is_symlink() => links.push(path),
            Ok(stats) if stats.is_dir() => {
                let found = std::fs::read_dir(path).into_iter().flatten().flatten();
                paths.extend(found.map(|found| found.path()));
            }
            _ => {}
        }
    }
    links
}

/// The history that goes up is this directory's own. A git dir that is not its `.git` has to name it, as git makes the ones
/// it puts elsewhere: a linked worktree's names the worktree's .git, a submodule's names its work tree. What git reads
/// HEAD, the index and the refs from is in the git dir, with no directory behind a link. HEAD, the base and every symbolic
/// ref end at one under refs/, as git writes them, or at one like `ORIG_HEAD` in the git dir itself.
async fn check_own_history(top: &Path, base: Option<&str>, options: GitOptions<'_>) -> Result<()> {
    let find = async |args: &[&str], cwd: &Path| {
        let found = git_out(args, cwd, "finding the repo", options).await?;
        let found = found.strip_suffix('\n').unwrap_or(&found);
        let found = cwd.join(found.strip_suffix('\r').unwrap_or(found));
        let real = found.canonicalize()?;
        Ok::<_, Error>((found, real))
    };
    let shown = |path: &Path| {
        let path = path.display().to_string();
        path.strip_prefix(r"\\?\")
            .map_or(path.clone(), str::to_owned)
    };
    let root = top.canonicalize()?;
    let (git_dir, own) = find(&["rev-parse", "--absolute-git-dir"], top).await?;
    let (_, common) = find(&["rev-parse", "--git-common-dir"], top).await?;

    if own != common {
        let named = std::fs::read_to_string(own.join("gitdir")).unwrap_or_default();
        // not from the `\\?\` form, in which Windows takes neither `/` nor `..`
        let named = super::fs::resolve(Path::new(&shown(&own)), named.trim());
        let named = named.parent().and_then(|dir| dir.canonicalize().ok());
        if own.parent() != Some(&common.join("worktrees")) || named.as_ref() != Some(&root) {
            return Err(refused(format_args!(
                "the history of {} is in {}, which does not have it as a worktree, so it is not sent; if it was moved, run git worktree repair in it",
                shown(&root),
                shown(&common)
            )));
        }
    } else if own != root.join(".git") {
        let args = ["--git-dir", ".", "rev-parse", "--show-toplevel"];
        if find(&args, &git_dir).await?.1 != root {
            return Err(refused(format_args!(
                "the history of {} is in {}, which does not name it as its work tree, so it is not sent; if it belongs there, say so in it with git config core.worktree {}",
                shown(&root),
                shown(&own),
                Value::from(shown(&root))
            )));
        }
    }

    let linked = |link: &Path| {
        refused(format_args!(
            "{} is a link that leads out of the git directory, so the history is not sent",
            shown(link)
        ))
    };
    let outside = |path: &Path| {
        (path.canonicalize())
            .is_ok_and(|target| !target.starts_with(&own) && !target.starts_with(&common))
    };
    for dir in [&own, &common] {
        for file in ["HEAD", "index", "packed-refs"].map(|file| dir.join(file)) {
            if outside(&file) {
                return Err(linked(&file));
            }
        }
        let refs = ["refs", "logs", "reftable"].map(|refs| links_in(dir.join(refs)));
        for link in refs.concat() {
            if outside(&link) || link.is_dir() {
                return Err(linked(&link));
            }
        }
    }
    let astray = |from: &str, name: &str| {
        refused(format_args!(
            "{from} leads to {name}, which is not under refs/, so the history is not sent"
        ))
    };
    let args = ["for-each-ref", "--format=%(symref)"];
    let targets = git_out(&args, top, "reading the refs", options).await?;
    let strays = |target: &&str| !target.is_empty() && !target.starts_with("refs/");
    if let Some(target) = targets.lines().find(strays) {
        return Err(astray(&format!("a ref in {}", shown(&common)), target));
    }

    let mut names = vec!["HEAD"];
    let mut name = base.and_then(|base| base.split(['~', '^', ':']).next());
    while let Some(some) = name.filter(|name| !name.is_empty()) {
        names.push(some);
        name = some.rfind("@{").map(|end| &some[..end]);
    }
    for name in names {
        // the one git takes when several refs have the name; nothing for a commit id or an entry of a reflog
        let one = "core.warnAmbiguousRefs=false";
        let args = [
            "-c",
            one,
            "rev-parse",
            "--verify",
            "--symbolic-full-name",
            name,
        ];
        let found = git(&args, top, options).await?;
        let target = found.stdout.trim();
        if !found.ok || !strays(&target) {
            continue;
        }
        let elsewhere = || [&own, &common].iter().any(|dir| outside(&dir.join(target)));
        if target.contains('/') || elsewhere() {
            return Err(astray(name, target));
        }
    }
    Ok(())
}

async fn commit_of(rev: &str, top: &Path, options: GitOptions<'_>) -> Result<Option<String>> {
    let rev = format!("{rev}^{{commit}}");
    let found = git(&["rev-parse", "--verify", "--quiet", &rev], top, options).await?;
    let commit = found.stdout.trim();
    Ok((found.ok && !commit.is_empty()).then(|| commit.to_owned()))
}

/// a ref the sandbox can have for `rev`: its own when it is one (followed, for origin/HEAD), else refs/kyora/base
async fn ref_for(rev: &str, top: &Path, options: GitOptions<'_>) -> Result<String> {
    let named = git(&["rev-parse", "--symbolic-full-name", rev], top, options).await?;
    let name = named.stdout.trim();
    if !name.starts_with("refs/") {
        return Ok("refs/kyora/base".to_owned());
    }
    let followed = git(&["symbolic-ref", "--quiet", name], top, options).await?;
    let target = Some(followed.stdout.trim()).filter(|target| target.starts_with("refs/"));
    Ok(target.unwrap_or(name).to_owned())
}

struct Staged {
    mode: String,
    blob: String,
    path: String,
}

/// the index where it differs from HEAD
#[derive(Default)]
struct Index {
    /// added, modified or type-changed here: the sandbox's index gets them as they are
    staged: Vec<Staged>,
    /// HEAD has them, the index does not
    unstaged: Vec<String>,
    /// what a sparse checkout left out of the worktree
    skip: Vec<String>,
}

impl Index {
    async fn read(top: &Path, options: GitOptions<'_>) -> Result<Self> {
        // plumbing: no renames, no external diff, whatever diff.* says; submodule pointers are left alone
        const DIFF: [&str; 9] = [
            "--no-replace-objects",
            "diff-index",
            "--cached",
            "--raw",
            "--no-abbrev",
            "--ignore-submodules=all",
            "-z",
            "HEAD",
            "--",
        ];
        let mut index = Self::default();
        let changed = git_out(&DIFF, top, "reading the index", options).await?;
        let mut fields = changed.split('\0');
        // `:srcmode dstmode srcblob dstblob status` NUL path NUL
        while let (Some(entry), Some(path)) = (fields.next(), fields.next()) {
            let entry: Vec<&str> = entry.split(' ').collect();
            let [_, mode, _, blob, status] = entry[..] else {
                continue;
            };
            match status {
                "D" => index.unstaged.push(path.to_owned()),
                "A" | "M" | "T" => index.staged.push(Staged {
                    mode: mode.to_owned(),
                    blob: blob.to_owned(),
                    path: path.to_owned(),
                }),
                _ => {}
            }
        }
        let tagged = git_out(&["ls-files", "-z", "-t"], top, "reading the index", options).await?;
        let skipped = tagged
            .split('\0')
            .filter_map(|entry| entry.strip_prefix("S "));
        index.skip = skipped.map(str::to_owned).collect();
        Ok(index)
    }
}

type Parents = BTreeMap<String, Vec<String>>;

/// a shallow commit with a parent kept and a parent cut
struct Split {
    commit: String,
    kept: Vec<String>,
    cut: Vec<String>,
}

/// which commits go up, and nothing else
struct Selection {
    /// the source's object directory, which the bundle's repository borrows from
    objects: PathBuf,
    /// each commit and its parents, as the source has them (left empty for all of HEAD's history, which needs none)
    commits: Parents,
    /// where the history is cut: a commit with a parent outside it, or one the source itself is shallow at
    shallow: Vec<String>,
    /// Commits HEAD and the base no longer reach once the cut is made: git cuts all of a shallow commit's parents, so one
    /// with a parent inside the selection and another outside it takes the one inside away too.
    orphaned: Vec<String>,
    split: Vec<Split>,
}

async fn with_parents(top: &Path, revs: &[&str], options: GitOptions<'_>) -> Result<Parents> {
    let args = [&["--no-replace-objects", "rev-list", "--parents"], revs].concat();
    let mut found = Parents::new();
    git_lines(&args, top, "listing the history", options, |line| {
        let mut ids = line.split_whitespace().map(str::to_owned);
        if let Some(commit) = ids.next() {
            found.insert(commit, ids.collect());
        }
        true
    })
    .await?;
    Ok(found)
}

/// The commits fewer than `depth` parent steps from `head`, as git's own --depth counts. No commit is listed before its
/// children, so its distance is settled when it comes; the walk stops once nothing still to come can be close enough.
async fn within_depth(
    top: &Path,
    head: &str,
    depth: u64,
    options: GitOptions<'_>,
) -> Result<Parents> {
    const WALK: [&str; 4] = [
        "--no-replace-objects",
        "rev-list",
        "--parents",
        "--topo-order",
    ];
    let args = [&WALK[..], &[head]].concat();
    let mut kept = Parents::new();
    let mut distance = HashMap::from([(head.to_owned(), 0)]);
    let mut open = HashSet::from([head.to_owned()]);
    git_lines(&args, top, "walking the history", options, |line| {
        let mut ids = line.split_whitespace().map(str::to_owned);
        let Some(commit) = ids.next() else {
            return !open.is_empty();
        };
        open.remove(&commit);
        if let Some(steps) = distance
            .get(&commit)
            .copied()
            .filter(|steps| *steps < depth)
        {
            let parents: Vec<String> = ids.collect();
            for parent in &parents {
                if distance
                    .get(parent)
                    .is_some_and(|known| *known <= steps + 1)
                {
                    continue;
                }
                distance.insert(parent.clone(), steps + 1);
                if steps + 1 < depth {
                    open.insert(parent.clone());
                }
            }
            kept.insert(commit, parents);
        }
        !open.is_empty()
    })
    .await?;
    Ok(kept)
}

impl Selection {
    /// Works out, in the source itself, exactly which commits go up:
    ///
    /// - all of HEAD's history, when nothing bounds it;
    /// - with a depth N, the commits fewer than N parent steps from HEAD;
    /// - with a base, every commit HEAD or the base reaches that none of their merge bases does, and the merge bases
    ///   themselves. Unrelated histories: the two tips.
    async fn new(
        top: &Path,
        head: &str,
        base: Option<&str>,
        depth: Option<u64>,
        options: GitOptions<'_>,
    ) -> Result<Self> {
        let find = async |path| {
            let args = ["rev-parse", "--git-path", path];
            let found = git_out(&args, top, "finding the repo", options).await?;
            Ok::<_, Error>(super::fs::resolve(top, found.trim()))
        };
        let objects = find("objects").await?;
        let source_cut = std::fs::read_to_string(find("shallow").await?).unwrap_or_default();
        let source_cut: HashSet<&str> = source_cut.lines().collect();

        let bounded = base.is_some() || depth.is_some();
        let mut commits = Parents::new();
        if !bounded {
            // all of its parents are in it, so only the source's own cut can apply
            let args = ["--no-replace-objects", "rev-list", head];
            git_lines(&args, top, "listing the history", options, |commit| {
                commits.insert(commit.to_owned(), Vec::new());
                true
            })
            .await?;
        }
        if let Some(depth) = depth {
            commits.extend(within_depth(top, head, depth, options).await?);
        }
        if let Some(base) = base {
            let args = ["--no-replace-objects", "merge-base", "--all", head, base];
            let met = git(&args, top, options).await?.stdout;
            let bases: Vec<&str> = met.lines().filter(|line| !line.is_empty()).collect();
            if !bases.is_empty() {
                let revs = [&[head, base, "--not"], &bases[..]].concat();
                commits.extend(with_parents(top, &revs, options).await?);
            }
            let revs = [&["--no-walk", head, base], &bases[..]].concat();
            commits.extend(with_parents(top, &revs, options).await?);
        }

        let outside = |parent: &String| !commits.contains_key(parent);
        let shallow: Vec<String> = commits
            .iter()
            .filter(|(commit, parents)| {
                source_cut.contains(commit.as_str()) || parents.iter().any(outside)
            })
            .map(|(commit, _)| commit.clone())
            .collect();
        let (mut orphaned, mut split) = (Vec::new(), Vec::new());
        if bounded {
            let reached = reach(&commits, &shallow, [Some(head), base].into_iter().flatten());
            let lost = commits
                .keys()
                .filter(|commit| !reached.contains(commit.as_str()));
            orphaned = lost.cloned().collect();
            let halves = shallow.iter().map(|commit| {
                let (cut, kept) = commits[commit].iter().cloned().partition(outside);
                Split {
                    commit: commit.clone(),
                    kept,
                    cut,
                }
            });
            split = halves
                .filter(|split| !split.kept.is_empty() && !split.cut.is_empty())
                .collect();
        }
        Ok(Self {
            objects,
            commits,
            shallow,
            orphaned,
            split,
        })
    }
}

/// what the tips reach in a history cut at the shallow commits
fn reach<'a>(
    commits: &'a Parents,
    shallow: &[String],
    tips: impl Iterator<Item = &'a str>,
) -> HashSet<&'a str> {
    let cut: HashSet<&str> = shallow.iter().map(String::as_str).collect();
    let mut stack: Vec<&str> = tips.collect();
    let mut reached = HashSet::new();
    while let Some(commit) = stack.pop() {
        let Some(parents) = commits.get(commit) else {
            continue;
        };
        if reached.insert(commit) && !cut.contains(commit) {
            stack.extend(parents.iter().map(String::as_str));
        }
    }
    reached
}

/// the most parent steps from `head` to a commit of the selection, the cut aside
fn longest(head: &str, commits: &Parents) -> u64 {
    let mut seen = HashSet::from([head]);
    let mut level = vec![head];
    let mut steps = 0;
    loop {
        let parents = (level.iter())
            .filter_map(|commit| commits.get(*commit))
            .flatten();
        let next: Vec<&str> = parents
            .map(String::as_str)
            .filter(|parent| commits.contains_key(*parent) && seen.insert(parent))
            .collect();
        if next.is_empty() {
            return steps;
        }
        level = next;
        steps += 1;
    }
}

/// why the selection cannot go up as it is, and what would: the depth that takes HEAD's side in whole (checked, not guessed)
async fn cannot_cut(
    top: &Path,
    head: &str,
    base: Option<&Base>,
    depth: Option<u64>,
    selection: &Selection,
    options: GitOptions<'_>,
) -> Result<Error> {
    let short = |id: &str| id[..id.len().min(12)].to_owned();
    let orphaned: HashSet<&String> = selection.orphaned.iter().collect();
    let lost_by = |split: &&Split| split.kept.iter().any(|parent| orphaned.contains(parent));
    let culprit = (selection.split.iter().find(lost_by)).or(selection.split.first());
    let lost = culprit
        .and_then(|split| split.kept.iter().find(|parent| orphaned.contains(parent)))
        .unwrap_or(&selection.orphaned[0]);
    let more = match selection.orphaned.len() - 1 {
        0 => String::new(),
        more => format!(" and {}", count(more, "more commit")),
    };
    let missing = format!("{}{more} would go missing", short(lost));
    let stops = base.map_or_else(
        || "where the history stops".to_owned(),
        |base| format!("where HEAD and {} meet", base.rev),
    );
    let why = match culprit {
        Some(split) => format!(
            "{} merges {}, which is older than {stops}, and git cannot cut off one parent of a commit and keep the other, so {missing}",
            short(&split.commit),
            short(&split.cut[0])
        ),
        None => format!("the history would be cut so that {missing}"),
    };
    let depth = depth
        .unwrap_or(0)
        .max(longest(head, &selection.commits) + 1);
    let sha = base.map(|base| base.sha.as_str());
    let wider = Selection::new(top, head, sha, Some(depth), options).await?;
    let fix = if wider.orphaned.is_empty() {
        format!(
            "Add --git-depth {depth} to send HEAD's last {depth} steps as well (older commits along with them), or send"
        )
    } else {
        "Send".to_owned()
    };
    let flag = base.map_or_else(
        || "--git".to_owned(),
        |base| format!("--git-base {}", base.rev),
    );
    Ok(Error::failed(format!(
        "{flag}: {why}. {fix} all of HEAD's history with --git"
    )))
}

fn too_big(what: &str, bytes: u64, most: u64, verb: &str) -> Error {
    refused(format_args!(
        "{what} {verb} {}, over the {} --git sends; send less with --git-depth N or --git-base REF, or raise KYORA_VMS_GIT_MAX",
        format_bytes(bytes),
        format_bytes(most)
    ))
}

/// The objects' size on disk says early when all of HEAD's history could not fit, before any of it is copied. Twice the
/// limit, since loose objects weigh more there than in a pack; the bundle itself is held to the limit exactly.
async fn refuse_early(top: &Path, head: &str, most: u64, options: GitOptions<'_>) -> Result<()> {
    let usage = git(
        &["rev-list", "--objects", "--disk-usage", head],
        top,
        options,
    )
    .await?;
    let bytes = usage.stdout.trim().parse::<u64>().ok();
    match bytes.filter(|bytes| usage.ok && *bytes > most.saturating_mul(2)) {
        Some(bytes) => Err(too_big("HEAD's history", bytes, most, "is about")),
        None => Ok(()),
    }
}

async fn init(repo: &Path, format: &str, what: &str, own: GitOptions<'_>) -> Result<()> {
    let format = format!("--object-format={format}");
    let repo_arg = repo.to_string_lossy();
    let mut args = vec!["init", "--quiet", "--bare", "--template="];
    if format != "--object-format=sha1" {
        args.push(&format);
    }
    args.push(&repo_arg);
    git_out(&args, repo.parent().unwrap_or(repo), what, own).await?;
    Ok(())
}

/// The backstop, both ways: every commit in the bundle must be one of the selection, and every ref must name one of those or
/// a staged blob; then what its refs reach, cut as the sandbox will have it, must be the whole selection. Returns how many
/// commits it holds.
async fn verify_bundle(
    bundle: &Path,
    selection: &Selection,
    blobs: &BTreeSet<&str>,
    format: &str,
    dir: &Path,
    own: GitOptions<'_>,
) -> Result<usize> {
    const WHAT: &str = "checking the bundle";
    let refuse = |why: String| {
        refused(format_args!(
            "refusing to send the history: {why}; nothing was uploaded"
        ))
    };
    let some = |ids: &[&str]| {
        let more = if ids.len() > 3 { ", \u{2026}" } else { "" };
        format!("{}{more}", ids[..ids.len().min(3)].join(", "))
    };
    let commits = &selection.commits;
    let scratch = tempfile::Builder::new().prefix("verify-").tempdir_in(dir)?;
    let repo = scratch.path().join("history.git");
    init(&repo, format, WHAT, own).await?;
    let repo_arg = &*repo.to_string_lossy();
    let bundle = &*bundle.to_string_lossy();
    let args = ["--git-dir", repo_arg, "bundle", "unbundle", bundle];
    let heads = git_out(&args, dir, WHAT, own).await?;
    let (mut held, mut tags, mut outside) = (0, 0, Vec::new());
    let args = [
        "--git-dir",
        repo_arg,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objecttype) %(objectname)",
    ];
    git_lines(&args, dir, WHAT, own, |line| {
        if let Some(commit) = line.strip_prefix("commit ") {
            held += 1;
            if !commits.contains_key(commit) {
                outside.push(commit.to_owned());
            }
        }
        tags += usize::from(line.starts_with("tag "));
        true
    })
    .await?;
    let targets: BTreeSet<&str> = (heads.lines())
        .filter_map(|line| line.split(' ').next())
        .filter(|id| !id.is_empty())
        .collect();
    let (tips, others): (Vec<&str>, Vec<&str>) = targets
        .into_iter()
        .partition(|id| commits.contains_key(*id));
    let strays: Vec<&str> = others
        .into_iter()
        .filter(|id| !blobs.contains(id))
        .collect();
    let mut found = Vec::new();
    if !outside.is_empty() {
        let ids: Vec<&str> = outside.iter().map(String::as_str).collect();
        found.push(format!(
            "{} outside the history asked for ({})",
            count(ids.len(), "commit"),
            some(&ids)
        ));
    }
    if !strays.is_empty() {
        found.push(format!("refs to {}", some(&strays)));
    }
    if tags > 0 {
        found.push(count(tags, "tag object"));
    }
    if !found.is_empty() {
        return Err(refuse(format!("the bundle holds {}", found.join(" and "))));
    }

    if !selection.shallow.is_empty() {
        std::fs::write(repo.join("shallow"), lines(&selection.shallow))?;
    }
    let listed = if tips.is_empty() {
        String::new()
    } else {
        let stdin = lines(&tips);
        let args = ["--git-dir", repo_arg, "rev-list", "--stdin"];
        let own = GitOptions {
            stdin: Some(&stdin),
            ..own
        };
        git_out(&args, dir, WHAT, own).await?
    };
    let reached: HashSet<&str> = listed.lines().collect();
    let missing: Vec<&str> = (commits.keys().map(String::as_str))
        .filter(|commit| !reached.contains(commit))
        .collect();
    if !missing.is_empty() {
        return Err(refuse(format!(
            "{} of the history asked for would not be reachable in the sandbox ({})",
            count(missing.len(), "commit"),
            some(&missing)
        )));
    }
    Ok(held)
}

/// Makes the bundle for `--git` and adds what goes up with it to the listing. Everything is decided here, before a sandbox
/// exists: not a repo, not its top level, no commits yet, a base that is no commit, or too much history all fail now.
pub async fn prepare(
    dir: &Path,
    listing: &mut Listing,
    options: &HistoryOptions,
    cancel: Option<&CancellationToken>,
) -> Result<History> {
    if listing.mode != Mode::Git {
        return Err(refused(format_args!(
            "{} is not in a git repo, so there is no history to send",
            dir.display()
        )));
    }
    let mine = GitOptions {
        cancel,
        ..GitOptions::default()
    };
    let top = git_out(
        &["rev-parse", "--show-toplevel"],
        dir,
        "finding the repo",
        mine,
    )
    .await?;
    let top = Path::new(top.trim());
    if top.canonicalize()? != dir.canonicalize()? {
        return Err(refused(format_args!(
            ".git goes at the top of the upload, so the directory must be the repo's top level ({}), not {}",
            top.display(),
            dir.display()
        )));
    }
    check_own_history(top, options.base.as_deref(), mine).await?;
    let at = options.at.as_ref();
    let head = commit_of(at.map_or("HEAD", |at| &at.commit), top, mine).await?;
    let head = head.ok_or_else(|| {
        refused(format_args!(
            "{} has no commits yet, so there is no history to send",
            top.display()
        ))
    })?;
    let branch = match at {
        Some(at) => Some(at.branch.clone()),
        None => {
            let found = git(&["symbolic-ref", "--quiet", "HEAD"], top, mine).await?;
            Some(found.stdout.trim().to_owned()).filter(|branch| !branch.is_empty())
        }
    };
    let object_format = git(&["rev-parse", "--show-object-format"], top, mine).await?;
    let object_format = match object_format.stdout.trim() {
        "" => "sha1".to_owned(),
        format => format.to_owned(),
    };
    let base = match &options.base {
        Some(rev) => {
            let sha = commit_of(rev, top, mine).await?.ok_or_else(|| {
                Error::failed(format!(
                    "--git-base {rev}: not a commit in {}",
                    top.display()
                ))
            })?;
            Some(Base {
                rev: rev.clone(),
                sha,
                name: ref_for(rev, top, mine).await?,
            })
        }
        None => None,
    };
    if base.is_none() && options.depth.is_none() {
        refuse_early(top, &head, options.max_bytes, mine).await?;
    }
    let sha = base.as_ref().map(|base| base.sha.as_str());
    let selection = Selection::new(top, &head, sha, options.depth, mine).await?;
    if !selection.orphaned.is_empty() {
        let depth = options.depth;
        return Err(cannot_cut(top, &head, base.as_ref(), depth, &selection, mine).await?);
    }
    let index = match at {
        Some(_) => Index::default(),
        None => Index::read(top, mine).await?,
    };

    let files = tempfile::Builder::new()
        .prefix("kyora-vms-git-")
        .tempdir()?;
    let tmp = files.path();
    let own = GitOptions {
        cancel,
        home: Some(tmp),
        stdin: None,
    };
    let repo = tmp.join("history.git");
    init(
        &repo,
        &object_format,
        "making a repository for the history",
        own,
    )
    .await?;
    let repo_arg = &*repo.to_string_lossy();
    // the source's objects, borrowed rather than copied; the refs and the shallow list decide what gets packed
    std::fs::write(
        repo.join("objects/info/alternates"),
        format!("{}\n", selection.objects.display()),
    )?;
    // the staged blobs, which no commit may have: a ref each keeps them in the bundle
    let blobs: BTreeSet<&str> = index.staged.iter().map(|entry| &*entry.blob).collect();
    let head_ref = branch.as_deref().unwrap_or("refs/kyora/head");
    let mut refs = BTreeMap::from([(head_ref.to_owned(), head.as_str())]);
    if let Some(base) = &base {
        refs.insert(base.name.clone(), &base.sha);
    }
    refs.extend(
        (blobs.iter().enumerate()).map(|(n, blob)| (format!("refs/kyora/index/{n}"), *blob)),
    );
    let updates = lines(refs.iter().map(|(name, id)| format!("update {name} {id}")));
    let stdin = GitOptions {
        stdin: Some(&updates),
        ..own
    };
    let args = ["--git-dir", repo_arg, "update-ref", "--stdin"];
    git_out(&args, tmp, "setting the history's refs", stdin).await?;
    if !selection.shallow.is_empty() {
        std::fs::write(repo.join("shallow"), lines(&selection.shallow))?;
    }

    let import = tmp.join("import");
    std::fs::create_dir(&import)?;
    let bundle = import.join("history.bundle");
    let bundle_arg = &*bundle.to_string_lossy();
    let args = [
        "--git-dir",
        repo_arg,
        "bundle",
        "create",
        bundle_arg,
        "--all",
    ];
    match git_out(&args, tmp, "bundling the history", own).await {
        Ok(_) => {}
        Err(Error::Interrupted) => return Err(Error::Interrupted),
        Err(error) => {
            let hint = partial_clone_hint(top, mine).await?;
            return Err(Error::failed(format!("{error}{hint}")));
        }
    }
    let bytes = bundle.metadata()?.len();
    if bytes > options.max_bytes {
        let scope = match (&base, options.depth) {
            (Some(base), _) => format!("back to the merge base with {}", base.rev),
            (None, Some(depth)) => format!("of the last {depth} commits"),
            (None, None) => "of HEAD".to_owned(),
        };
        let what = format!("the history {scope}");
        return Err(too_big(&what, bytes, options.max_bytes, "is"));
    }
    let commits = verify_bundle(&bundle, &selection, &blobs, &object_format, tmp, own).await?;

    let on_branch = branch.iter().map(|branch| format!("{head} {branch}"));
    let other = base
        .iter()
        .filter(|base| branch.as_ref() != Some(&base.name));
    let sandbox_refs = on_branch.chain(other.map(|base| format!("{} {}", base.sha, base.name)));
    let paths = |list: &[String]| {
        list.iter()
            .map(|path| format!("{path}\0"))
            .collect::<String>()
    };
    // `git update-index -z --index-info`: mode SP blob TAB path NUL
    let staged = (index.staged.iter())
        .map(|entry| format!("{} {}\t{}\0", entry.mode, entry.blob, entry.path))
        .collect::<String>();
    // each every time, empty or not: they replace whatever a push whose setup never finished left there
    let contents = [
        ("shallow", lines(&selection.shallow)),
        ("refs", lines(sandbox_refs)),
        ("index", staged),
        ("unstage", paths(&index.unstaged)),
        ("skip-worktree", paths(&index.skip)),
    ];
    let mut entries = vec![Entry::read(
        format!("{IMPORT}/history.bundle"),
        bundle.clone(),
    )?];
    for (name, content) in contents {
        let path = import.join(name);
        std::fs::write(&path, content)?;
        entries.push(Entry::read(format!("{IMPORT}/{name}"), path)?);
    }
    let origin = git(&["config", "--get", "remote.origin.url"], top, mine).await?;
    listing.add(entries);
    Ok(History {
        head,
        branch,
        base,
        origin: clean_remote_url(&origin.stdout),
        object_format,
        commits,
        shallow: !selection.shallow.is_empty(),
        staged: index.staged.len() + index.unstaged.len(),
        bytes,
        files: Some(files),
    })
}

/// a count with commas, as toLocaleString writes it
pub fn grouped(n: u64) -> String {
    let digits = n.to_string();
    let mut text = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            text.push(',');
        }
        text.push(digit);
    }
    text
}

impl History {
    /// removes the files ahead of the drop, which a second Ctrl-C would skip
    pub fn clean_up(&mut self) {
        self.files = None;
    }

    /// `812 KB (37 commits, shallow)`
    pub fn describe(&self) -> String {
        format!(
            "{} ({} commit{}{})",
            format_bytes(self.bytes),
            grouped(self.commits as u64),
            if self.commits == 1 { "" } else { "s" },
            if self.shallow { ", shallow" } else { "" }
        )
    }

    /// --json's account of the history that went up
    pub fn event(&self) -> Map<String, Value> {
        let base = self.base.as_ref();
        let base =
            base.map(|base| json!({ "rev": base.rev, "commit": base.sha, "ref": base.name }));
        let event = json!({
            "bytes": self.bytes,
            "commits": self.commits,
            "shallow": self.shallow,
            "head": self.head,
            "branch": self.branch,
            "base": base,
            "staged": self.staged,
        });
        match event {
            Value::Object(event) => event,
            _ => Map::new(),
        }
    }

    /// a 413 with history in the upload says how much of it that was
    pub fn hint(&self, error: &Error) -> Option<String> {
        (error.status() == Some(413)).then(|| {
            format!(
                "the upload carried {} of git history (--git); --git-depth N or --git-base REF send less",
                format_bytes(self.bytes)
            )
        })
    }

    fn setup(&self, cwd: &str) -> Command {
        let text = |text: &Option<String>| text.clone().unwrap_or_default();
        let env = json!({ "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0" });
        Command {
            cmd: vec![
                "sh".into(),
                "-c".into(),
                SETUP.into(),
                "kyora-vms-git".into(),
                self.object_format.clone(),
                self.head.clone(),
                text(&self.branch),
                text(&self.origin),
            ],
            cwd: Some(cwd.to_owned()),
            // the sandbox user's own git config has no say in how .git is set up
            env: env.as_object().cloned(),
            timeout_seconds: Some(SETUP_TIMEOUT.as_secs()),
            ..Command::default()
        }
    }
}

/// After the upload: builds .git in the sandbox around the history; fails with the setup's own words.
pub async fn install(
    api: &Api,
    id: &str,
    history: &History,
    cwd: &str,
    cancel: Option<&CancellationToken>,
) -> Result<Duration> {
    let started = Instant::now();
    let setting_up = format!("setting up {cwd}/.git in the sandbox");
    // its own timeout, and the grace: a stream that never ends is given up on, which kills the setup
    let limit = tokio::time::sleep(SETUP_TIMEOUT + timeout_grace());
    let cancelled = async {
        match cancel {
            Some(cancel) => cancel.cancelled().await,
            None => std::future::pending().await,
        }
    };
    let outcome = tokio::select! {
        biased;
        () = cancelled => return Err(Error::Interrupted),
        outcome = collect(api, id, history.setup(cwd)) => outcome?,
        () = limit => {
            return Err(refused(format_args!(
                "{setting_up} never finished; gave up on it {} after its {} timeout",
                format_duration(timeout_grace()),
                format_duration(SETUP_TIMEOUT)
            )));
        }
    };
    if outcome.code != 0 {
        let said = outcome.error.unwrap_or_else(|| {
            let lines: Vec<&str> = outcome.stderr.trim().split('\n').collect();
            lines[lines.len().saturating_sub(3)..].join(" / ")
        });
        let said = if said.is_empty() {
            said
        } else {
            format!(": {said}")
        };
        return Err(refused(format_args!(
            "{setting_up} failed (exit {}){said}",
            outcome.code
        )));
    }
    Ok(started.elapsed())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// a checkout on Windows may turn line ends into CRLF, which sh in the sandbox cannot run
    #[test]
    fn the_setup_script_has_unix_line_ends() {
        assert!(!SETUP.contains('\r'));
    }

    #[test]
    fn a_remote_url_loses_its_credentials_or_stays_here() {
        let cases = [
            (
                "https://x-access-token:SECRET@github.com/acme/widgets.git",
                Some("https://github.com/acme/widgets.git"),
            ),
            (
                "https://SECRET@github.com/acme/widgets.git",
                Some("https://github.com/acme/widgets.git"),
            ),
            (
                "https://github.com/acme/widgets.git?access_token=SECRET#frag",
                Some("https://github.com/acme/widgets.git"),
            ),
            (
                "http://localhost:8080/r.git",
                Some("http://localhost:8080/r.git"),
            ),
            (
                "ssh://git@github.com:2222/acme/widgets.git",
                Some("ssh://git@github.com:2222/acme/widgets.git"),
            ),
            (
                "ssh://deploy:SECRET@git.example.com/w.git",
                Some("ssh://git.example.com/w.git"),
            ),
            (
                "git://git.example.com/w.git",
                Some("git://git.example.com/w.git"),
            ),
            (
                "git@github.com:acme/widgets.git",
                Some("git@github.com:acme/widgets.git"),
            ),
            (
                "SECRET@github.com:acme/widgets.git",
                Some("github.com:acme/widgets.git"),
            ),
            (
                "gitlab.example.com:group/w.git",
                Some("gitlab.example.com:group/w.git"),
            ),
            (
                "git@github.com:acme/widgets.git?access_token=SECRET#frag",
                Some("git@github.com:acme/widgets.git"),
            ),
            ("-x:acme/widgets.git", None),
            ("git@-x:acme/widgets.git", None),
            ("ssh://-x/acme/widgets.git", None),
            ("C:/src/widgets", None),
            (r"C:\src\widgets", None),
            (r"\\server\C:\widgets", None),
            ("ssh://%2dx/acme/widgets.git", None),
            ("user:SECRET@github.com:acme/widgets.git", None),
            ("https://github.com/SECRET@acme/widgets.git", None),
            ("/src/widgets", None),
            ("./widgets", None),
            ("../widgets", None),
            ("file:///src/widgets", None),
            ("ext::ssh -i SECRET host %S 'repo'", None),
            ("fd::17", None),
            ("https://github.com/acme/w .git", None),
            ("", None),
        ];
        for (raw, clean) in cases {
            assert_eq!(clean_remote_url(raw).as_deref(), clean, "{raw}");
        }
    }

    async fn run(args: &[&str], dir: &Path) -> String {
        let id = [
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.invalid",
        ];
        let args = [&id, args].concat();
        let done = git(&args, dir, GitOptions::default()).await.unwrap();
        assert!(done.ok, "git {args:?}: {}", done.stderr);
        done.stdout.trim().to_owned()
    }

    #[tokio::test]
    async fn a_bundle_with_more_or_less_than_the_selection_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let repo = &dir.path().join("graph");
        std::fs::create_dir(repo).unwrap();
        run(&["init", "--quiet", "-b", "main"], repo).await;
        for subject in ["first", "second"] {
            run(&["commit", "--quiet", "--allow-empty", "-m", subject], repo).await;
        }
        let bundle = dir.path().join("all.bundle");
        run(
            &[
                "bundle",
                "create",
                "--quiet",
                &bundle.to_string_lossy(),
                "main",
            ],
            repo,
        )
        .await;
        let first = &run(&["rev-parse", "main~1"], repo).await;
        let second = &run(&["rev-parse", "main"], repo).await;
        let verify = async |commits: &[&String], shallow: &[&String]| {
            let selection = Selection {
                objects: PathBuf::new(),
                commits: commits
                    .iter()
                    .map(|id| ((*id).clone(), Vec::new()))
                    .collect(),
                shallow: shallow.iter().map(|id| (*id).clone()).collect(),
                orphaned: Vec::new(),
                split: Vec::new(),
            };
            let own = GitOptions {
                home: Some(dir.path()),
                ..GitOptions::default()
            };
            let blobs = BTreeSet::new();
            verify_bundle(&bundle, &selection, &blobs, "sha1", dir.path(), own)
                .await
                .map_err(|error| error.to_string())
        };
        let refused = |why: String| {
            Err(format!(
                "--git: refusing to send the history: {why}; nothing was uploaded"
            ))
        };
        assert_eq!(verify(&[first, second], &[]).await, Ok(2));
        let outside = format!("the bundle holds 1 commit outside the history asked for ({first})");
        assert_eq!(verify(&[second], &[second]).await, refused(outside));
        let stray = verify(&[first], &[]).await.unwrap_err();
        assert!(stray.contains(&format!("refs to {second}")), "{stray}");
        let cut = format!(
            "1 commit of the history asked for would not be reachable in the sandbox ({first})"
        );
        assert_eq!(verify(&[first, second], &[second]).await, refused(cut));
    }
}
