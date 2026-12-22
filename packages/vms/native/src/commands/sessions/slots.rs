use std::collections::BTreeMap;
use std::process::{Command, Stdio};

use serde_json::{Map, Value, json};
use unicode_normalization::UnicodeNormalization;

use super::agents::{Agent, env, home, listing, names, read_text, sha256, write_atomic};
use super::jsonl::lenient;
use super::paths::join;
use crate::core::output::{Error, Result};
use crate::core::units::now_ms;

/// kyora-switch's slots: `$KYORA_SWITCH_DIR/<provider>/<slot>/` holds `slot.json` and the login's
/// files. `creds sync` marks a slot `cloudOwned`, so kyora-switch leaves it alone while kyora
/// cloud's broker refreshes that login; `creds return` puts the login back and clears the mark.
fn switch_root() -> String {
    env("KYORA_SWITCH_DIR").unwrap_or_else(|| join(&home(), ".kyora/switch"))
}

/// kyora-switch's own rule for slot names; they are path segments
pub fn is_slot_name(name: &str) -> bool {
    name.starts_with(|first: char| first.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn dir(provider: Agent, name: &str) -> Result<String> {
    if !is_slot_name(name) {
        return Err(Error::failed(format!("invalid slot name \"{name}\"")));
    }
    Ok(join(&switch_root(), &format!("{}/{name}", provider.id())))
}

pub struct Slot {
    pub name: String,
    pub provider: Agent,
    pub identity: Value,
    pub files: BTreeMap<String, String>,
    /// the mark of a slot kyora cloud's broker owns: when, by what, and the login's fingerprint then
    pub cloud_owned: Option<Value>,
}

pub fn list(provider: Agent) -> Vec<String> {
    let mut slots = names(&join(&switch_root(), provider.id()));
    slots.retain(|name| is_slot_name(name));
    slots
}

pub fn read(provider: Agent, name: &str) -> Result<Option<Slot>> {
    let dir = dir(provider, name)?;
    let Some(meta) = read_text(&join(&dir, "slot.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return Ok(None);
    };
    if !meta.is_object() {
        let id = provider.id();
        return Err(Error::failed(format!(
            "slot {id}/{name}: slot.json is no object"
        )));
    }
    let mut files = BTreeMap::new();
    for file in listing(&dir)? {
        if file != "slot.json" && !file.ends_with(".tmp") {
            let contents = read_text(&join(&dir, &file))?;
            files.insert(file, contents);
        }
    }
    Ok(Some(Slot {
        name: name.to_owned(),
        provider,
        identity: match &meta["identity"] {
            Value::Null => json!({}),
            identity => identity.clone(),
        },
        files,
        cloud_owned: match &meta["cloudOwned"] {
            Value::Null | Value::Bool(false) => None,
            owned if owned.is_object() => Some(owned.clone()),
            _ => Some(json!({ "at": 0, "by": "unknown", "fingerprint": "" })),
        },
    }))
}

/// slot.json with `change` applied and every other field kept
fn rewrite_meta(dir: &str, change: impl FnOnce(&mut Map<String, Value>)) -> Result<()> {
    let path = join(dir, "slot.json");
    let mut meta: Map<String, Value> = serde_json::from_str(&read_text(&path)?)
        .map_err(|error| Error::failed(error.to_string()))?;
    change(&mut meta);
    write_atomic(&path, pretty(&meta))
}

pub fn pretty(value: &impl serde::Serialize) -> String {
    format!(
        "{}\n",
        serde_json::to_string_pretty(value).unwrap_or_default()
    )
}

pub fn mark_cloud_owned(provider: Agent, name: &str, fingerprint: &str) -> Result<()> {
    rewrite_meta(&dir(provider, name)?, |meta| {
        let mark =
            json!({ "at": now_ms(), "by": "kyora session creds sync", "fingerprint": fingerprint });
        meta.insert("cloudOwned".into(), mark);
    })
}

/// the broker let go of it: kyora-switch's again. A slot that is gone needs no clearing.
pub fn clear_cloud_owned(provider: Agent, name: &str) -> Result<()> {
    let dir = dir(provider, name)?;
    let found = std::fs::metadata(join(&dir, "slot.json"));
    if found.is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound) {
        return Ok(());
    }
    rewrite_meta(&dir, |meta| {
        meta.shift_remove("cloudOwned");
    })
}

/// `creds return`: the login the broker kept fresh goes back into its slot, as a kyora-switch save would leave it
pub fn write_back(provider: Agent, name: &str, file: &str, contents: &str) -> Result<()> {
    let dir = dir(provider, name)?;
    read_text(&join(&dir, "slot.json"))?;
    write_atomic(&join(&dir, file), contents)?;
    rewrite_meta(&dir, |meta| {
        meta.shift_remove("cloudOwned");
        meta.insert("updatedAt".into(), now_ms().into());
    })
}

/// a login as the broker takes it
pub struct Login {
    pub kind: &'static str,
    pub credential: String,
    /// tells two logins apart without revealing either: a hash of the refresh token, or of the key
    pub fingerprint: String,
}

pub fn fingerprint_of(secret: &str) -> String {
    sha256(format!("kyora-slot:{secret}"))[..24].to_owned()
}

fn parsed(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|error| Error::failed(error.to_string()))
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

pub fn login(slot: &Slot) -> Result<Login> {
    let name = &slot.name;
    let file = |file: &str| slot.files.get(file).filter(|text| !text.is_empty());
    if slot.provider == Agent::Claude {
        let blob = file("credentials.json")
            .ok_or_else(|| Error::failed(format!("slot claude/{name} has no credentials.json")))?;
        let login = parsed(blob)?;
        let oauth = &login["claudeAiOauth"];
        let secret = oauth["refreshToken"]
            .as_str()
            .or_else(|| filled(&oauth["accessToken"]))
            .filter(|_| {
                filled(&oauth["refreshToken"]).is_some() || filled(&oauth["accessToken"]).is_some()
            })
            .ok_or_else(|| {
                Error::failed(format!("slot claude/{name} holds no Claude Code login"))
            })?;
        return Ok(Login {
            kind: "oauth",
            credential: blob.clone(),
            fingerprint: fingerprint_of(secret),
        });
    }
    let auth = file("auth.json")
        .ok_or_else(|| Error::failed(format!("slot codex/{name} has no auth.json")))?;
    let login = parsed(auth)?;
    if let Some(key) = filled(&login["OPENAI_API_KEY"]) {
        return Ok(Login {
            kind: "api-key",
            credential: key.to_owned(),
            fingerprint: fingerprint_of(key),
        });
    }
    let refresh = filled(&login["tokens"]["refresh_token"])
        .ok_or_else(|| Error::failed(format!("slot codex/{name} holds no Codex login")))?;
    Ok(Login {
        kind: "oauth",
        credential: auth.clone(),
        fingerprint: fingerprint_of(refresh),
    })
}

fn nfc(text: &str) -> String {
    text.nfc().collect()
}

/// where Claude Code keeps its login on macOS: a service named after its config directory when that is not the default
fn keychain_service(secure: Option<&str>, config: Option<&str>) -> String {
    let dir = match secure {
        Some(dir) => dir,
        None => config.unwrap_or_default(),
    };
    if dir.is_empty() {
        "Claude Code-credentials".into()
    } else {
        format!("Claude Code-credentials-{}", &sha256(nfc(dir))[..8])
    }
}

fn keychain_account() -> String {
    let user = env("USER").or_else(|| {
        let output = Command::new("id").arg("-un").output().ok()?;
        Some(String::from_utf8(output.stdout).ok()?.trim().to_owned())
    });
    user.filter(|user| {
        !user.is_empty()
            && user
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    })
    .unwrap_or_else(|| "claude-code-user".into())
}

fn keychain(service: &str, account: &str) -> Option<String> {
    let output = Command::new("security")
        .args(["find-generic-password", "-a", account, "-w", "-s", service])
        .stdin(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())?;
    let value = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    // an item with a line break in it is printed as hex
    let hex = value.len().is_multiple_of(2)
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    if value.is_empty() || !hex {
        return Some(value).filter(|value| !value.is_empty());
    }
    let bytes: Option<Vec<u8>> = (0..value.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&value[at..at + 2], 16).ok())
        .collect();
    Some(String::from_utf8_lossy(&bytes?).into_owned())
}

/// The fingerprint of the Claude Code login this laptop uses now, so `creds sync` never hands the
/// broker the very grant this laptop refreshes: the two would rotate its refresh token out from
/// under each other. Its credentials file, else the macOS keychain item (read only).
pub fn live_claude_fingerprint() -> Option<String> {
    let secure = std::env::var("CLAUDE_SECURESTORAGE_CONFIG_DIR").ok();
    let config = std::env::var("CLAUDE_CONFIG_DIR").ok();
    let default = || join(&home(), ".claude");
    let dir = match &secure {
        Some(dir) if dir.is_empty() => default(),
        Some(dir) => dir.clone(),
        None => config.clone().unwrap_or_else(default),
    };
    let blob = read_text(&join(&nfc(&dir), ".credentials.json"))
        .ok()
        .or_else(|| {
            let asks = cfg!(target_os = "macos")
                && env("KYORA_SWITCH_NO_KEYCHAIN").as_deref() != Some("1")
                && env("NODE_ENV").as_deref() != Some("test");
            asks.then(|| {
                keychain(
                    &keychain_service(secure.as_deref(), config.as_deref()),
                    &keychain_account(),
                )
            })?
        })?;
    let login = lenient(&blob)?;
    login["claudeAiOauth"]["refreshToken"]
        .as_str()
        .map(fingerprint_of)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keychain_services_are_claude_codes() {
        let default = "Claude Code-credentials";
        assert_eq!(keychain_service(None, None), default);
        assert_eq!(keychain_service(Some(""), Some("/x")), default);
        let hashed = format!("{default}-{}", &sha256("/caf\u{e9}")[..8]);
        assert_eq!(keychain_service(None, Some("/cafe\u{301}")), hashed);
        assert_eq!(keychain_service(Some("/caf\u{e9}"), Some("/x")), hashed);
    }

    #[test]
    fn slot_names_are_path_segments() {
        assert!(is_slot_name("work-2.x_y"));
        for name in ["", ".", "..", "-a", "a/b", "a b"] {
            assert!(!is_slot_name(name), "{name}");
        }
    }
}
