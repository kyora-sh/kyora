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
    Archive(TarError),
}

impl From<io::Error> for Refusal {
    fn from(error: io::Error) -> Self {
        Self::Failed(fs::code(&error))
    }
}

type Outcome<T = ()> = std::result::Result<T, Refusal>;

fn refuse<T>(why: impl Into<String>) -> Outcome<T> {
    Err(Refusal::Unsafe(why.into()))
}

/// a member's name as a clean relative path; None for an absolute one and any `..`
fn clean(name: &str) -> Option<Vec<&str>> {
    // on Windows a \ or a drive in a name would be a path of its own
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

/// makes room for an entry: what is there is removed, never written through
fn clear(target: &Path) -> Outcome {
    match std::fs::symlink_metadata(target) {
        Ok(found) if found.is_dir() => Err(Refusal::Failed(format!(
            "{} is a directory",
            target.display()
        ))),
        Ok(_) => Ok(std::fs::remove_file(target)?),
        Err(_) => Ok(()),
    }
}

/// Unpacks an untrusted tar with the rules of Python's `data` filter (the guest agent's own): no absolute names, no
/// `..`, no links that resolve outside, no devices, no setuid or group/other-write bits. Every directory passed
/// through is also checked on disk, so a symlink planted earlier in the archive, or already in the destination,
/// cannot carry a later write out.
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
                clear(&target)?;
                self.file(entry, &target)?;
            }
        }
        self.done.written.push(name);
        Ok(())
    }

    fn symlink(&self, name: &str, link: &str, parent: &Path, target: &Path) -> Outcome {
        if link.is_empty() || link.starts_with('/') || Path::new(link).is_absolute() {
            return refuse(format!("symlink to absolute path {link}"));
        }
        if fs::link_escapes(name, link) || !fs::resolve(parent, link).starts_with(&self.root) {
            return refuse(format!("symlink to {link} leads outside the destination"));
        }
        clear(target)?;
        Ok(symlink(link, target)?)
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
        clear(target)?;
        Ok(link_or_copy(&source, target, |from, to| {
            std::fs::hard_link(from, to)
        })?)
    }

    fn file(&mut self, entry: &Entry, target: &Path) -> Outcome {
        let mode = entry.mode & 0o755 | 0o600;
        let mut file = create_file(target, mode)?;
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
        if let Err(error) = copied {
            // no half-written artifact left behind looking like a whole one
            drop(file);
            let _ = std::fs::remove_file(target);
            return Err(error);
        }
        if entry.mtime > 0 {
            let at = SystemTime::UNIX_EPOCH + Duration::from_secs(entry.mtime as u64);
            let _ = file.set_times(FileTimes::new().set_accessed(at).set_modified(at));
        }
        drop(file);
        Ok(set_mode(target, mode)?)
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
    while let Some(entry) = extractor.archive.next().map_err(Failure::Archive)? {
        check()?;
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
    fn a_symlink_cannot_carry_a_later_write_out() {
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
    fn a_symlink_already_there_is_replaced_and_one_leading_out_is_not_followed() {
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
    fn a_file_cut_short_is_not_left_behind() {
        let dir = tempfile::tempdir().unwrap();
        let mut archive = Vec::new();
        entry(&mut archive, "big", Kind::File, 0o644, &"x".repeat(5000));
        let cut = extract(&archive[..2048], dir.path(), &mut str::to_owned, None);
        assert!(matches!(cut, Err(Failure::Archive(TarError::Truncated(_)))));
        assert!(!dir.path().join("big").exists());
    }
}
