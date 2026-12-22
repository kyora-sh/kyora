use std::fs;

use super::agents::{
    Agent, Conversation, Launch, Plan, Staged, env, home, is_session_id, read_text, session_root,
    walk,
};
use super::jsonl::{Edit, Entry, moved};
use super::paths::{PathMap, basename, join, relative};
use crate::core::output::{Error, Result};

/// Codex keeps `sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl`, whose first line is a
/// `session_meta` entry with the id and the cwd, and finds a session by id wherever it was started.
fn codex_home() -> String {
    env("CODEX_HOME").unwrap_or_else(|| join(&home(), ".codex"))
}

pub fn rollout_id(name: &str) -> Option<&str> {
    let is =
        |part: Option<&str>, text: &str| part.is_some_and(|part| part.eq_ignore_ascii_case(text));
    let end = name.len().checked_sub(".jsonl".len())?;
    if !is(name.get(..8), "rollout-") || !is(name.get(end..), ".jsonl") {
        return None;
    }
    let stem = name.get(8..end)?;
    let at = stem.len().checked_sub(36)?;
    let time = stem.get(..at)?.strip_suffix('-')?;
    let id = stem.get(at..)?;
    (!time.is_empty() && is_session_id(id)).then_some(id)
}

fn meta(text: &str) -> (Option<String>, Option<String>) {
    text.split('\n')
        .filter_map(Entry::parse)
        .find(|entry| entry.text("type").as_deref() == Some("session_meta"))
        .and_then(|entry| entry.object("payload"))
        .map(|payload| (payload.text("cwd"), payload.text("cli_version")))
        .unwrap_or_default()
}

pub fn find(top: &str, id: Option<&str>) -> Result<Conversation> {
    if let Some(id) = id.filter(|id| !is_session_id(id)) {
        return Err(Error::failed(format!(
            "--session {id}: a Codex session id is a UUID"
        )));
    }
    let sessions = join(&codex_home(), "sessions");
    let mut best = None;
    for rel in walk(&sessions)? {
        let Some(found) = rollout_id(basename(&rel)) else {
            continue;
        };
        if id.is_some_and(|id| !id.eq_ignore_ascii_case(found)) {
            continue;
        }
        let file = join(&sessions, &rel);
        let (cwd, version) = meta(&read_text(&file)?);
        let Some(cwd) = cwd
            .clone()
            .filter(|cwd| !cwd.is_empty() && session_root(cwd, top).is_some())
        else {
            if let Some(id) = id {
                let cwd = cwd.as_deref().unwrap_or("an unknown directory");
                return Err(Error::failed(format!(
                    "Codex session {id} ran in {cwd}, which is not inside {top}"
                )));
            }
            continue;
        };
        let at = fs::metadata(&file)?.modified()?;
        if best.as_ref().is_none_or(|(newest, _)| at > *newest) {
            let id = found.to_owned();
            best = Some((
                at,
                Conversation {
                    agent: Agent::Codex,
                    id,
                    cwd,
                    file,
                    extra: None,
                    model: None,
                    version,
                },
            ));
        }
    }
    best.map(|(_, session)| session).ok_or_else(|| {
        Error::failed(match id {
            Some(id) => format!("no Codex session {id} under {sessions}"),
            None => format!("no Codex session for {top} under {sessions}"),
        })
    })
}

pub fn remote_file(session: &Conversation) -> String {
    let rel = relative(&codex_home(), &session.file).unwrap_or_else(|| session.file.clone());
    format!(".codex/{rel}")
}

pub fn stage(session: &Conversation, map: &PathMap) -> Result<Vec<Staged>> {
    let text = read_text(&session.file)?;
    let text = if map.is_same() {
        text
    } else {
        rewrite_cwd(&text, &map.local, &map.remote)
    };
    Ok(vec![Staged::new(remote_file(session), text)])
}

pub fn launch(session: &Conversation, options: &Launch<'_>) -> Plan {
    let mut argv: Vec<String> = [
        "codex",
        "exec",
        "resume",
        &session.id,
        "--json",
        "--dangerously-bypass-approvals-and-sandbox",
    ]
    .map(str::to_owned)
    .into();
    if let Some(model) = options.model.filter(|model| !model.is_empty()) {
        argv.extend(["--model".into(), model.into()]);
    }
    argv.push(options.prompt.into());
    Plan {
        argv,
        env: Vec::new(),
        bin: "codex",
        package: "@openai/codex",
        version: session.version.clone(),
    }
}

pub fn rename(text: &str, from: &str, to: &str) -> String {
    Edit {
        within: Some("payload"),
        field: "id",
        kind: Some("session_meta"),
        to: &|id| (id == from).then(|| to.to_owned()),
    }
    .over(text)
}

pub fn rewrite_cwd(text: &str, from: &str, to: &str) -> String {
    Edit {
        within: Some("payload"),
        field: "cwd",
        kind: None,
        to: &moved(from, to),
    }
    .over(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollouts_are_told_by_their_name() {
        let id = "0f2b3c4d-1111-4222-8333-944455556666";
        assert_eq!(
            rollout_id(&format!("rollout-2026-12-01T10-00-00-{id}.jsonl")),
            Some(id)
        );
        assert_eq!(rollout_id(&format!("ROLLOUT-x-{id}.JSONL")), Some(id));
        for name in [
            format!("rollout-{id}.jsonl"),
            format!("rollout-x-{id}.json"),
            format!("rollout-x-{}.jsonl", &id[1..]),
        ] {
            assert_eq!(rollout_id(&name), None, "{name}");
        }
    }
}
