use crate::env;
use crate::error::{Error, Result};
use crate::fsx;
use crate::process::alive;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::thread::sleep;
use std::time::{Duration, Instant};

const RETRY: Duration = Duration::from_millis(50);

/// makes the error once the wait is over, from ` (pid N)` or nothing
pub type Busy<'a> = &'a dyn Fn(&str) -> Error;

#[cfg(unix)]
mod file {
    use super::*;
    use nix::fcntl::{Flock, FlockArg};
    use std::fs::File;
    use std::io::{Seek, Write};
    use std::os::unix::fs::MetadataExt;

    /// held until it is dropped
    pub struct FileLock(#[expect(dead_code)] Flock<File>);

    /// ` (pid N)` for the process a lock file's stamp names
    fn holder(path: &Path) -> String {
        let stamp = fs::read_to_string(path).unwrap_or_default();
        let pid = stamp.trim().split(':').next().unwrap_or_default();
        if pid.is_empty() || !pid.bytes().all(|byte| byte.is_ascii_digit()) {
            return String::new();
        }
        format!(" (pid {pid})")
    }

    /// an exclusive flock as grok takes its own: flock, check the file was not replaced meanwhile,
    /// stamp `pid:unix seconds`
    pub fn lock_file(path: &Path, timeout: Duration, busy: Busy) -> Result<FileLock> {
        let end = Instant::now() + timeout;
        let failed = |error: std::io::Error| Error::io(&error, "open", path);
        loop {
            let file = fsx::private_options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path)
                .map_err(failed)?;
            if let Ok(mut held) = Flock::lock(file, FlockArg::LockExclusiveNonblock) {
                let mine = held.metadata().map_err(failed)?;
                let same = fs::metadata(path).is_ok_and(|current| {
                    current.ino() == mine.ino() && current.dev() == mine.dev()
                });
                if same {
                    let stamp = format!("{}:{}", std::process::id(), (env::now() / 1000.0) as u64);
                    held.set_len(0)
                        .and_then(|()| held.rewind())
                        .and_then(|()| held.write_all(stamp.as_bytes()))
                        .map_err(failed)?;
                    return Ok(FileLock(held));
                }
            }
            if Instant::now() >= end {
                return Err(busy(&holder(path)));
            }
            sleep(RETRY);
        }
    }
}

#[cfg(not(unix))]
mod file {
    use super::*;

    pub struct FileLock;

    pub fn lock_file(_path: &Path, _timeout: Duration, _busy: Busy) -> Result<FileLock> {
        Ok(FileLock)
    }
}

pub use file::lock_file;

/// a directory in place while it is held, with one marker in it that names its holder
pub struct DirLock {
    path: PathBuf,
    marker: String,
}

impl Drop for DirLock {
    fn drop(&mut self) {
        let _ = clear(&self.path, &self.marker);
    }
}

fn clear(dir: &Path, marker: &str) -> Result<()> {
    fsx::remove_file(&dir.join(marker))?;
    match fs::remove_dir(dir) {
        Err(error) if !taken(&error) && error.kind() != ErrorKind::NotFound => {
            Err(Error::io(&error, "rmdir", dir))
        }
        _ => Ok(()),
    }
}

fn taken(error: &std::io::Error) -> bool {
    let refused = cfg!(windows) && error.kind() == ErrorKind::PermissionDenied;
    refused
        || matches!(
            error.kind(),
            ErrorKind::DirectoryNotEmpty | ErrorKind::AlreadyExists
        )
}

fn pid_of(marker: &str) -> Option<i32> {
    let (pid, id) = marker.split_once('-')?;
    let named = !pid.starts_with('0') && pid.bytes().all(|byte| byte.is_ascii_digit());
    let hex = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-');
    (named && !id.is_empty() && id.bytes().all(hex))
        .then(|| pid.parse().ok())
        .flatten()
}

/// renames a populated directory into place, so that a holder that crashed can be cleared by its
/// unique marker without ever clearing the next holder's
pub fn lock_dir(path: &Path, timeout: Duration, busy: Busy) -> Result<DirLock> {
    let end = Instant::now() + timeout;
    let marker = format!("{}-{}", std::process::id(), env::uuid());
    let mut name = path.as_os_str().to_owned();
    name.push(format!("-{}", &env::uuid()[..6]));
    let candidate = DirLock {
        path: name.into(),
        marker,
    };
    fsx::make_dir(&candidate.path)?;
    let stamp = candidate.path.join(&candidate.marker);
    fsx::private_options()
        .write(true)
        .create_new(true)
        .open(&stamp)
        .map_err(|error| Error::io(&error, "open", &stamp))?;
    loop {
        match fs::rename(&candidate.path, path) {
            Ok(()) => {
                let marker = candidate.marker.clone();
                return Ok(DirLock {
                    path: path.into(),
                    marker,
                });
            }
            Err(error) if !taken(&error) => {
                return Err(Error::rename(&error, &candidate.path, path));
            }
            Err(_) => {}
        }
        let markers = match fsx::names(path) {
            Err(error) if !error.is("ENOENT") => return Err(error),
            markers => markers.unwrap_or_default(),
        };
        let owner = markers.first().map(String::as_str).unwrap_or_default();
        let pid = pid_of(owner);
        if pid.is_some_and(|pid| !alive(pid)) {
            clear(path, owner)?;
            continue;
        }
        if Instant::now() >= end {
            return Err(busy(
                &pid.map_or_else(String::new, |pid| format!(" (pid {pid})")),
            ));
        }
        sleep(RETRY);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markers_name_their_process() {
        assert_eq!(pid_of("12-ab-0f"), Some(12));
        for other in ["", "12", "012-ab", "12-", "12-xy", "a-b", "99999999999-ab"] {
            assert_eq!(pid_of(other), None);
        }
    }
}
