use std::collections::{HashMap, HashSet};
use std::fs;

use serde_json::{Map, Value, json};

use super::agents::{Plan, read_text};
use super::paths::{REMOTE_WORK, join};
use crate::commands::vms::stream::Command;
use crate::core::config::origin_of;
use crate::core::units::{js_number, json_number};

/// What runs in the VM, both bash. SETUP is a short exec once the repo is in: the repo at the
/// laptop's path, and the agent's CLI at the laptop's version. SUPERVISOR is the session itself:
/// it starts the agent, checkpoints its work, and keeps an export ready for the laptop, which
/// talks to it through files: `control/sync-<n>` asks for a fresh export, `control/stop` for a
/// clean stop, and `status/state` names the export to take. Exports are generations, each built
/// aside and never touched again, with a manifest to check what was fetched against.
const SETUP: &str = include_str!("setup.sh");
const SUPERVISOR: &str = include_str!("supervisor.sh");

pub const CONTROL_DIR: &str = "/tmp/kyora-session/control";
pub const STATUS_DIR: &str = "/tmp/kyora-session/status";

pub fn export_dir(generation: u64) -> String {
    format!("/tmp/kyora-session/export.{generation}")
}

fn bash(script: &str, name: &str, args: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut cmd: Vec<String> = ["bash", "-c", script, name].map(str::to_owned).into();
    cmd.extend(args);
    cmd
}

/// `health` is kyora cloud's, which the VM must reach for the broker
pub fn setup(want: &str, plan: &Plan, health: Option<String>) -> Command {
    let args = [
        want.to_owned(),
        plan.bin.to_owned(),
        plan.package.to_owned(),
        plan.version.clone().unwrap_or_default(),
        health.unwrap_or_default(),
    ];
    let mut env = Map::new();
    env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    Command {
        cmd: bash(SETUP, "kyora-session-setup", args),
        cwd: Some(REMOTE_WORK.into()),
        env: Some(env),
        timeout_seconds: Some(20 * 60),
        ..Command::default()
    }
}

pub struct Supervisor<'a> {
    /// the agent's working directory in the VM
    pub cwd: &'a str,
    pub branch: &'a str,
    pub base: &'a str,
    /// the transcript and its directory, relative to the VM's HOME
    pub file: &'a str,
    pub extra: Option<&'a str>,
    pub checkpoint_seconds: u64,
    /// where checkpoints are reported, and the session's token for it
    pub api: Option<(&'a str, &'a str)>,
    pub plan: &'a Plan,
    pub timeout_seconds: u64,
}

pub fn supervisor(options: &Supervisor<'_>) -> Command {
    let mut env = Map::new();
    let mut set = |name: &str, value: &str| {
        env.insert(name.into(), value.into());
    };
    for (name, value) in &options.plan.env {
        set(name, value);
    }
    set("KYORA_SESSION_CWD", options.cwd);
    set("KYORA_SESSION_BRANCH", options.branch);
    set("KYORA_SESSION_BASE", options.base);
    set("KYORA_SESSION_FILE", options.file);
    set(
        "KYORA_CHECKPOINT_S",
        &options.checkpoint_seconds.to_string(),
    );
    set("GIT_TERMINAL_PROMPT", "0");
    if let Some(extra) = options.extra {
        set("KYORA_SESSION_EXTRA", extra);
    }
    if let Some((api, token)) = options.api {
        set("KYORA_SESSION_API", api);
        set("KYORA_SESSION_TOKEN", token);
        // kyora in the VM creates sandboxes of the session's own
        set("KYORA_VMS_URL", &origin_of(api));
        set("KYORA_TOKEN", token);
    }
    Command {
        cmd: bash(
            SUPERVISOR,
            "kyora-session",
            options.plan.argv.iter().cloned(),
        ),
        cwd: Some(REMOTE_WORK.into()),
        env: Some(env),
        timeout_seconds: Some(options.timeout_seconds),
        ..Command::default()
    }
}

/// the supervisor's state file: `key=value` lines
pub struct RemoteState(HashMap<String, String>);

impl RemoteState {
    pub fn parse(text: &str) -> Self {
        Self(
            text.split('\n')
                .filter_map(|line| line.split_once('='))
                .filter(|(key, _)| !key.is_empty())
                .map(|(key, value)| (key.to_owned(), value.to_owned()))
                .collect(),
        )
    }

    pub fn text(&self, key: &str) -> Option<&str> {
        self.0
            .get(key)
            .map(String::as_str)
            .filter(|value| !value.is_empty())
    }

    pub fn number(&self, key: &str) -> Option<f64> {
        Some(js_number(self.text(key)?)).filter(|value| value.is_finite())
    }

    /// the current export generation, None before the first
    pub fn export(&self) -> Option<u64> {
        let generation = self.number("export")?;
        (generation >= 0.0 && generation.fract() == 0.0).then_some(generation as u64)
    }

    fn word(&self, key: &str) -> &str {
        self.0.get(key).map_or("unknown", String::as_str)
    }

    pub fn agent(&self) -> &str {
        self.word("agent")
    }

    pub fn supervisor(&self) -> &str {
        self.word("supervisor")
    }

