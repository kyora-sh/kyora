use super::fs::{self, failed};
use super::tar::{Entry, Kind, Reader, TarError};
use crate::core::output::{Error, Result};
use crate::core::units::quoted;
use std::fs::{File, FileTimes, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

const CHUNK: usize = 256 * 1024;
/// what the names of an archive may take in memory, all together; about two million entries
const NAMES_MAX: usize = 256 * 1024 * 1024;

/// what an unpacked archive left behind; the names are relative to the destination
#[derive(Debug, Default)]
pub struct Extracted {
    pub entries: u64,
    pub bytes: u64,
    pub written: Vec<String>,
    /// entries that tried to leave the destination, with the reason
    pub refused: Vec<String>,
    /// entries that could not be written (a file where a directory is, a full disk…), with the error
    pub failed: Vec<String>,
    /// kinds we never create locally (devices, fifos)
    pub skipped: Vec<String>,
}

/// asked before anything is written: an error ends the extraction
pub type Check = Arc<dyn Fn() -> Result<()> + Send + Sync>;

pub enum Failure {
    Archive(TarError),
    Other(Error),
}

/// what one entry failed on
enum Refusal {
    Unsafe(String),
    Failed(String),
    /// the disk is full, for this entry and every one after it
    Full(String),
    Archive(TarError),
}

impl From<io::Error> for Refusal {
    fn from(error: io::Error) -> Self {
        let why = fs::code(&error);
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::Full(why),
            _ => Self::Failed(why),
        }
    }
}

type Outcome<T = ()> = std::result::Result<T, Refusal>;

fn refuse<T>(why: impl Into<String>) -> Outcome<T> {
    Err(Refusal::Unsafe(why.into()))
}

/// a member's name as a clean relative path; None for an absolute one and any `..`
fn clean(name: &str) -> Option<Vec<&str>> {
    // no file name on Windows has these
    if name.starts_with('/') || name.contains('\0') || cfg!(windows) && name.contains(['\\', ':']) {
        return None;
    }
    let parts: Vec<&str> = name
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    (!parts.contains(&"..")).then_some(parts)
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}
#[cfg(windows)]
fn set_mode(_: &Path, _: u32) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn create_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().mode(0o755).create(path)
}
#[cfg(windows)]
fn create_dir(path: &Path) -> io::Result<()> {
    std::fs::create_dir(path)
}

fn create_file(path: &Path, mode: u32) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    #[cfg(windows)]
    let _ = mode;
    options.open(path)
}

#[cfg(unix)]
fn symlink(target: &str, path: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, path)
}
#[cfg(windows)]
fn symlink(target: &str, path: &Path) -> io::Result<()> {
    let leads_to = path.parent().unwrap_or(path).join(target);
    if leads_to.is_dir() {
        std::os::windows::fs::symlink_dir(target, path)
    } else {
        std::os::windows::fs::symlink_file(target, path)
    }
}

/// a link target with the separators of an archive; on Windows a \ is one too
fn slashes(target: &str) -> String {
    if cfg!(windows) {
        target.replace('\\', "/")
    } else {
        target.to_owned()
    }
}

fn is_absolute(target: &str) -> bool {
    target.starts_with('/') || Path::new(target).is_absolute()
}

/// a hard link where the filesystem allows one, else a copy with the exec bits
fn link_or_copy(
    source: &Path,
    target: &Path,
    link: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    if link(source, target).is_ok() {
        return Ok(());
    }
    std::fs::copy(source, target)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(source)?.permissions().mode();
        set_mode(target, mode & 0o755 | 0o600)?;
    }
    Ok(())
}

/// Makes an entry under a name of its own next to `target` and moves it there once it is whole: what was there stays until
/// then. A move replaces an existing symlink, it never writes through it.
fn replace(target: &Path, make: impl FnOnce(&Path) -> Outcome) -> Outcome {
    if std::fs::symlink_metadata(target).is_ok_and(|found| found.is_dir()) {
        let why = format!("{} is a directory", target.display());
        return Err(Refusal::Failed(why));
    }
    let path = target.with_file_name(format!(".kyora-{}", uuid::Uuid::new_v4()));
    let done =
        make(&path).and_then(|()| move_over(&path, target, |from, to| std::fs::rename(from, to)));
    // still there after a failure, and after a move onto a hard link of the same file
    if let Ok(left) = std::fs::symlink_metadata(&path) {
        let _ = remove(&path, &left);
    }
    done
}

