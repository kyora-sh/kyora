use crate::env;
use crate::identity::record;
use crate::json::{self, Object, Value};
use crate::providers::agy::agy_dir;
use crate::providers::claude::claude_dir;
use crate::providers::grok;
use crate::providers::muse::config_dir;
use crate::types::{ProviderId, Snapshot, scrub};
use std::io::ErrorKind;
use std::path::{MAIN_SEPARATOR, Path, is_separator};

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
    let home = env::home().display().to_string();
    let rest = path
        .strip_prefix(&home)
        .and_then(|rest| rest.strip_prefix(is_separator));
    match rest {
        Some(rest) => format!("~/{}", rest.replace(MAIN_SEPARATOR, "/")),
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

fn state(on: bool) -> &'static str {
    if on { "on" } else { "off" }
}

/// the training choice is kept in the login itself
fn grok(snapshot: Option<&Snapshot>) -> DataCollection {
    let session = snapshot.and_then(grok::session);
    let flag = |key: &str| session.as_ref()?.entry.get(key)?.as_bool();
    let (training, choice) = if flag("is_zdr") == Some(true) {
        ("opted-out", "ZDR (account, auth.json)")
    } else {
        match flag("coding_data_retention_opt_out") {
            Some(true) => ("opted-out", "training opted out (account, auth.json)"),
            Some(false) => ("opted-in", "training opted in (account, auth.json)"),
            None if snapshot.is_some() => ("unknown", "training: not recorded in this login"),
            None => ("unknown", "training: no login"),
        }
    };
    let config = grok::read_config();
    let setting = record(config.as_ref(), "features")
        .and_then(|features| features.get("telemetry")?.as_bool());
    let own = env::filled("GROK_TELEMETRY_ENABLED");
    let (telemetry, source) = if let Some(setting) = setting {
        (state(setting), "[features] telemetry")
    } else if config.is_none() {
        ("unknown", "config.toml unreadable")
    } else if own.is_some() {
        (state(on(own.as_deref())), "GROK_TELEMETRY_ENABLED")
    } else if on(env::var("DISABLE_TELEMETRY").as_deref()) {
        ("off", "DISABLE_TELEMETRY")
    } else {
        ("on", "default; [features] telemetry unset")
    };
    DataCollection {
        training,
        telemetry,
        line: format!("{choice} · telemetry {telemetry} ({source})"),
    }
}

fn agy() -> DataCollection {
    let path = env::join(agy_dir(), "settings.json");
    let at = shown(&path);
    let settings = settings(&path);
    let (telemetry, source) = match settings
        .as_ref()
        .map(|settings| settings.get("enableTelemetry"))
    {
        None => ("unknown", format!("{at} unreadable")),
        Some(None) => ("on", format!("default; enableTelemetry unset in {at}")),
        Some(Some(Value::Bool(setting))) => (state(*setting), format!("enableTelemetry in {at}")),
        Some(Some(_)) => (
            "unknown",
            format!("unexpected value; enableTelemetry in {at}"),
        ),
    };
    DataCollection {
        training: "unknown",
        telemetry,
        line: format!(
            "telemetry {telemetry} ({source}) · interactions per the Antigravity terms, toggle: /config in agy"
        ),
    }
}

fn muse() -> DataCollection {
    let path = env::join(config_dir(), "settings.json");
    let at = shown(&path);
    let settings = settings(&path);
    let enabled = settings
        .as_ref()
        .map(|settings| settings.get("contributor_mode_enabled")?.as_bool());
    let (training, line) = match enabled {
        None => (
            "unknown",
            format!("contributor mode unknown ({at} unreadable)"),
        ),
        Some(None) => (
            "unknown",
            format!("contributor mode unset, Muse's default ({at})"),
        ),
        Some(Some(true)) => ("opted-in", format!("contributor mode on ({at})")),
        Some(Some(false)) => ("opted-out", format!("contributor mode off ({at})")),
    };
    DataCollection {
        training,
        telemetry: "unknown",
        line,
    }
}

/// `snapshot` is the login it is read for
pub fn data_collection(provider: ProviderId, snapshot: Option<&Snapshot>) -> DataCollection {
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
        ProviderId::Opencode => vendors("no local setting: the model provider's terms apply"),
        ProviderId::Muse => muse(),
        ProviderId::Grok => grok(snapshot),
        ProviderId::Agy => agy(),
    }
}
