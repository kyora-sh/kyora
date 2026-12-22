use std::collections::HashSet;
use std::fs;
use std::sync::LazyLock;

use regex_lite::Regex;

use super::agents::{Staged, read_text, real};
use super::claude::local_paths;
use super::paths::{PathMap, join, relative};

/// what goes into the VM user's ~/.claude, at most
const MAX_COPIED_FILE: u64 = 512 * 1024;
const MAX_COPIED_TOTAL: u64 = 8 * 1024 * 1024;
const MAX_NESTED: usize = 200;
/// the project's directories Claude Code reads from `.claude/`, as user-level ones
const USER_SCOPE_DIRS: [&str; 4] = ["skills", "agents", "commands", "output-styles"];

/// Whether a file of the repo's really is inside it, every symlink resolved: a committed symlink
/// to ~/.ssh/id_ed25519 reads as nothing.
fn is_inside(root: &str, path: &str) -> bool {
    match (real(root), real(path)) {
        (Some(root), Some(path)) => path
            .strip_prefix(&root)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(std::path::MAIN_SEPARATOR)),
        _ => false,
    }
}

pub fn read_inside(root: &str, path: &str) -> Option<String> {
    is_inside(root, path).then(|| read_text(path).ok())?
}

fn slug(rel: &str) -> String {
    let words: Vec<&str> = rel
        .split(|letter: char| !letter.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    if words.is_empty() {
        "root".into()
    } else {
        words.join("-")
    }
}

/// the laptop-only path a frontmatter hook of an agent or skill names
fn laptop_hook(text: &str, root: &str) -> Option<String> {
    static COMMAND: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"command:\s*(.+)").expect("a valid pattern"));
    let front = text.strip_prefix("---\n")?;
    let front = &front[..front.find("\n---")?];
    if !front.lines().any(|line| line.starts_with("hooks:")) {
        return None;
    }
    COMMAND.captures_iter(front).find_map(|found| {
        let command = &found[1];
        let command = command.strip_prefix(['"', '\'']).unwrap_or(command);
        let command = command.strip_suffix(['"', '\'']).unwrap_or(command);
        local_paths(command, root).into_iter().next()
    })
}

/// the directory a CLAUDE.md speaks for
fn instructed(file: &str) -> Option<&str> {
    let dir = file.strip_suffix("CLAUDE.md")?;
    let dir = match dir.strip_suffix(".claude/") {
        Some(above) if above.is_empty() || above.ends_with('/') => above,
        _ => dir,
    };
    if dir.is_empty() {
        return Some(dir);
    }
    dir.strip_suffix('/')
}

#[derive(Default)]
pub struct Instructions {
    /// CLAUDE.md files the VM user's own imports, read in place from the repo
    pub imports: Vec<String>,
    pub files: Vec<Staged>,
}

struct Copying<'a> {
    root: &'a str,
    dropped: &'a mut Vec<String>,
    files: Vec<Staged>,
    total: u64,
}

impl Copying<'_> {
    fn is_inside(&mut self, rel: &str) -> bool {
        let inside = is_inside(self.root, &join(self.root, rel));
        if !inside {
            self.dropped
                .push(format!("{rel} (a symlink out of the repo)"));
        }
        inside
    }

    fn copy(&mut self, from: &str, to: String) {
        if !self.is_inside(from) {
            return;
        }
        let path = join(self.root, from);
        let size = fs::metadata(&path).map_or(0, |stats| stats.len());
        if size > MAX_COPIED_FILE || self.total + size > MAX_COPIED_TOTAL {
            let why = if size > MAX_COPIED_FILE {
                "too large"
            } else {
                "past the size kyora session copies"
            };
            self.dropped
                .push(format!("{from} ({why} to copy into the VM's ~/.claude)"));
            return;
        }
        if let Ok(contents) = fs::read(path) {
            self.total += size;
            self.files.push(Staged::new(to, contents));
        }
    }
}