/// Moves `path` over `target`. Windows refuses that when a read-only file or a link to a directory is there: it steps aside
/// then, and comes back if the move fails again.
fn move_over(
    path: &Path,
    target: &Path,
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> Outcome {
    let Err(refused) = rename(path, target) else {
        return Ok(());
    };
    let old = match std::fs::symlink_metadata(target) {
        Ok(old) if !old.is_dir() => old,
        _ => return Err(refused.into()),
    };
    let aside = path.with_extension("old");
    if rename(target, &aside).is_err() {
        return Err(refused.into());
    }
    if let Err(error) = rename(path, target) {
        return Err(match rename(&aside, target) {
            Ok(()) => error.into(),
            Err(_) => Refusal::Failed(format!(
                "cannot be replaced, what was there is {} now",
                aside.display()
            )),
        });
    }
    Ok(remove(&aside, &old)?)
}

/// removes a file or a link, a read-only one and a link to a directory on Windows too
#[cfg_attr(
    windows,
    expect(
        clippy::permissions_set_readonly_false,
        reason = "it opens a file to everyone on Unix only"
    )
)]
fn remove(path: &Path, found: &std::fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        let mut permissions = found.permissions();
        if permissions.readonly() {
            permissions.set_readonly(false);
            std::fs::set_permissions(path, permissions)?;
        }
        if found.file_type().is_symlink_dir() {
            return std::fs::remove_dir(path);
        }
    }
    let _ = found;
    std::fs::remove_file(path)
}

/// Unpacks an untrusted tar with the rules of Python's `data` filter (the guest agent's own): no absolute names, no
/// `..`, no links that resolve outside, no devices, no setuid or group/other-write bits. Every directory passed
/// through is also checked on disk.
struct Extractor<'a, R> {
    root: PathBuf,
    rename: &'a mut dyn FnMut(&str) -> String,
    archive: Reader<R>,
    buffer: Vec<u8>,
    done: Extracted,
}

