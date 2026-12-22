use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::paths::{PathMap, basename, dirname, join, relative, within};
use super::{claude, codex};
use crate::core::output::{Error, Result};
use crate::core::units::now_ms;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Agent {
    Claude,
    Codex,
}

/// a conversation on the laptop
#[derive(Clone, Debug)]
pub struct Conversation {
    pub agent: Agent,
    pub id: String,
    /// the directory the agent ran in, as the agent spells it
    pub cwd: String,
    pub file: String,
    /// a directory that belongs to it (Claude's subagent transcripts and tool results)
    pub extra: Option<String>,
    pub model: Option<String>,
    pub version: Option<String>,
}

/// a file for the VM, relative to its HOME
#[derive(Debug)]
pub struct Staged {
    pub rel: String,
    pub contents: Vec<u8>,
}

impl Staged {
    pub fn new(rel: impl Into<String>, contents: impl Into<Vec<u8>>) -> Self {
        Self {
            rel: rel.into(),
            contents: contents.into(),
        }
    }
}

#[derive(Default)]
pub struct Prepared {
    pub files: Vec<Staged>,
    /// what was left out, one line each
    pub dropped: Vec<String>,
    /// arguments the agent needs for the config to apply
    pub args: Vec<String>,
}

pub struct Launch<'a> {
    pub prompt: &'a str,
    pub permission_mode: &'a str,
    /// where model calls go and the session's token for it; None when credentials were copied
    pub broker: Option<(&'a str, &'a str)>,
    pub config_args: &'a [String],
    pub model: Option<&'a str>,
}

pub struct Plan {
    pub argv: Vec<String>,
    pub env: Vec<(&'static str, String)>,
    pub bin: &'static str,
    pub package: &'static str,
    pub version: Option<String>,
}

impl Agent {
    pub const ALL: [Self; 2] = [Self::Claude, Self::Codex];

    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|agent| agent.id() == id)
    }

    /// a conversation of this repo: by id, or the newest one
    pub fn find(self, cwd: &str, top: &str, id: Option<&str>) -> Result<Conversation> {
        match self {
            Self::Claude => claude::find(cwd, top, id),
            Self::Codex => codex::find(top, id),
        }
    }

    /// the transcript and what belongs to it, for the VM's HOME
    pub fn stage(self, session: &Conversation, map: &PathMap) -> Result<Vec<Staged>> {
        match self {
            Self::Claude => claude::stage(session, map),
            Self::Codex => codex::stage(session, map),
        }
    }

    /// the project's own config: what is portable goes, what points at this laptop is dropped
    pub fn config(
        self,
        session: &Conversation,
        map: &PathMap,
        ignored: &dyn Fn(&str) -> bool,
        files: &[String],
    ) -> Prepared {
        match self {
            Self::Claude => claude::config(session, map, ignored, files),
            Self::Codex => Prepared::default(),
        }
    }

    /// where the transcript is in the VM, relative to its HOME
    pub fn export_paths(self, session: &Conversation, map: &PathMap) -> (String, Option<String>) {
        match self {
            Self::Claude => claude::export_paths(session, map),
            Self::Codex => (codex::remote_file(session), None),
        }
    }

    pub fn launch(self, session: &Conversation, options: &Launch<'_>) -> Plan {
        match self {
            Self::Claude => claude::launch(session, options),
            Self::Codex => codex::launch(session, options),
        }
    }

    fn rename(self, text: &str, from: &str, to: &str) -> String {
        match self {
            Self::Claude => claude::rename(text, from, to),
            Self::Codex => codex::rename(text, from, to),
        }
    }

    fn rewrite_cwd(self, text: &str, from: &str, to: &str) -> String {
        match self {
            Self::Claude => claude::rewrite_cwd(text, from, to),
            Self::Codex => codex::rewrite_cwd(text, from, to),
        }
    }

    /// where a fork with `id` goes, next to the conversation
    fn fork_file(self, session: &Conversation, id: &str) -> (String, Option<String>) {
        let dir = dirname(&session.file);
        match self {
            Self::Claude => (join(dir, &format!("{id}.jsonl")), Some(join(dir, id))),
            Self::Codex => {
                let name = basename(&session.file);
                let name = codex::rollout_id(name)
                    .map_or_else(|| name.to_owned(), |old| name.replacen(old, id, 1));
                (join(dir, &name), None)
            }
        }
    }

    /// a kyora-switch slot's login as files in the VM (the explicit, unsafe opt-in)
    pub fn copied_credentials(self, slot: &BTreeMap<String, String>) -> Result<Staged> {
        let (from, to) = match self {
            Self::Claude => ("credentials.json", ".claude/.credentials.json"),
            Self::Codex => ("auth.json", ".codex/auth.json"),
        };
        match slot.get(from).filter(|contents| !contents.is_empty()) {
            Some(contents) => Ok(Staged::new(to, contents.as_str())),
            None => Err(Error::failed(format!("that slot has no {from}"))),
        }
    }
}

/// an environment variable as it is; None when unset or empty
pub fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

pub fn home() -> String {
    env("HOME")
        .or_else(|| Some(std::env::home_dir()?.to_string_lossy().into_owned()))
        .unwrap_or_default()
}

pub fn sha256(data: impl AsRef<[u8]>) -> String {
    Sha256::digest(data)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// a file as text, what is no UTF-8 in it replaced
pub fn read_text(path: &str) -> std::io::Result<String> {
    Ok(match String::from_utf8(fs::read(path)?) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    })
}