    pub fn json(&self) -> Value {
        let number = |key| self.number(key).map(json_number);
        json!({
            "seq": number("seq").unwrap_or_else(|| 0.into()),
            "agent": self.agent(),
            "agentExit": number("agent_exit"),
            "supervisor": self.supervisor(),
            "started": self.text("started"),
            "updated": self.text("updated"),
            "base": self.text("base"),
            "tip": self.text("tip"),
            "head": self.text("head"),
            "checkpoint": self.text("checkpoint"),
            "checkpointAt": self.text("checkpoint_at"),
            "transcriptBytes": number("transcript_bytes").unwrap_or_else(|| 0.into()),
            "note": self.text("note"),
            "report": self.text("report"),
            "export": number("export"),
            "final": self.text("final"),
        })
    }
}

/// Whether a fetched export is that generation, whole: its state names it, every file its manifest
/// lists is there at its size, and a checkpoint past the snapshot comes with its bundle.
pub fn is_whole(dir: &str, generation: u64) -> bool {
    let read = |name: &str| read_text(&join(dir, name)).ok();
    let (Some(state), Some(manifest)) = (read("state"), read("manifest")) else {
        return false;
    };
    let state = RemoteState::parse(&state);
    let mut listed = HashSet::new();
    for line in manifest.split('\n').filter(|line| !line.is_empty()) {
        let Some((size, rel)) = line.split_once(' ') else {
            return false;
        };
        let is_there = size.parse().ok().is_some_and(|size: u64| {
            !rel.starts_with('/')
                && !rel.split('/').any(|part| part == "..")
                && fs::metadata(join(dir, rel)).is_ok_and(|stats| stats.len() == size)
        });
        if !is_there {
            return false;
        }
        listed.insert(rel);
    }
    let has_commits = state
        .text("checkpoint")
        .is_some_and(|checkpoint| Some(checkpoint) != state.text("base"));
    state.export() == Some(generation)
        && listed.contains("state")
        && (!has_commits || listed.contains("history.bundle"))
}

#[cfg(test)]
mod tests {
    use super::super::agents::walk;
    use super::super::temp::TempDir;
    use super::*;

    /// a template literal of the TypeScript CLI's, as it reads once evaluated
    fn literal(source: &str, start: &str) -> String {
        let source = source.replace("\r\n", "\n");
        let text = &source[source.find(start).unwrap() + start.len()..];
        let mut out = String::new();
        let mut letters = text.chars();
        loop {
            match letters.next().unwrap() {
                '`' => break,
                '\\' => out.push(letters.next().unwrap()),
                letter => out.push(letter),
            }
        }
        let constants = [
            ("REMOTE_WORK", REMOTE_WORK),
            ("SESSION_DIR", "/tmp/kyora-session"),
            ("CHECKPOINT_REF", "refs/kyora/checkpoint"),
            ("CHECKPOINT_EVERY_S", "600"),
            ("CHECKPOINT_MIN_S", "60"),
            ("CHECKPOINT_MAX_BYTES", "90000000"),
            ("EXPORT_KEEP_S", "300"),
            ("EXPORT_KEEP_MAX", "6"),
            ("DEFAULT_PERMISSION_MODE", super::super::up::PERMISSION_MODE),
        ];
        constants.iter().fold(out, |text, (name, value)| {
            text.replace(&format!("${{{name}}}"), value)
        })
    }

    #[test]
    fn scripts_and_help_are_the_typescript_clis() {
        let remote = include_str!("../../../../cli/src/sessions/remote.ts");
        assert_eq!(literal(remote, "const SETUP = `"), SETUP);
        assert_eq!(literal(remote, "const SUPERVISOR = `"), SUPERVISOR);
        let help = include_str!("../../../../cli/src/sessions/cli.ts");
        assert_eq!(
            literal(help, "export const SESSION_HELP = `"),
            super::super::HELP
        );
    }

    /// a Windows checkout can turn line endings into CRLF, which bash in a VM can't run
    #[test]
    fn embedded_files_keep_their_line_endings() {
        let src = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
        let mut embedded = walk(src).unwrap();
        embedded.retain(|rel| rel.ends_with(".sh") || rel.ends_with(".txt"));
        assert!(embedded.len() >= 6, "{embedded:?}");
        for rel in embedded {
            let text = read_text(&join(src, &rel)).unwrap();
            assert!(!text.contains('\r'), "{rel}");
        }
    }

    #[test]
    fn generations_are_whole_numbers() {
        let export = |text: &str| RemoteState::parse(&format!("export={text}")).export();
        assert_eq!(export("2.0"), Some(2));
        assert_eq!(export(""), None);
        assert_eq!(export("-1"), None);
    }

    #[test]
    fn only_a_whole_export_counts() {
        let tmp = TempDir::new("kyora-test-").unwrap();
        let dir = &tmp.join("");
        let put = |name: &str, text: &str| fs::write(tmp.join(name), text).unwrap();
        let state = "export=3\nbase=a\ncheckpoint=b\n";
        put("state", state);
        put("history.bundle", "xyz");
        let listed = format!("{} state\n3 history.bundle\n", state.len());
        put("manifest", &listed);
        assert!(is_whole(dir, 3));
        assert!(!is_whole(dir, 4));
        put("manifest", &format!("{} state\n", state.len()));
        assert!(!is_whole(dir, 3), "commits without their bundle");
        put("manifest", &listed.replace("3 h", "4 h"));
        assert!(!is_whole(dir, 3), "a file cut short");
        put("manifest", &format!("{listed}3 ../x\n"));
        assert!(!is_whole(dir, 3), "a path out of it");
    }
}