impl<R: Read> Extractor<'_, R> {
    /// the real directory for `parts`, creating what is missing one level at a time
    fn directory(&self, parts: &[&str]) -> Outcome<PathBuf> {
        let mut current = self.root.clone();
        for part in parts {
            let next = current.join(part);
            let Ok(found) = std::fs::symlink_metadata(&next) else {
                create_dir(&next)?;
                current = next;
                continue;
            };
            if found.is_dir() {
                current = next;
            } else if found.is_symlink() {
                let real = std::fs::canonicalize(&next).ok();
                let Some(real) = real.filter(|real| real.starts_with(&self.root)) else {
                    return refuse(format!(
                        "{part} is a symlink leading outside the destination"
                    ));
                };
                if !real.is_dir() {
                    return refuse(format!(
                        "{part} is a symlink to something that is not a directory"
                    ));
                }
                current = real;
            } else {
                return Err(Refusal::Failed(format!(
                    "{} exists and is not a directory",
                    next.display()
                )));
            }
        }
        Ok(current)
    }

    fn add(&mut self, entry: &Entry) -> Outcome {
        let renamed = (self.rename)(&entry.name);
        let Some(parts) = clean(&renamed) else {
            return refuse("absolute path or `..`");
        };
        let Some((leaf, above)) = parts.split_last() else {
            return Ok(());
        };
        let name = parts.join("/");
        match entry.kind {
            Kind::Dir => {
                let directory = self.directory(&parts)?;
                set_mode(&directory, entry.mode & 0o755 | 0o700)?;
                return Ok(());
            }
            Kind::Other => {
                let flag = quoted(&entry.flag.to_string());
                self.done.skipped.push(format!("{name} (tar type {flag})"));
                return Ok(());
            }
            _ => {}
        }
        let parent = self.directory(above)?;
        let target = parent.join(leaf);
        match entry.kind {
            Kind::Symlink => self.symlink(&name, &entry.link, &parent, &target)?,
            Kind::Hardlink => self.hardlink(&entry.link, &target)?,
            _ => {
                replace(&target, |path| self.file(entry, path))?;
            }
        }
        self.done.written.push(name);
        Ok(())
    }

    /// Whether a link target stays inside. Every name before a `..` has to be a real directory: not a link, and not a name
    /// that is not there yet.
    fn stays_inside(&self, parent: &Path, target: &str) -> bool {
        let (mut at, mut real) = (parent.to_owned(), true);
        for part in target.split('/').filter(|part| !matches!(*part, "" | ".")) {
            if part == ".." {
                if !real || !at.pop() || !at.starts_with(&self.root) {
                    return false;
                }
            } else {
                at.push(part);
                real = real && std::fs::symlink_metadata(&at).is_ok_and(|found| found.is_dir());
            }
        }
        true
    }

    fn symlink(&self, name: &str, link: &str, parent: &Path, target: &Path) -> Outcome {
        let path = slashes(link);
        if link.is_empty() || is_absolute(&path) {
            return refuse(format!("symlink to absolute path {link}"));
        }
        let colon = cfg!(windows) && link.contains(':');
        if colon || fs::link_escapes(name, &path) || !self.stays_inside(parent, &path) {
            return refuse(format!("symlink to {link} leads outside the destination"));
        }
        replace(target, |path| Ok(symlink(link, path)?))
    }

    fn hardlink(&mut self, link: &str, target: &Path) -> Outcome {
        let renamed = (self.rename)(link);
        let source = clean(&renamed);
        let Some((leaf, above)) = source.as_deref().and_then(<[_]>::split_last) else {
            return refuse(format!("hard link to {link}"));
        };
        let source = self.directory(above)?.join(leaf);
        if !std::fs::symlink_metadata(&source).is_ok_and(|found| found.is_file()) {
            return refuse(format!(
                "hard link to {link}, which is not a regular file inside the destination"
            ));
        }
        replace(target, |path| {
            Ok(link_or_copy(&source, path, |from, to| {
                std::fs::hard_link(from, to)
            })?)
        })
    }

    fn file(&mut self, entry: &Entry, path: &Path) -> Outcome {
        let mode = entry.mode & 0o755 | 0o600;
        let mut file = create_file(path, mode)?;
        let copied = loop {
            match self.archive.data(&mut self.buffer) {
                Ok(0) => break Ok(()),
                Ok(read) => match file.write_all(&self.buffer[..read]) {
                    Ok(()) => self.done.bytes += read as u64,
                    Err(error) => break Err(error.into()),
                },
                Err(error) => break Err(Refusal::Archive(error)),
            }
        };
        copied?;
        if entry.mtime > 0 {
            let since = Duration::from_secs(entry.mtime as u64);
            if let Some(at) = SystemTime::UNIX_EPOCH.checked_add(since) {
                let _ = file.set_times(FileTimes::new().set_accessed(at).set_modified(at));
            }
        }
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(mode))?;
        Ok(())
    }
}

