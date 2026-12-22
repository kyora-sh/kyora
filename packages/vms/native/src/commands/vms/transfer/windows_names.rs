use std::collections::{HashMap, HashSet};

/// A name Windows' tar would rewrite rather than refuse: it strips a leading / or drive, and turns a character no
/// Windows name may hold into `_`, or a `\` into a separator, which could land on another file.
fn is_unsafe(name: &str) -> bool {
    name.starts_with('/')
        || name.split('/').any(|part| part == "..")
        || name
            .chars()
            .any(|c| matches!(c, '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c <= '\u{1f}')
}

/// `con`, `nul.txt`, `com1 .log`: a device, whatever follows the first dot; `part` is lowercase
fn is_device(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or_default();
    match stem.trim_end_matches(' ') {
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" => true,
        stem => stem
            .strip_prefix("com")
            .or(stem.strip_prefix("lpt"))
            .is_some_and(|number| {
                let mut number = number.chars();
                matches!(
                    number.next(),
                    Some('1'..='9' | '\u{b9}' | '\u{b2}' | '\u{b3}')
                ) && number.next().is_none()
            }),
    }
}

/// Reads an archive's names one by one and says why Windows can't take one. Its names ignore case and trailing dots
/// and spaces: a second spelling of one path would replace the first file without a word.
#[derive(Default)]
pub struct WindowsNames {
    /// by the path as Windows compares it, the spelling it came with
    entries: HashMap<String, String>,
    files: HashSet<String>,
    parents: HashMap<String, String>,
}

fn shown(name: &str) -> String {
    let units: Vec<u16> = name.encode_utf16().take(256).collect();
    String::from_utf16_lossy(&units)
}

impl WindowsNames {
    pub fn fault(&mut self, name: &str, directory: bool) -> Option<String> {
        if is_unsafe(name) {
            return Some(format!(
                "{} is absolute, holds .. or a character no Windows name may hold",
                shown(name)
            ));
        }
        let parts: Vec<&str> = name
            .split('/')
            .filter(|part| !part.is_empty() && *part != ".")
            .collect();
        let (mut path, mut key) = (String::new(), String::new());
        for (index, part) in parts.iter().enumerate() {
            if index > 0 {
                path.push('/');
                key.push('/');
            }
            path.push_str(part);
            let normal = part.trim_end_matches(['.', ' ']).to_lowercase();
            if normal.is_empty() || is_device(&normal) {
                return Some(format!("{} contains a reserved Windows name", shown(name)));
            }
            key.push_str(&normal);
            let twin = [&self.entries, &self.parents]
                .into_iter()
                .filter_map(|names| names.get(&key))
                .find(|seen| **seen != path);
            if let Some(twin) = twin {
                return Some(format!(
                    "{} and {} are one name on Windows",
                    shown(name),
                    shown(twin)
                ));
            }
            let is_directory = index + 1 < parts.len() || directory;
            if is_directory && self.files.contains(&key)
                || !is_directory && self.parents.contains_key(&key)
            {
                return Some(format!(
                    "{} is both a file and directory on Windows",
                    shown(&path)
                ));
            }
            if is_directory {
                self.parents.insert(key.clone(), path.clone());
            }
        }
        if !directory {
            self.files.insert(key.clone());
        }
        self.entries.insert(key, path);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_windows_cannot_take() {
        let first = |entries: &[(&str, bool)]| {
            let mut names = WindowsNames::default();
            (entries.iter()).find_map(|(name, directory)| names.fault(name, *directory))
        };
        assert_eq!(
            first(&[
                ("src/main.rs", false),
                ("src", true),
                ("con.rs/console", false)
            ]),
            Some("con.rs/console contains a reserved Windows name".into())
        );
        for fine in [
            "console.log",
            "com10",
            "com",
            "aux1/nullable.c",
            "lpt\u{b9}x",
        ] {
            assert_eq!(first(&[(fine, false)]), None, "{fine}");
        }
        for reserved in ["NUL", "nul.tar.gz", "a/Com1 .txt", "LPT\u{b2}", "a/... /b"] {
            assert!(first(&[(reserved, false)]).is_some(), "{reserved}");
        }
        assert_eq!(
            first(&[("logs/12:30.txt", false)]),
            Some(
                "logs/12:30.txt is absolute, holds .. or a character no Windows name may hold"
                    .into()
            )
        );
        assert_eq!(
            first(&[("src/Readme.md", false), ("src/README.md", false)]),
            Some("src/README.md and src/Readme.md are one name on Windows".into())
        );
        assert_eq!(
            first(&[("Src/a", false), ("src/b", false)]),
            Some("src/b and Src are one name on Windows".into())
        );
        assert_eq!(
            first(&[("a", false), ("a/b", false)]),
            Some("a is both a file and directory on Windows".into())
        );
    }
}
