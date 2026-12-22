use crate::core::output::Error;
use std::collections::HashMap;
use std::io;
use std::path::{Component, Path, PathBuf};

#[cfg(unix)]
fn words(error: &io::Error) -> Option<(&'static str, &'static str)> {
    Some(match error.raw_os_error()? {
        libc::EACCES => ("EACCES", "permission denied"),
        libc::EBUSY => ("EBUSY", "resource busy or locked"),
        libc::EDQUOT => ("EDQUOT", "disk quota exceeded"),
        libc::EEXIST => ("EEXIST", "file already exists"),
        libc::EINVAL => ("EINVAL", "invalid argument"),
        libc::EIO => ("EIO", "i/o error"),
        libc::EISDIR => ("EISDIR", "illegal operation on a directory"),
        libc::ELOOP => ("ELOOP", "too many symbolic links encountered"),
        libc::EMFILE => ("EMFILE", "too many open files"),
        libc::ENAMETOOLONG => ("ENAMETOOLONG", "name too long"),
        libc::ENFILE => ("ENFILE", "file table overflow"),
        libc::ENOENT => ("ENOENT", "no such file or directory"),
        libc::ENOSPC => ("ENOSPC", "no space left on device"),
        libc::ENOTDIR => ("ENOTDIR", "not a directory"),
        libc::ENOTEMPTY => ("ENOTEMPTY", "directory not empty"),
        libc::ENOTSUP => ("ENOTSUP", "operation not supported on socket"),
        libc::ENXIO => ("ENXIO", "no such device or address"),
        libc::EPERM => ("EPERM", "operation not permitted"),
        libc::EROFS => ("EROFS", "read-only file system"),
        libc::ETXTBSY => ("ETXTBSY", "text file is busy"),
        libc::EXDEV => ("EXDEV", "cross-device link not permitted"),
        _ => return None,
    })
}

#[cfg(windows)]
fn words(error: &io::Error) -> Option<(&'static str, &'static str)> {
    // the Windows codes libuv maps to these
    Some(match error.raw_os_error()? {
        2 | 3 | 15 | 123 | 126 | 161 => ("ENOENT", "no such file or directory"),
        4 => ("EMFILE", "too many open files"),
        5 | 1314 => ("EPERM", "operation not permitted"),
        32 | 33 => ("EBUSY", "resource busy or locked"),
        80 | 183 => ("EEXIST", "file already exists"),
        112 | 39 => ("ENOSPC", "no space left on device"),
        19 => ("EROFS", "read-only file system"),
        145 => ("ENOTEMPTY", "directory not empty"),
        206 => ("ENAMETOOLONG", "name too long"),
        _ => return None,
    })
}

/// a file error as Node names it, `ENOSPC`, or in its own words
pub fn code(error: &io::Error) -> String {
    words(error).map_or_else(|| error.to_string(), |(code, _)| code.to_owned())
}

/// `ENOENT: no such file or directory, open '/x'`, as Node words a failed call
pub fn failed(call: &str, path: &Path) -> impl FnOnce(io::Error) -> Error {
    move |error| {
        let what = words(&error).map_or_else(
            || error.to_string(),
            |(code, words)| format!("{code}: {words}"),
        );
        Error::failed(format!("{what}, {call} '{}'", path.display()))
    }
}

/// a sandbox path without `.`, `..` and doubled slashes, as node:path's posix.normalize gives it
pub fn normalize(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            part => parts.push(part),
        }
    }
    let slash = if path.ends_with('/') && !parts.is_empty() {
        "/"
    } else {
        ""
    };
    match (absolute, parts.join("/")) {
        (true, path) => format!("/{path}{slash}"),
        (false, path) if path.is_empty() => ".".to_owned(),
        (false, path) => format!("{path}{slash}"),
    }
}

/// the directory part of a sandbox path, `.` when it has none
pub fn parent(path: &str) -> &str {
    match path.trim_end_matches('/').rsplit_once('/') {
        Some(("", _)) => "/",
        Some((parent, _)) => parent,
        None => ".",
    }
}

fn is_absolute(target: &str) -> bool {
    Path::new(target).is_absolute() || target.starts_with('/')
}

/// where a link at `path` leads, and whether that is outside the tree `path` is in
pub fn link_escapes(path: &str, target: &str) -> bool {
    let end = normalize(&format!("{}/{target}", parent(path)));
    is_absolute(target) || end == ".." || end.starts_with("../")
}

/// whether a link at `path` leads out of the tree by itself, or through the tree's other `links`
pub fn link_leads_out(path: &str, target: &str, links: &HashMap<String, String>) -> bool {
    // more links in a row than any system follows
    const MOST: usize = 64;
    if link_escapes(path, target) {
        return true;
    }
    let mut at: Vec<&str> = path.split('/').collect();
    at.pop();
    let mut ahead: Vec<&str> = target.split('/').rev().collect();
    let mut followed = 0;
    while let Some(part) = ahead.pop() {
        match part {
            "" | "." => {}
            ".." if at.pop().is_none() => return true,
            ".." => {}
            part => {
                at.push(part);
                let Some(next) = links.get(&at.join("/")) else {
                    continue;
                };
                if is_absolute(next) {
                    return true;
                }
                followed += 1;
                if followed > MOST {
                    return false;
                }
                at.pop();
                ahead.extend(next.split('/').rev());
            }
        }
    }
    false
}

/// a local path made absolute without looking at the disk, so a symlink's name stays
pub fn resolve(base: &Path, path: impl AsRef<Path>) -> PathBuf {
    let mut resolved = PathBuf::new();
    for part in base.join(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            part => resolved.push(part),
        }
    }
    resolved
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_normalized_as_node_does() {
        for (path, normal) in [
            ("/work/../etc", "/etc"),
            ("/work//a/./b/", "/work/a/b/"),
            ("/..", "/"),
            ("a/../../b", "../b"),
            ("a/..", "."),
            ("../../x", "../../x"),
        ] {
            assert_eq!(normalize(path), normal);
        }
        assert!(link_escapes("a/b", "../../c"));
        assert!(link_escapes("a", "/etc/passwd"));
        assert!(!link_escapes("a/b/c", "../../c"));
        let links = [("a/up", ".."), ("now", "v/1"), ("loop", "loop")];
        let links = HashMap::from(links.map(|(path, target)| (path.into(), target.into())));
        assert!(link_leads_out("a/out", "up/..", &links));
        assert!(!link_leads_out("a/in", "up/v", &links));
        assert!(!link_leads_out("next", "now/../2", &links));
        assert!(!link_leads_out("again", "loop/..", &links));
        let base = Path::new(if cfg!(windows) { "C:\\r" } else { "/r" });
        assert_eq!(resolve(base, "a/../b/."), base.join("b"));
    }
}
