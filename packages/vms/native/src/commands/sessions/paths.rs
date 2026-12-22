use std::path::is_separator;

/// Where a session's repo lives on each side. Claude Code keys its sessions by the directory it
/// was started in, so the VM has the repo at the laptop's own path when it can (same-path);
/// where it can't, the repo stays at /work and the transcript's `cwd`s are rewritten (mapped).
#[derive(Clone, Debug)]
pub struct PathMap {
    pub local: String,
    pub remote: String,
}

impl PathMap {
    pub fn is_same(&self) -> bool {
        self.local == self.remote
    }

    pub fn to_remote(&self, path: &str) -> String {
        rebase(path, &self.local, &self.remote).unwrap_or_else(|| path.to_owned())
    }

    /// a VM path back on the laptop, when it is inside the repo
    pub fn to_local_inside(&self, path: &str) -> Option<String> {
        let local = rebase(path, &self.remote, &self.local).unwrap_or_else(|| path.to_owned());
        within(&self.local, &local).then_some(local)
    }
}

/// the repo root in the VM; a same-path session bind-mounts it at the laptop's path
pub const REMOTE_WORK: &str = "/work";
/// HOME of every exec in the VM
pub const REMOTE_HOME: &str = "/work/.home";

const PROJECT_NAME_MAX: usize = 200;

/// The directory name Claude Code gives a working directory under `projects/`: every UTF-16 unit
/// that isn't an ASCII letter or digit becomes `-`; past 200 it is cut there and the path's Java
/// hash appended in base 36.
pub fn claude_project_name(cwd: &str) -> String {
    let name: String = cwd
        .encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(byte) if byte.is_ascii_alphanumeric() => char::from(byte),
            _ => '-',
        })
        .collect();
    if name.len() <= PROJECT_NAME_MAX {
        return name;
    }
    let hash = cwd.encode_utf16().fold(0i32, |hash, unit| {
        hash.wrapping_mul(31).wrapping_add(i32::from(unit))
    });
    format!(
        "{}-{}",
        &name[..PROJECT_NAME_MAX],
        base36(hash.unsigned_abs())
    )
}

fn base36(mut number: u32) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(number % 36, 36).unwrap_or('0'));
        number /= 36;
        if number == 0 {
            break;
        }
    }
    digits.iter().rev().collect()
}

/// `path` with `from` swapped for `to` when it is `from` or under it
pub fn rebase(path: &str, from: &str, to: &str) -> Option<String> {
    // a repo on Windows is spelled with either separator, and the VM's is not
    if cfg!(windows) {
        let rel = relative(from, path)?;
        return Some(match rel.as_str() {
            "" => to.to_owned(),
            rel if to.contains('\\') => format!(r"{to}\{}", rel.replace('/', r"\")),
            rel => format!("{}/{rel}", to.trim_end_matches('/')),
        });
    }
    let root = if from.len() > 1 {
        from.trim_end_matches('/')
    } else {
        from
    };
    if path == root {
        return Some(to.to_owned());
    }
    let rest = path.strip_prefix(root)?;
    let rest = if root.ends_with('/') {
        rest
    } else {
        rest.strip_prefix('/')?
    };
    Some(if to.ends_with('/') {
        format!("{to}{rest}")
    } else {
        format!("{to}/{rest}")
    })
}

/// joined and normalised as Node's path.join does it
pub fn join(base: &str, rel: &str) -> String {
    if base.is_empty() {
        normal(rel)
    } else {
        normal(&format!("{base}/{rel}"))
    }
}

fn normal(path: &str) -> String {
    let path = if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    };
    let root = match path.as_str() {
        share if cfg!(windows) && share.starts_with("//") => "//",
        rooted if rooted.starts_with('/') => "/",
        _ => "",
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if !root.is_empty() => {}
            _ => parts.push(part),
        }
    }
    format!("{root}{}", parts.join("/"))
}

/// `path` relative to `root`: empty when it is `root`, None when it is not inside it
pub fn relative(root: &str, path: &str) -> Option<String> {
    let (root, path) = (normal(root), normal(path));
    let (start, rest) = path.split_at_checked(root.len())?;
    if start != root && !(cfg!(windows) && start.eq_ignore_ascii_case(&root)) {
        return None;
    }
    if rest.is_empty() || root == "/" {
        return Some(rest.to_owned());
    }
    rest.strip_prefix('/').map(str::to_owned)
}

pub fn within(root: &str, path: &str) -> bool {
    relative(root, path).is_some()
}

