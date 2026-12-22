use std::fs;

use serde_json::{Map, Value, json};

use super::agents::{
    Agent, Conversation, Launch, Plan, Prepared, Staged, env, exists, home, is_session_id,
    is_transcript, names, read_text, session_root, walk,
};
use super::instructions::{self, read_inside};
use super::jsonl::{Edit, Entry, lenient, moved};
use super::mcp::{self, Approval};
use super::paths::{
    PathMap, REMOTE_HOME, basename, claude_project_name, dirname, join, relative, within,
};
use super::slots::pretty;
use crate::core::output::{Error, Result};

pub type Settings = Map<String, Value>;

/// Claude Code keeps `projects/<encoded cwd>/<session id>.jsonl`, one JSON entry per line, and a
/// `<session id>/` directory beside it for subagent transcripts and tool results.
pub fn config_dir() -> String {
    env("CLAUDE_CONFIG_DIR").unwrap_or_else(|| join(&home(), ".claude"))
}

/// settings that run something on this laptop, or hand Claude Code a credential: never copied
const CREDENTIAL_KEYS: [&str; 6] = [
    "apiKeyHelper",
    "awsAuthRefresh",
    "awsCredentialExport",
    "otelHeadersHelper",
    "forceLoginMethod",
    "forceLoginOrgUUID",
];

/// decided on the laptop, never handed to the VM
const MCP_APPROVAL_KEYS: [&str; 3] = [
    "enabledMcpjsonServers",
    "disabledMcpjsonServers",
    "enableAllProjectMcpServers",
];

/// directories a command may name that the VM has too
const SYSTEM_PATHS: [&str; 9] = [
    "/usr/",
    "/bin/",
    "/sbin/",
    "/opt/",
    "/tmp/",
    "/etc/",
    "/dev/null",
    "/proc/",
    "/work/",
];