/// The project's instructions, rules, skills, agents, commands and output styles, for a VM whose
/// Claude Code reads only the user's: CLAUDE.md of the session's directory and every one above it
/// is imported; one deeper down becomes a rule for the paths under it; the rest is copied, less
/// an agent or skill whose hooks name something only this laptop has.
pub fn collect(
    root: &str,
    cwd: &str,
    map: &PathMap,
    files: &[String],
    dropped: &mut Vec<String>,
) -> Instructions {
    let have: HashSet<&str> = files.iter().map(String::as_str).collect();
    let here = relative(root, cwd).unwrap_or_default();
    let mut chain = vec![String::new()];
    for part in here.split('/').filter(|part| !part.is_empty()) {
        let above = chain.last().map_or("", String::as_str);
        let dir = at(above, part);
        chain.push(dir);
    }
    let mut copying = Copying {
        root,
        dropped,
        files: Vec::new(),
        total: 0,
    };
    let mut imports = Vec::new();
    for dir in &chain {
        for name in ["CLAUDE.md", ".claude/CLAUDE.md"] {
            let file = at(dir, name);
            if have.contains(file.as_str()) && copying.is_inside(&file) {
                imports.push(map.to_remote(&join(root, &file)));
            }
        }
    }

    let below = |dir: &str| here.is_empty() || dir.starts_with(&format!("{here}/"));
    let nested: Vec<(&String, &str)> = files
        .iter()
        .filter_map(|file| Some((file, instructed(file)?)))
        .filter(|(_, dir)| !chain.iter().any(|above| above == dir) && below(dir))
        .collect();
    if nested.len() > MAX_NESTED {
        copying.dropped.push(format!(
            "{} nested CLAUDE.md files past the first {MAX_NESTED}",
            nested.len() - MAX_NESTED
        ));
    }
    for (file, dir) in nested.into_iter().take(MAX_NESTED) {
        if !copying.is_inside(file) {
            continue;
        }
        let scope = dir[here.len()..].trim_start_matches('/');
        let import = map.to_remote(&join(root, file));
        copying.files.push(Staged::new(
            format!(".claude/rules/kyora-project/nested/{}.md", slug(file)),
            format!("---\npaths:\n  - \"{scope}/**\"\n---\n@{import}\n"),
        ));
    }

    for dir in &chain {
        let base = at(dir, ".claude/");
        let own = |kind: &str| {
            let prefix = format!("{base}{kind}/");
            let mut own: Vec<&String> = files
                .iter()
                .filter(|file| file.starts_with(&prefix))
                .collect();
            own.sort();
            (prefix, own)
        };
        let (prefix, rules) = own("rules");
        for file in rules.into_iter().filter(|file| file.ends_with(".md")) {
            let rel = &file[prefix.len()..];
            copying.copy(
                file,
                format!(".claude/rules/kyora-project/{}/{rel}", slug(dir)),
            );
        }
        for kind in USER_SCOPE_DIRS {
            let (prefix, own) = own(kind);
            // a skill is its directory: one with a laptop-only hook stays behind whole
            let mut refused = Vec::new();
            for file in own.iter().filter(|file| file.ends_with(".md")) {
                let text = read_inside(root, &join(root, file)).unwrap_or_default();
                let Some(hook) = laptop_hook(&text, root) else {
                    continue;
                };
                let rel = &file[prefix.len()..];
                let unit = match rel.find('/').filter(|_| kind == "skills") {
                    Some(end) => &file[..=prefix.len() + end],
                    None => file.as_str(),
                };
                copying.dropped.push(format!(
                    "{unit} (a hook names {hook}, which is on this laptop only)"
                ));
                refused.push(unit);
            }
            for file in own {
                let stays = refused
                    .iter()
                    .any(|unit| file == unit || (unit.ends_with('/') && file.starts_with(unit)));
                if !stays {
                    copying.copy(file, format!(".claude/{kind}/{}", &file[prefix.len()..]));
                }
            }
        }
    }
    Instructions {
        imports,
        files: copying.files,
    }
}

fn at(dir: &str, rel: &str) -> String {
    if dir.is_empty() {
        rel.to_owned()
    } else {
        format!("{dir}/{rel}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_md_speaks_for_its_directory() {
        assert_eq!(instructed("CLAUDE.md"), Some(""));
        assert_eq!(instructed(".claude/CLAUDE.md"), Some(""));
        assert_eq!(instructed("a/b/.claude/CLAUDE.md"), Some("a/b"));
        assert_eq!(instructed("a/CLAUDE.md"), Some("a"));
        assert_eq!(instructed("a/x.claude/CLAUDE.md"), Some("a/x.claude"));
        assert_eq!(instructed("a/MYCLAUDE.md"), None);
    }

    #[test]
    fn hooks_in_frontmatter_count_only_there() {
        let text = "---\nname: x\nhooks:\n  Stop:\n    - command: \"~/x\"\n---\nbody";
        assert_eq!(laptop_hook(text, "/repo").as_deref(), Some("~"));
        assert_eq!(
            laptop_hook("---\nname: x\n---\nhooks:\ncommand: ~/x", "/repo"),
            None
        );
        assert_eq!(slug("a/.claude/CLAUDE.md"), "a-claude-CLAUDE-md");
        assert_eq!(slug(""), "root");
    }
}