/// true for a dangling symlink too
pub fn exists(path: &str) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// a directory's names, sorted
pub fn listing(dir: &str) -> std::io::Result<Vec<String>> {
    let mut names = fs::read_dir(dir)?
        .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
        .collect::<std::io::Result<Vec<String>>>()?;
    names.sort();
    Ok(names)
}

/// a directory's names, sorted; none when it can't be read
pub fn names(dir: &str) -> Vec<String> {
    listing(dir).unwrap_or_default()
}

/// every file under `dir`, relative to it; a directory that can't be read has none
pub fn walk(dir: &str) -> std::io::Result<Vec<String>> {
    let mut found = Vec::new();
    walk_into(dir, "", &mut found)?;
    Ok(found)
}

fn walk_into(dir: &str, prefix: &str, found: &mut Vec<String>) -> std::io::Result<()> {
    for name in names(&join(dir, prefix)) {
        let rel = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        let stats = fs::symlink_metadata(join(dir, &rel))?;
        if stats.is_dir() {
            walk_into(dir, &rel, found)?;
        } else if stats.is_file() {
            found.push(rel);
        }
    }
    Ok(())
}

pub fn real(path: &str) -> Option<String> {
    Some(fs::canonicalize(path).ok()?.to_string_lossy().into_owned())
}

/// the repo root as the agent spells it: its recorded cwd, less however deep inside the repo that was
pub fn session_root(cwd: &str, top: &str) -> Option<String> {
    let real_cwd = real(cwd).unwrap_or_else(|| cwd.to_owned());
    let real_top = real(top).unwrap_or_else(|| top.to_owned());
    if !within(&real_top, &real_cwd) {
        return None;
    }
    match relative(&real_top, &real_cwd)?.as_str() {
        "" => Some(cwd.to_owned()),
        rel => Some(cwd.strip_suffix(rel)?.strip_suffix('/')?.to_owned()),
    }
}

/// written next to its final name, then moved over it, only this user's to read: nothing reads half a file
pub fn write_atomic(path: &str, contents: impl AsRef<[u8]>) -> Result<()> {
    let mut dir = fs::DirBuilder::new();
    let mut file = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        dir.mode(0o700);
        file.mode(0o600);
    }
    dir.recursive(true).create(dirname(path))?;
    let tmp = format!("{path}.kyora-{}-{}.tmp", std::process::id(), now_ms());
    file.write(true).create(true).truncate(true);
    std::io::Write::write_all(&mut file.open(&tmp)?, contents.as_ref())?;
    fs::rename(tmp, path)?;
    Ok(())
}

/// a session id an agent made: a UUID, nothing that could walk out of its directory
pub fn is_session_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

/// the laptop's copy of a conversation: the one that went up, or the fork a pull made
pub struct Copy<'a> {
    pub id: &'a str,
    pub file: &'a str,
    pub extra: Option<&'a str>,
    /// its hash as it was last written or read
    pub hash: &'a str,
}

/// what a pull did with the conversation, as --json tells it, and where a fork's directory is
pub struct Restored {
    pub outcome: Value,
    pub fork_extra: Option<String>,
}

/// The VM's conversation back onto the laptop. A copy that is still what went up is replaced; one
/// that changed (someone resumed it here meanwhile) is left alone, and the VM's becomes a new
/// conversation beside it: two drivers never write into one transcript.
pub fn restore(
    session: &Conversation,
    local: &Copy<'_>,
    exported: (&str, Option<&str>),
    map: &PathMap,
) -> Result<Restored> {
    let agent = session.agent;
    let back = |text: String, id: &str| {
        let text = if map.is_same() {
            text
        } else {
            agent.rewrite_cwd(&text, &map.remote, &map.local)
        };
        if id == session.id {
            text
        } else {
            agent.rename(&text, &session.id, id)
        }
    };
    let text = read_text(exported.0)?;
    let current = fs::read(local.file).ok().map(sha256);
    let outcome = |kind: &str, id: &str, file: &str, hash: &str| json!({ "kind": kind, "id": id, "file": file, "hash": hash });
    if current.as_deref().is_some_and(|hash| hash != local.hash) {
        let id = uuid::Uuid::new_v4().to_string();
        let (file, extra) = agent.fork_file(session, &id);
        let contents = back(text, &id);
        write_atomic(&file, &contents)?;
        if let (Some(from), Some(to)) = (exported.1, &extra) {
            copy_extra(from, to, |text| back(text, &id))?;
        }
        let mut outcome = outcome("forked", &id, &file, &sha256(contents));
        outcome["from"] = json!(local.id);
        return Ok(Restored {
            outcome,
            fork_extra: extra,
        });
    }
    let contents = back(text, local.id);
    let hash = sha256(&contents);
    let mut kind = "unchanged";
    if current.as_ref() != Some(&hash) {
        kind = "updated";
        write_atomic(local.file, contents)?;
        if let (Some(from), Some(to)) = (exported.1, local.extra) {
            copy_extra(from, to, |text| back(text, local.id))?;
        }
    }
    Ok(Restored {
        outcome: outcome(kind, local.id, local.file, &hash),
        fork_extra: None,
    })
}

/// a conversation's directory, its transcripts changed like the main one
fn copy_extra(from: &str, to: &str, change: impl Fn(String) -> String) -> Result<()> {
    for rel in walk(from)? {
        let source = join(from, &rel);
        let contents = if is_transcript(&rel) {
            change(read_text(&source)?).into_bytes()
        } else {
            fs::read(source)?
        };
        write_atomic(&join(to, &rel), contents)?;
    }
    Ok(())
}

pub fn is_transcript(name: &str) -> bool {
    Path::new(name)
        .extension()
        .is_some_and(|extension| extension == "jsonl")
}