/// env a project may set that would take the broker's place
fn is_auth_env(name: &str) -> bool {
    name == "GOOGLE_APPLICATION_CREDENTIALS"
        || [
            "ANTHROPIC_",
            "CLAUDE_CODE_OAUTH",
            "CLAUDE_CODE_USE_",
            "AWS_",
            "CLOUD_ML_",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

/// Absolute paths (and ~, $HOME) a command names that aren't the project's own: what a hook or an
/// MCP server would find missing in the VM. One with a drive always is: the VM has the repo at /work then.
pub fn local_paths(command: &str, project: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(first) = command[at..].chars().next() {
        let boundary = first.is_whitespace() || "'\"=:(`".contains(first);
        let start = at + first.len_utf8();
        let (start, path) = if at == 0
            && let Some(path) = named_path(command)
        {
            (0, path)
        } else if boundary && let Some(path) = named_path(&command[start..]) {
            (start, path)
        } else {
            at = start;
            continue;
        };
        at = start + path.len();
        let is_systems = || {
            SYSTEM_PATHS
                .iter()
                .any(|system| path == system.trim_end_matches('/') || path.starts_with(system))
        };
        if path != "/" && (!path.starts_with('/') || !(within(project, path) || is_systems())) {
            found.push(path.to_owned());
        }
    }
    found
}

/// the path a text starts with: `~`, `$HOME`, `${HOME}`, or an absolute one (on Windows, with a drive) to its end
fn named_path(text: &str) -> Option<&str> {
    let ends = |rest: &str, is_end: fn(char) -> bool| rest.chars().next().is_none_or(is_end);
    if text.starts_with("${HOME}") {
        return Some(&text[..7]);
    }
    if let Some(rest) = text.strip_prefix("$HOME") {
        return ends(rest, |next| !next.is_ascii_alphanumeric() && next != '_')
            .then_some(&text[..5]);
    }
    if let Some(rest) = text.strip_prefix('~') {
        return ends(rest, |next| next.is_whitespace() || "/'\"".contains(next))
            .then_some(&text[..1]);
    }
    let has_drive = cfg!(windows)
        && matches!(text.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic());
    if !text.starts_with('/') && !has_drive {
        return None;
    }
    text.split(|next: char| next.is_whitespace() || "'\"`;|&)".contains(next))
        .next()
}

/// the first `max` UTF-16 units of a text, as JavaScript cuts it
pub fn cut(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}

fn json_object(text: Option<String>, what: &str, dropped: &mut Vec<String>) -> Option<Settings> {
    let parsed = lenient(&text?).and_then(|value| value.as_object().cloned());
    if parsed.is_none() {
        dropped.push(format!("{what}: not a JSON object, left out"));
    }
    parsed
}

/// The project's settings, then the local ones over them, as one user-level settings file for the
/// VM. Hooks that name a path outside the project are dropped one by one; credential helpers and
/// auth env always; the local file's own env and hooks too (it is personal, and where people keep
/// tokens). `permissions` never goes: its rules are command lines, and can carry tokens as well.
fn merge_settings(
    project: Option<&Settings>,
    local: Option<&Settings>,
    root: &str,
    dropped: &mut Vec<String>,
) -> Settings {
    let mut merged = Settings::new();
    let mut hooks = Settings::new();
    for (source, settings) in [("settings.json", project), ("settings.local.json", local)] {
        let personal = source == "settings.local.json";
        for (key, value) in settings.into_iter().flatten() {
            let entries = value.as_object();
            match key.as_str() {
                key if CREDENTIAL_KEYS.contains(&key) => dropped.push(format!(
                    ".claude/{source}: {key} (credential helpers are not copied)"
                )),
                "enabledPlugins" | "extraKnownMarketplaces" => dropped.push(format!(
                    ".claude/{source}: {key} (plugins aren't installed in the VM)"
                )),
                "env" if personal => {
                    let count = entries.map_or(0, Map::len);
                    if count > 0 {
                        let s = if count == 1 { "" } else { "s" };
                        dropped.push(format!(".claude/settings.local.json: env ({count} variable{s}; the local file is where secrets live)"));
                    }
                }
                "env" => {
                    let mut env = Settings::new();
                    for (name, setting) in entries.into_iter().flatten() {
                        if is_auth_env(name) {
                            dropped.push(format!(
                                ".claude/{source}: env {name} (local credentials are not copied)"
                            ));
                        } else {
                            env.insert(name.clone(), setting.clone());
                        }
                    }
                    merged.insert(key.clone(), env.into());
                }
                "statusLine" => {}
                "hooks" if personal => {
                    if entries.is_some_and(|entries| !entries.is_empty()) {
                        dropped.push(".claude/settings.local.json: hooks (the local file is personal; its commands stay here)".into());
                    }
                }
                "hooks" if entries.is_some() => {
                    for (event, groups) in entries.into_iter().flatten() {
                        let kept = portable_hooks(event, groups, root, source, dropped);
                        if !kept.is_empty() {
                            hooks.insert(event.clone(), kept.into());
                        }
                    }
                }
                "permissions" => dropped.push(format!(".claude/{source}: permissions (rules are command lines, and can carry tokens; the VM runs with its own --permission-mode)")),
                key if MCP_APPROVAL_KEYS.contains(&key) => {}
                _ => {
                    merged.insert(key.clone(), value.clone());
                }
            }
        }
    }
    if !hooks.is_empty() {
        merged.insert("hooks".into(), hooks.into());
    }
    merged
}

/// an event's hook groups without the hooks that name something only this laptop has
fn portable_hooks(
    event: &str,
    groups: &Value,
    root: &str,
    source: &str,
    dropped: &mut Vec<String>,
) -> Vec<Value> {
    let mut kept = Vec::new();
    for group in groups.as_array().into_iter().flatten() {
        let mut hooks = group["hooks"].as_array().cloned().unwrap_or_default();
        hooks.retain(|hook| {
            let Some(command) = hook["command"].as_str() else {
                return true;
            };
            let paths = local_paths(command, root);
            let Some(path) = paths.first() else {
                return true;
            };
            let matcher = group["matcher"]
                .as_str()
                .filter(|matcher| !matcher.is_empty())
                .map(|matcher| format!(" ({matcher})"))
                .unwrap_or_default();
            dropped.push(format!(
                ".claude/{source}: {event} hook{matcher} `{}` (names {path}, which is on this laptop only)",
                cut(command, 80)
            ));
            false
        });
        if !hooks.is_empty() {
            let mut group = group.clone();
            group["hooks"] = hooks.into();
            kept.push(group);
        }
    }
    kept
}

/// where a transcript says it ran, on what model, and the version that wrote it last
#[derive(Default)]
struct Facts {
    cwd: Option<String>,
    model: Option<String>,
    version: Option<String>,
}

fn describe(text: &str) -> Facts {
    let mut facts = Facts::default();
    for entry in text.split('\n').filter_map(Entry::parse) {
        if facts.cwd.is_none() {
            facts.cwd = entry.text("cwd");
        }
        if let Some(version) = entry.text("version") {
            facts.version = Some(version);
        }
        if entry.text("type").as_deref() == Some("assistant")
            && let Some(message) = entry.object("message")
            && let Some(model) = message.text("model")
            && !model.starts_with('<')
        {
            facts.model = Some(model);
        }
    }
    facts
}

/// the newest transcript of each directory, the earlier directory's when two are as new
fn newest(dirs: &[String]) -> std::io::Result<Option<String>> {
    let mut best = None;
    for dir in dirs {
        for name in names(dir) {
            if !name.strip_suffix(".jsonl").is_some_and(is_session_id) {
                continue;
            }
            let file = join(dir, &name);
            let at = fs::metadata(&file)?.modified()?;
            if best.as_ref().is_none_or(|(newest, _)| at > *newest) {
                best = Some((at, file));
            }
        }
    }
    Ok(best.map(|(_, file)| file))
}

pub fn find(cwd: &str, top: &str, id: Option<&str>) -> Result<Conversation> {
    let projects = join(&config_dir(), "projects");
    let mut dirs = vec![
        join(&projects, &claude_project_name(cwd)),
        join(&projects, &claude_project_name(top)),
    ];
    let file = if let Some(id) = id {
        if !is_session_id(id) {
            return Err(Error::failed(format!(
                "--session {id}: a Claude Code session id is a UUID"
            )));
        }
        // started in a subdirectory: any project directory may have it
        dirs.extend(names(&projects).iter().map(|name| join(&projects, name)));
        dirs.iter()
            .map(|dir| join(dir, &format!("{id}.jsonl")))
            .find(|file| exists(file))
            .ok_or_else(|| Error::failed(format!("no Claude Code session {id} under {projects}")))?
    } else {
        newest(&dirs)?.ok_or_else(|| {
            Error::failed(format!("no Claude Code session for {top} under {projects} (start one with `claude` first, or pass --session <id>)"))
        })?
    };
    let facts = describe(&read_text(&file)?);
    let id = basename(&file).trim_end_matches(".jsonl").to_owned();
    let cwd = facts
        .cwd
        .filter(|cwd| !cwd.is_empty())
        .ok_or_else(|| Error::failed(format!("{file}: no working directory recorded in it")))?;
    if session_root(&cwd, top).is_none() {
        return Err(Error::failed(format!(
            "session {id} ran in {cwd}, which is not inside {top}"
        )));
    }
    let extra = Some(join(dirname(&file), &id)).filter(|extra| exists(extra));
    Ok(Conversation {
        agent: Agent::Claude,
        id,
        cwd,
        file,
        extra,
        model: facts.model,
        version: facts.version,
    })
}

fn remote_base(session: &Conversation, map: &PathMap) -> String {
    let name = claude_project_name(&map.to_remote(&session.cwd));
    format!(".claude/projects/{name}/{}", session.id)
}

pub fn stage(session: &Conversation, map: &PathMap) -> Result<Vec<Staged>> {
    let base = remote_base(session, map);
    let transcript = |path: &str| -> Result<String> {
        let text = read_text(path)?;
        Ok(if map.is_same() {
            text
        } else {
            rewrite_cwd(&text, &map.local, &map.remote)
        })
    };
    let mut files = vec![Staged::new(
        format!("{base}.jsonl"),
        transcript(&session.file)?,
    )];
    if let Some(extra) = &session.extra {
        for rel in walk(extra)? {
            let path = join(extra, &rel);
            let contents = if is_transcript(&rel) {
                transcript(&path)?.into_bytes()
            } else {
                fs::read(&path)?
            };
            files.push(Staged::new(format!("{base}/{rel}"), contents));
        }
    }
    Ok(files)
}

pub fn export_paths(session: &Conversation, map: &PathMap) -> (String, Option<String>) {
    let base = remote_base(session, map);
    (format!("{base}.jsonl"), Some(base))
}

/// The VM runs Claude Code with `--setting-sources user`, so nothing of the repo's own settings,
/// hooks or MCP servers applies there: what is portable of them becomes the VM user's config.
pub fn config(
    session: &Conversation,
    map: &PathMap,
    ignored: &dyn Fn(&str) -> bool,
    files: &[String],
) -> Prepared {
    let root = &session_root(&session.cwd, &map.local).unwrap_or_else(|| map.local.clone());
    let project = &session.cwd;
    let below = |rel: &str| match relative(root, project).as_deref() {
        None | Some("") => rel.to_owned(),
        Some(dir) => format!("{dir}/{rel}"),
    };
    let mut dropped = Vec::new();
    let mut settings = |name: &str| {
        let what = format!(".claude/{name}");
        json_object(
            read_inside(root, &join(project, &what)),
            &what,
            &mut dropped,
        )
    };
    let shared = settings("settings.json");
    let local = settings("settings.local.json");
    let merged = merge_settings(shared.as_ref(), local.as_ref(), root, &mut dropped);
    let user = json_object(
        read_text(&join(&config_dir(), "settings.json")).ok(),
        "your Claude Code settings.json",
        &mut Vec::new(),
    );
    let approval = Approval::new(user.as_ref(), shared.as_ref(), local.as_ref());

    // .mcp.json at the top and where the session runs, the deeper one winning; a gitignored one is personal, and stays
    let mut servers = Settings::new();
    let mut places = vec![(root, ".mcp.json".to_owned())];
    if project != root {
        places.push((project, below(".mcp.json")));
    }
    for (dir, rel) in places {
        let path = join(dir, ".mcp.json");
        if !exists(&path) {
            continue;
        }
        if ignored(&rel) {
            dropped.push(format!(
                "{rel} (gitignored: personal, and where tokens live)"
            ));
            continue;
        }
        let config = json_object(read_inside(root, &path), &rel, &mut dropped);
        servers.extend(mcp::portable(
            config.as_ref(),
            root,
            &mut dropped,
            &approval,
        ));
    }

    let instructions = instructions::collect(root, project, map, files, &mut dropped);
    let trusted = json!({ "hasTrustDialogAccepted": true, "hasCompletedProjectOnboarding": true });
    let mut projects = Settings::new();
    projects.insert(map.to_remote(&session.cwd), trusted);
    let mut staged = vec![
        Staged::new(".claude/settings.json", pretty(&merged)),
        Staged::new(
            ".kyora-session/mcp.json",
            pretty(&json!({ "mcpServers": servers })),
        ),
        // a fresh install would stop at onboarding and the trust dialog: both are this user's to have accepted already
        Staged::new(
            ".claude.json",
            pretty(&json!({
                "hasCompletedOnboarding": true,
                "bypassPermissionsModeAccepted": true,
                "projects": projects,
            })),
        ),
    ];
    staged.extend(instructions.files);

    let mut memory = Vec::new();
    let (inline, imported): (Vec<String>, Vec<String>) = instructions
        .imports
        .into_iter()
        .partition(|path| path.contains(char::is_whitespace));
    if !imported.is_empty() {
        memory.push("<!-- the project's instructions, imported from the repo by kyora session up (the VM runs Claude Code with --setting-sources user) -->".to_owned());
        memory.extend(imported.iter().map(|path| format!("@{path}")));
    }
    for path in inline {
        let text = map
            .to_local_inside(&path)
            .and_then(|local| read_inside(&map.local, &local));
        if let Some(text) = text {
            memory.push(format!("<!-- {path}, copied by kyora session up -->"));
            memory.push(text);
        }
    }
    let personal = join(project, "CLAUDE.local.md");
    if exists(&personal)
        && ignored(&below("CLAUDE.local.md"))
        && let Some(text) = read_inside(root, &personal)
    {
        memory.push(
            "<!-- the project's CLAUDE.local.md, brought along by kyora session up -->".into(),
        );
        memory.push(text);
    }
    if !memory.is_empty() {
        staged.push(Staged::new(
            ".claude/CLAUDE.md",
            format!("{}\n", memory.join("\n")),
        ));
    }
    Prepared {
        files: staged,
        dropped,
        args: [
            "--setting-sources",
            "user",
            "--strict-mcp-config",
            "--mcp-config",
            &format!("{REMOTE_HOME}/.kyora-session/mcp.json"),
        ]
        .map(str::to_owned)
        .into(),
    }
}

pub fn launch(session: &Conversation, options: &Launch<'_>) -> Plan {
    let mut argv: Vec<String> = [
        "claude",
        "-p",
        "--resume",
        &session.id,
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        options.permission_mode,
    ]
    .map(str::to_owned)
    .into();
    argv.extend_from_slice(options.config_args);
    if let Some(model) = options.model.or(session.model.as_deref())
        && !model.is_empty()
    {
        argv.extend(["--model".into(), model.into()]);
    }
    argv.push(options.prompt.into());
    // no telemetry, error reports, update checks or feature flags: the VM only talks to the broker
    let mut env = vec![
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".to_owned()),
        ("DISABLE_AUTOUPDATER", "1".to_owned()),
    ];
    if let Some((url, token)) = options.broker {
        env.push(("ANTHROPIC_BASE_URL", url.to_owned()));
        env.push(("ANTHROPIC_AUTH_TOKEN", token.to_owned()));
    }
    Plan {
        argv,
        env,
        bin: "claude",
        package: "@anthropic-ai/claude-code",
        version: session.version.clone(),
    }
}

pub fn rename(text: &str, from: &str, to: &str) -> String {
    Edit {
        within: None,
        field: "sessionId",
        kind: None,
        to: &|id| (id == from).then(|| to.to_owned()),
    }
    .over(text)
}

pub fn rewrite_cwd(text: &str, from: &str, to: &str) -> String {
    Edit {
        within: None,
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
    fn commands_name_what_only_the_laptop_has() {
        let named = |command: &str| local_paths(command, "/repo");
        assert_eq!(
            named("~/bin/x --in=/Users/me/a;/Users/me/b"),
            ["~", "/Users/me/a"]
        );
        assert_eq!(
            named("sh \"$HOME/x\" '${HOME}/y' $HOMEX ~user"),
            ["$HOME", "${HOME}"]
        );
        assert_eq!(named("/Users/me/x"), ["/Users/me/x"]);
        assert!(named(&"a".repeat(1 << 20)).is_empty(), "in one pass");
        assert!(named("/repo/a.sh /usr/bin/env /tmp a/b / /dev/null 2>/dev/null").is_empty());
    }

    #[test]
    fn the_local_settings_keep_their_secrets() {
        let of = |value: Value| value.as_object().cloned();
        let shared = of(json!({
            "model": "opus",
            "apiKeyHelper": "x",
            "env": { "A": "1", "AWS_KEY": "2" },
            "hooks": { "Stop": [{ "matcher": "m", "hooks": [{ "command": "~/x" }, { "command": "./y" }] }] },
        }));
        let local = of(
            json!({ "model": "haiku", "env": { "T": "s" }, "hooks": { "Stop": [] }, "permissions": {} }),
        );
        let mut dropped = Vec::new();
        let merged = merge_settings(shared.as_ref(), local.as_ref(), "/repo", &mut dropped);
        assert_eq!(
            Value::from(merged),
            json!({ "model": "haiku", "env": { "A": "1" }, "hooks": { "Stop": [{ "matcher": "m", "hooks": [{ "command": "./y" }] }] } })
        );
        assert_eq!(dropped.len(), 6, "{dropped:?}");
        assert_eq!(
            dropped[2],
            ".claude/settings.json: Stop hook (m) `~/x` (names ~, which is on this laptop only)"
        );
    }
}
