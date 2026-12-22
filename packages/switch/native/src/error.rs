use std::fmt::{self, Display};
use std::io;
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Plain,
    /// another kyora-switch held the slots past the wait
    SwitchBusy,
    /// a CLI held the lock on its own login store past the wait
    LoginBusy,
    /// a live write failed, and the message says which credential store holds what
    LiveWrite,
}

#[derive(Clone, Debug)]
pub struct Error {
    pub kind: Kind,
    pub message: String,
    /// the errno name of a failed file operation
    pub code: Option<String>,
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self::of(Kind::Plain, message)
    }

    pub fn of(kind: Kind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            code: None,
        }
    }

    pub fn coded(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code.into()),
            ..Self::new(message)
        }
    }

    /// a failed file operation, worded as Node words it
    pub fn io(error: &io::Error, call: &str, path: &Path) -> Self {
        let (code, reason) = errno(error);
        Self {
            message: format!("{code}: {reason}, {call} '{}'", path.display()),
            ..Self::coded(&code, "")
        }
    }

    pub fn rename(error: &io::Error, from: &Path, to: &Path) -> Self {
        let mut named = Self::io(error, "rename", from);
        named.message += &format!(" -> '{}'", to.display());
        named
    }

    pub fn is(&self, code: &str) -> bool {
        self.code.as_deref() == Some(code)
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::new(error.to_string())
    }
}

impl Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

const REASONS: &[(&str, &str)] = &[
    ("EACCES", "permission denied"),
    ("EBUSY", "resource busy or locked"),
    ("EEXIST", "file already exists"),
    ("EFBIG", "file too large"),
    ("EINVAL", "invalid argument"),
    ("EIO", "i/o error"),
    ("EISDIR", "illegal operation on a directory"),
    ("ELOOP", "too many symbolic links encountered"),
    ("EMFILE", "too many open files"),
    ("ENAMETOOLONG", "name too long"),
    ("ENOENT", "no such file or directory"),
    ("ENOSPC", "no space left on device"),
    ("ENOTDIR", "not a directory"),
    ("ENOTEMPTY", "directory not empty"),
    ("ENXIO", "no such device or address"),
    ("EPERM", "operation not permitted"),
    ("EROFS", "read-only file system"),
    ("EXDEV", "cross-device link not permitted"),
];

#[cfg(unix)]
fn name(error: &io::Error) -> Option<String> {
    let raw = error.raw_os_error()?;
    Some(format!("{:?}", nix::errno::Errno::from_raw(raw)))
}

#[cfg(not(unix))]
fn name(error: &io::Error) -> Option<String> {
    let name = match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EPERM",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
        io::ErrorKind::NotADirectory => "ENOTDIR",
        io::ErrorKind::IsADirectory => "EISDIR",
        io::ErrorKind::ResourceBusy => "EBUSY",
        _ => return None,
    };
    Some(name.into())
}

fn errno(error: &io::Error) -> (String, String) {
    let code = name(error).unwrap_or_else(|| "UNKNOWN".into());
    let reason = REASONS
        .iter()
        .find(|(name, _)| *name == code)
        .map_or_else(|| error.to_string(), |(_, reason)| reason.to_string());
    (code, reason)
}