/// `path` as it is spelled, without the `rel` it ends in
pub fn without_end<'a>(path: &'a str, rel: &str) -> Option<&'a str> {
    let (root, end) = path.split_at_checked(path.len().checked_sub(rel.len() + 1)?)?;
    let end = end.strip_prefix(is_separator)?;
    let same = |end: &str| end.replace('\\', "/").eq_ignore_ascii_case(rel);
    (end == rel || cfg!(windows) && same(end)).then_some(root)
}

pub fn basename(path: &str) -> &str {
    path.rsplit(is_separator).next().unwrap_or(path)
}

pub fn dirname(path: &str) -> &str {
    match path.rsplit_once(is_separator) {
        Some(("", _)) => "/",
        Some((dir, _)) => dir,
        None => ".",
    }
}

/// the guest's own trees: binding over them would hide what the VM runs on
const RESERVED: [&str; 14] = [
    "/work", "/tmp", "/proc", "/sys", "/dev", "/run", "/etc", "/usr", "/bin", "/sbin", "/lib",
    "/lib64", "/boot", "/var/lib",
];

/// whether the VM can have the repo at the laptop's path: a sane absolute directory the guest treats like any other
pub fn is_mountable(path: &str) -> bool {
    path.starts_with('/')
        && path != "/"
        && !path.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
        && !path.split('/').any(|part| part == "." || part == "..")
        && !RESERVED.iter().any(|reserved| {
            path.strip_prefix(reserved)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: &str = "-Users-me----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x----x--il89y7";

    #[cfg(windows)]
    #[test]
    fn windows_paths_keep_their_root_and_name() {
        let file = r"\\host\share\me\a.jsonl";
        assert_eq!(join(dirname(file), "b"), "//host/share/me/b");
        assert_eq!(basename(file), "a.jsonl");
        assert_eq!(join(r"C:\me", "b"), "C:/me/b");
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_move_to_the_vm_and_back() {
        let repo = r"C:\my code\repo";
        for (local, remote) in [
            (repo, "/work"),
            (r"C:\my code\repo\src\a.rs", "/work/src/a.rs"),
            (r"C:\my code\repo\my docs\a b.md", "/work/my docs/a b.md"),
        ] {
            let there = |path: &str| rebase(path, repo, REMOTE_WORK);
            for path in [local, &local.replace('\\', "/"), &local.replace("C:", "c:")] {
                assert_eq!(there(path).as_deref(), Some(remote), "{path}");
            }
            let back = rebase(remote, REMOTE_WORK, repo);
            assert_eq!(back.as_deref(), Some(local));
        }
        for path in [
            r"C:\my code\repo2\a.rs",
            r"D:\my code\repo\a.rs",
            r"C:\my code",
        ] {
            assert_eq!(rebase(path, repo, REMOTE_WORK), None);
        }
    }

    #[test]
    fn a_path_without_its_end_keeps_its_spelling() {
        assert_eq!(without_end("/repo/a/b", "a/b"), Some("/repo"));
        for path in ["/repo/a/b/", "/repo/xa/b", "a/b", "b"] {
            assert_eq!(without_end(path, "a/b"), None);
        }
        let windows = cfg!(windows).then_some(r"C:\repo");
        assert_eq!(without_end(r"C:\repo\a\b", "a/b"), windows);
        assert_eq!(without_end(r"C:\repo\A\b", "a/b"), windows);
    }

    #[test]
    fn project_names_are_claude_codes() {
        assert_eq!(
            claude_project_name("/Users/me/my.app_1"),
            "-Users-me-my-app-1"
        );
        let long = format!("/Users/me/{}", "é𝒳x/".repeat(60));
        assert_eq!(claude_project_name(&long), LONG);
    }

    #[test]
    fn paths_move_between_roots() {
        assert_eq!(rebase("/a/b", "/a/", "/work").as_deref(), Some("/work/b"));
        assert_eq!(rebase("/a", "/a", "/work").as_deref(), Some("/work"));
        assert_eq!(rebase("/ab", "/a", "/work"), None);
        assert_eq!(rebase("/x", "/", "/work").as_deref(), Some("/work/x"));
        assert_eq!(relative("/a/b", "/a/b/../b/c//d/").as_deref(), Some("c/d"));
        assert_eq!(relative("/a/b", "/a/bc"), None);
        assert_eq!(join("/a/", "./b//c/../d"), "/a/b/d");
    }

    #[test]
    fn guest_trees_are_never_mounted_over() {
        assert!(is_mountable("/Users/me/app"));
        assert!(is_mountable("/workspace"));
        for path in [
            "/",
            "app",
            "/work/x",
            "/etc",
            "/var/lib/x",
            "/a/../b",
            "/a\n",
        ] {
            assert!(!is_mountable(path), "{path}");
        }
    }
}
