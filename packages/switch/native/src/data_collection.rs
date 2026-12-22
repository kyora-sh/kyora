use crate::env;
use crate::identity::record;
use crate::json::{self, Object, Value};
use crate::providers::claude::claude_dir;
use crate::types::{ProviderId, Snapshot, scrub};
use std::io::ErrorKind;
use std::path::Path;

/// what a CLI's data collection is set to, read only from local files and the environment: whether the
/// account's interactions may train models (`opted-out`, `opted-in`), and whether the CLI sends telemetry
/// (`on`, `off`). `unknown` is a setting kept on the vendor's side, which is never asked for
pub struct DataCollection {
    pub training: &'static str,
    pub telemetry: &'static str,
    /// the line `status` prints, every value with where it came from
    pub line: String,
}

impl DataCollection {
    pub fn json(&self) -> Value {
        json::json!({ "training": self.training, "telemetry": self.telemetry, "detail": scrub(&self.line) })
    }
}

/// a settings file's document: an empty one when there is none, None when it is there and can't be read
fn settings(path: &Path) -> Option<Object> {
    match std::fs::read_to_string(path) {
        Ok(text) => match json::parse(&text)? {
            Value::Object(settings) => Some(settings),
            _ => None,
        },
        Err(error) if error.kind() == ErrorKind::NotFound => Some(Object::new()),
        Err(_) => None,
    }
}

/// a path as `status` prints it, the home directory as `~`
fn shown(path: &Path) -> String {
    let path = path.display().to_string();
    match path.strip_prefix(&format!("{}/", env::home().display())) {
        Some(rest) => format!("~/{rest}"),
        None => path,
    }
}

/// a switch as these CLIs read one: set and not "0" or "false"
fn on(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false")
    })
}

fn claude() -> DataCollection {
    let path = env::join(claude_dir(), "settings.json");
    let settings = settings(&path);
    let own = record(settings.as_ref(), "env");
    let set = |name: &str| {
        let kept = own.and_then(|own| own.get(name)?.as_str());
        on(env::var(name).as_deref()) || on(kept)
    };
    let switches = [
        "DISABLE_TELEMETRY",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    ];
    let (telemetry, line) = match switches.into_iter().find(|name| set(name)) {
        Some(name) => ("off", format!("telemetry off ({name})")),
        None if settings.is_none() => (
            "unknown",
            format!("telemetry unknown ({} unreadable)", shown(&path)),
        ),
        None => (
            "on",
            "telemetry on (default; DISABLE_TELEMETRY unset)".into(),
        ),
    };
    DataCollection {
        training: "unknown",
        telemetry,
        line: format!("{line} · training: account setting, not readable locally"),
    }
}

/// `snapshot` is the login it is read for
pub fn data_collection(provider: ProviderId, _snapshot: Option<&Snapshot>) -> DataCollection {
    let vendors = |line: &str| DataCollection {
        training: "unknown",
        telemetry: "unknown",
        line: line.into(),
    };
    match provider {
        ProviderId::Claude => claude(),
        ProviderId::Codex => {
            vendors("training: account setting (chatgpt.com data controls), not readable locally")
        }
        _ => vendors("no local setting: the model provider's terms apply"),
    }
}