/// Unpacks a tar into `dest`; it blocks. `rename` maps names and hard link targets before any check of them.
pub fn extract(
    archive: impl Read,
    dest: &Path,
    rename: &mut dyn FnMut(&str) -> String,
    check: Option<&Check>,
) -> std::result::Result<Extracted, Failure> {
    let check = || {
        check
            .map_or(Ok(()), |check| check())
            .map_err(Failure::Other)
    };
    let local = |call| move |error| Failure::Other(failed(call, dest)(error));
    check()?;
    std::fs::create_dir_all(dest).map_err(local("mkdir"))?;
    let mut extractor = Extractor {
        root: std::fs::canonicalize(dest).map_err(local("realpath"))?,
        rename,
        archive: Reader::new(archive),
        buffer: vec![0; CHUNK],
        done: Extracted::default(),
    };
    check()?;
    let mut names = 0;
    while let Some(entry) = extractor.archive.next().map_err(Failure::Archive)? {
        check()?;
        names += entry.name.len() + entry.link.len() + size_of::<String>() * 2;
        if names > NAMES_MAX {
            let why = "the archive has too many entries";
            return Err(Failure::Archive(TarError::Broken(why)));
        }
        extractor.done.entries += 1;
        match extractor.add(&entry) {
            Ok(()) => {}
            // a broken archive ends the pull; an entry that cannot land only costs that entry
            Err(Refusal::Archive(error)) => return Err(Failure::Archive(error)),
            Err(Refusal::Unsafe(why)) => {
                (extractor.done.refused).push(format!("{} ({why})", entry.name));
            }
            Err(Refusal::Failed(why)) => {
                (extractor.done.failed).push(format!("{} ({why})", entry.name));
            }
            Err(Refusal::Full(why)) => {
                (extractor.done.failed).push(format!("{} ({why})", entry.name));
                break;
            }
        }
    }
    Ok(extractor.done)
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::tar::{self, Header};
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn entry(out: &mut Vec<u8>, name: &str, kind: Kind, mode: u32, body: &str) {
        let data = if kind == Kind::File { body } else { "" };
        let header = Header {
            name,
            kind,
            link: if kind == Kind::File { "" } else { body },
            mode,
            size: data.len() as u64,
            mtime: 1_700_000_000,
        };
        tar::write_header(out, &header).unwrap();
        out.extend(data.as_bytes());
        tar::write_padding(out, header.size).unwrap();
    }

    fn unpack(entries: &[(&str, Kind, u32, &str)], dest: &Path) -> Extracted {
        let mut archive = Vec::new();
        for (name, kind, mode, body) in entries {
            entry(&mut archive, name, *kind, *mode, body);
        }
        tar::write_end(&mut archive).unwrap();
        let done = extract(&archive[..], dest, &mut str::to_owned, None);
        done.unwrap_or_else(|_| panic!("the archive is whole"))
    }

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    #[test]
    fn modes_lose_setuid_and_write_for_others() {
        let dir = tempfile::tempdir().unwrap();
        let entries = [
            ("bin/tool", Kind::File, 0o6777, "#!/bin/sh\n"),
            ("data.txt", Kind::File, 0o666, "d"),
        ];
        assert_eq!(
            unpack(&entries, dir.path()).written,
            ["bin/tool", "data.txt"]
        );
        assert_eq!(mode(&dir.path().join("bin/tool")), 0o755);
        assert_eq!(mode(&dir.path().join("data.txt")), 0o644);
    }

    #[test]
    fn links_are_checked_on_disk_again() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir(dir.path().join("outside")).unwrap();
        let entries = [
            ("a", Kind::Symlink, 0, "."),
            ("a/b", Kind::Symlink, 0, ".."),
            ("a/b/escaped.txt", Kind::File, 0o644, "evil"),
            ("dir/up", Kind::Symlink, 0, "../../outside"),
            ("dir/up/escaped.txt", Kind::File, 0o644, "evil"),
            ("../above", Kind::File, 0o644, "evil"),
            ("/etc/x", Kind::File, 0o644, "evil"),
        ];
        let done = unpack(&entries, &out);
        assert_eq!(
            done.refused,
            [
                "a/b (symlink to .. leads outside the destination)",
                "dir/up (symlink to ../../outside leads outside the destination)",
                "../above (absolute path or `..`)",
                "/etc/x (absolute path or `..`)",
            ]
        );
        assert_eq!(std::fs::read(out.join("b/escaped.txt")).unwrap(), b"evil");
        assert!(!dir.path().join("escaped.txt").exists());
        assert!(!dir.path().join("outside/escaped.txt").exists());
    }

    #[test]
    fn a_symlink_already_there_is_replaced_not_followed() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out");
        std::fs::create_dir(&out).unwrap();
        let victim = dir.path().join("victim.txt");
        std::fs::write(&victim, "untouched").unwrap();
        symlink("../victim.txt", &out.join("result.txt")).unwrap();
        symlink("..", &out.join("up")).unwrap();
        let entries = [
            ("result.txt", Kind::File, 0o644, "fresh"),
            ("up/victim.txt", Kind::File, 0o644, "evil"),
        ];
        let done = unpack(&entries, &out);
        assert_eq!(
            done.refused,
            ["up/victim.txt (up is a symlink leading outside the destination)"]
        );
        assert_eq!(std::fs::read(&victim).unwrap(), b"untouched");
        assert_eq!(std::fs::read_link(out.join("result.txt")).ok(), None);
        assert_eq!(std::fs::read(out.join("result.txt")).unwrap(), b"fresh");
    }

    #[test]
    fn link_targets_pass_through_real_directories_only() {
        let refused = |entries: &[(&str, Kind, u32, &str)]| -> Vec<String> {
            let dir = tempfile::tempdir().unwrap();
            let out = dir.path().join("out");
            let done = unpack(entries, &out);
            for name in ["l", "a/l"] {
                assert!(std::fs::symlink_metadata(out.join(name)).is_err(), "{name}");
            }
            let names = done.refused.iter();
            names
                .map(|why| why.split(' ').next().unwrap().to_owned())
                .collect()
        };
        let up = ("a/s", Kind::Symlink, 0o777, "..");
        let through = ("l", Kind::Symlink, 0o777, "a/s/../t");
        assert_eq!(refused(&[up, through]), ["l"]);
        assert_eq!(refused(&[through, up]), ["l"]);
        let entries = [
            ("b/c", Kind::Dir, 0o755, ""),
            ("k", Kind::Symlink, 0o777, "b"),
            ("l", Kind::Symlink, 0o777, "k/c/../t"),
            ("a/l", Kind::Symlink, 0o777, "../k/../t"),
        ];
        assert_eq!(refused(&entries), ["l", "a/l"]);
    }

    #[test]
    fn links_that_stay_inside_land() {
        let dir = tempfile::tempdir().unwrap();
        let entries = [
            ("lib/so", Kind::Symlink, 0o777, "so.1"),
            ("pkg/cli.js", Kind::File, 0o755, "js"),
            ("bin/x/cli", Kind::Symlink, 0o777, "../../pkg/cli.js"),
            ("top", Kind::Symlink, 0o777, "./bin/x/../../pkg/"),
            ("current", Kind::Symlink, 0o777, "releases/1"),
        ];
        let done = unpack(&entries, dir.path());
        assert_eq!((done.written.len(), done.refused.len()), (5, 0));
        assert_eq!(std::fs::read(dir.path().join("bin/x/cli")).unwrap(), b"js");
        assert_eq!(std::fs::read(dir.path().join("top/cli.js")).unwrap(), b"js");
    }

    #[test]
    fn a_full_disk_ends_the_extraction() {
        for kind in [io::ErrorKind::StorageFull, io::ErrorKind::QuotaExceeded] {
            assert!(matches!(
                Refusal::from(io::Error::from(kind)),
                Refusal::Full(_)
            ));
        }
        let other = Refusal::from(io::Error::from(io::ErrorKind::PermissionDenied));
        assert!(matches!(other, Refusal::Failed(_)));
    }

    #[test]
    fn an_entry_that_cannot_land_costs_only_itself() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("blocker"), "a file").unwrap();
        std::fs::create_dir(dir.path().join("taken")).unwrap();
        let entries = [
            ("blocker/inner.txt", Kind::File, 0o644, "x"),
            ("taken", Kind::File, 0o644, "a file over a directory"),
            ("deps/app-1", Kind::File, 0o755, "elf"),
            ("app", Kind::Hardlink, 0o755, "deps/app-1"),
            ("lost", Kind::Hardlink, 0o755, "nowhere"),
        ];
        let done = unpack(&entries, dir.path());
        assert_eq!(done.failed.len(), 2);
        assert!(done.failed[1].ends_with("taken is a directory)"));
        assert_eq!(done.written, ["deps/app-1", "app"]);
        assert_eq!(done.refused.len(), 1);
        assert_eq!(std::fs::read(dir.path().join("app")).unwrap(), b"elf");
    }

    #[test]
    fn a_hard_link_that_falls_back_to_a_copy_keeps_the_exec_bit() {
        let dir = tempfile::tempdir().unwrap();
        let (tool, copy) = (dir.path().join("tool"), dir.path().join("copy"));
        std::fs::write(&tool, "#!/bin/sh\n").unwrap();
        set_mode(&tool, 0o755).unwrap();
        let refused = |_: &Path, _: &Path| Err(io::ErrorKind::CrossesDevices.into());
        link_or_copy(&tool, &copy, refused).unwrap();
        assert_eq!(mode(&copy), 0o755);
        assert_eq!(std::fs::read(&copy).unwrap(), b"#!/bin/sh\n");
    }

    #[test]
    fn what_a_move_cannot_replace_steps_aside_and_comes_back() {
        let dir = tempfile::tempdir().unwrap();
        let (fresh, target) = (dir.path().join("fresh"), dir.path().join("target"));
        let over = |mut refusals: u32| {
            move_over(&fresh, &target, |from, to| {
                if to == target && refusals > 0 {
                    refusals -= 1;
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                std::fs::rename(from, to)
            })
        };
        let names = || std::fs::read_dir(dir.path()).unwrap().count();
        std::fs::write(&fresh, "new").unwrap();
        std::fs::write(&target, "mine").unwrap();
        assert!(over(2).is_err());
        assert_eq!(
            (std::fs::read(&target).unwrap(), names()),
            (b"mine".into(), 2)
        );
        assert!(over(1).is_ok());
        assert_eq!(
            (std::fs::read(&target).unwrap(), names()),
            (b"new".into(), 1)
        );

        std::fs::write(&fresh, "newer").unwrap();
        let Err(Refusal::Failed(why)) = over(3) else {
            panic!("the third move is refused too");
        };
        assert!(why.contains("fresh.old now"), "{why}");
        assert_eq!(std::fs::read(dir.path().join("fresh.old")).unwrap(), b"new");
        std::fs::create_dir(&target).unwrap();
        assert!(over(1).is_err() && target.is_dir());
    }

    #[test]
    fn a_hard_link_that_is_already_there_leaves_nothing_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let link = ("b", Kind::Hardlink, 0o644, "a");
        let done = unpack(&[("a", Kind::File, 0o644, "one"), link, link], dir.path());
        assert_eq!((done.written.len(), done.failed.len()), (3, 0));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn a_file_cut_short_is_not_left_behind() {
        let dir = tempfile::tempdir().unwrap();
        let mut archive = Vec::new();
        entry(&mut archive, "big", Kind::File, 0o644, &"x".repeat(5000));
        let cut = extract(&archive[..2048], dir.path(), &mut str::to_owned, None);
        assert!(matches!(cut, Err(Failure::Archive(TarError::Truncated(_)))));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);

        std::fs::write(dir.path().join("big"), "mine").unwrap();
        let cut = extract(&archive[..2048], dir.path(), &mut str::to_owned, None);
        assert!(cut.is_err());
        assert_eq!(std::fs::read(dir.path().join("big")).unwrap(), b"mine");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::super::tar::{self, Header};
    use super::*;

    fn unpack(entries: &[(&str, Kind, &str)], dest: &Path) -> Extracted {
        let mut archive = Vec::new();
        for (name, kind, link) in entries {
            let header = Header {
                name,
                kind: *kind,
                link,
                mode: 0o644,
                size: 0,
                mtime: i64::MAX,
            };
            tar::write_header(&mut archive, &header).unwrap();
        }
        tar::write_end(&mut archive).unwrap();
        let done = extract(&archive[..], dest, &mut str::to_owned, None);
        done.unwrap_or_else(|_| panic!("the archive is whole"))
    }

    fn junction(at: &Path, to: &Path) {
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .args([at, to])
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
    }

    #[test]
    fn a_read_only_file_and_a_junction_are_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let (out, other) = (dir.path().join("out"), dir.path().join("other"));
        for dir in [&out, &other] {
            std::fs::create_dir(dir).unwrap();
        }
        std::fs::write(other.join("kept"), "kept").unwrap();
        junction(&out.join("junction"), &other);
        std::fs::write(out.join("file"), "old").unwrap();
        let mut permissions = std::fs::metadata(out.join("file")).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(out.join("file"), permissions).unwrap();

        let entries = [("file", Kind::File, ""), ("junction", Kind::File, "")];
        let done = unpack(&entries, &out);
        assert_eq!((done.written.len(), done.failed), (2, Vec::new()));
        for name in ["file", "junction"] {
            assert_eq!(std::fs::read(out.join(name)).unwrap(), b"", "{name}");
        }
        assert_eq!(std::fs::read_dir(&out).unwrap().count(), 2);
        assert_eq!(std::fs::read(other.join("kept")).unwrap(), b"kept");
    }

    #[test]
    fn a_junction_is_treated_as_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let (out, outside) = (dir.path().join("out"), dir.path().join("outside"));
        for dir in [&out, &outside] {
            std::fs::create_dir(dir).unwrap();
        }
        junction(&out.join("junction"), &outside);
        let done = unpack(&[("junction/file", Kind::File, "")], &out);
        assert_eq!((done.written.len(), done.refused.len()), (0, 1));
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
    }

    #[test]
    fn link_targets_are_checked_with_both_separators() {
        let dir = tempfile::tempdir().unwrap();
        let targets = [
            "..:stream",
            r"a/..\..\outside",
            r"..\outside",
            r"\outside",
            r"C:\outside",
            "C:outside",
        ];
        for target in targets {
            let done = unpack(&[("link", Kind::Symlink, target)], dir.path());
            assert_eq!(done.refused.len(), 1, "{target}");
        }
    }

    #[test]
    fn a_time_windows_cannot_hold_costs_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let done = unpack(&[("file", Kind::File, "")], dir.path());
        assert_eq!(done.written, ["file"]);
    }
}
