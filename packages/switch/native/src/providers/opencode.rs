use super::Provider;
use crate::env;
use crate::error::{Error, Result};
use crate::fsx::{PRIVATE_FILE, not_json, read_text, write_atomic};
use crate::identity::{opencode_credential, opencode_identity};
use crate::json::{self, Object, Value, text};
use crate::quota::{Quota, opencode_usage};
use crate::types::{ProviderId, Snapshot};
use std::path::PathBuf;

const AUTH: &str = "auth.json";

/// the auth.json entries a subscription login owns; every other key is another provider's login
pub const SUBSCRIPTION_KEYS: [&str; 2] = ["opencode-go", "opencode"];

pub struct Opencode;

/// under the data directory it uses on macOS too
fn auth_path() -> PathBuf {
    let data = env::filled("XDG_DATA_HOME").map(PathBuf::from);
    let data = data.unwrap_or_else(|| env::join(env::home(), ".local/share"));
    env::join(data, "opencode/auth.json")
}

fn parse_auth(text: &str, source: &str) -> Result<Object> {
    match json::parse(text) {
        Some(Value::Object(auth)) => Ok(auth),
        Some(_) => Err(Error::new(format!("{source} is not a JSON object"))),
        None => Err(not_json(source.as_ref())),
    }
}

fn read_auth() -> Result<Option<Object>> {
    let path = auth_path();
    let auth = read_text(&path)?;
    auth.map(|text| parse_auth(&text, &path.display().to_string()))
        .transpose()
}

/// two-space JSON at 0600, the way opencode writes the file itself
fn write_auth(auth: &Object) -> Result<()> {
    write_atomic(&auth_path(), &json::pretty(auth), Some(PRIVATE_FILE))
}

/// the subscription entries alone, in a fixed order so an unchanged login always serializes the same
fn subscriptions(auth: &Object) -> Object {
    json::object(SUBSCRIPTION_KEYS.map(|key| (key, auth.get(key).cloned())))
}

/// lays a slot's subscription entries over the live auth.json and leaves every other provider alone. An entry
/// the slot lacks is dropped only when it holds the outgoing login's own key: kept, it would leave the old
/// account half signed in. A Zen key other than the outgoing Go key is a login of its own, so it stays
fn merge(live: Object, slot: &Object) -> Object {
    let credential = |key: &str| opencode_credential(live.get(key));
    let outgoing = credential("opencode-go").or(credential("opencode"));
    let mut merged = live.clone();
    for key in SUBSCRIPTION_KEYS {
        if let Some(entry) = slot.get(key) {
            merged.insert(key.into(), entry.clone());
        } else if outgoing.is_some() && credential(key) == outgoing {
            merged.shift_remove(key);
        }
    }
    merged
}

impl Provider for Opencode {
    fn id(&self) -> ProviderId {
        ProviderId::Opencode
    }

    fn label(&self) -> &'static str {
        "OpenCode"
    }

    fn process_name(&self) -> &'static str {
        "opencode"
    }

    fn login_hint(&self) -> &'static str {
        "run `opencode auth login` and pick OpenCode Go"
    }

    fn quota_hint(&self) -> Option<&'static str> {
        Some(
            "no quota reported; only a key with an OpenCode Go subscription has windows, Zen is pay-as-you-go",
        )
    }

    fn locations(&self) -> Vec<String> {
        let mut locations = vec![auth_path().display().to_string()];
        if env::filled("OPENCODE_AUTH_CONTENT").is_some() {
            locations.push(
                "OPENCODE_AUTH_CONTENT is set, so opencode reads that instead of the file".into(),
            );
        }
        locations
    }

    fn capture(&self) -> Result<Option<Snapshot>> {
        let slice = subscriptions(&read_auth()?.unwrap_or_default());
        if slice.is_empty() {
            return Ok(None);
        }
        let files = [(AUTH, format!("{}\n", json::pretty(&slice)))];
        Ok(Some(Snapshot::new(
            self.id(),
            opencode_identity(&slice),
            files,
        )))
    }

    fn forget(&self, _outgoing: &Snapshot) -> Result<()> {
        let Some(mut auth) = read_auth()? else {
            return Ok(());
        };
        let known = auth.len();
        for key in SUBSCRIPTION_KEYS {
            auth.shift_remove(key);
        }
        if auth.len() == known {
            return Ok(());
        }
        write_auth(&auth)
    }

    fn restore(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>> {
        let stored = snapshot.file(AUTH).unwrap_or("{}");
        let slot = subscriptions(&parse_auth(stored, &format!("the slot's {AUTH}"))?);
        if slot.is_empty() {
            return Err(Error::new("slot has no OpenCode credentials"));
        }
        write_auth(&merge(read_auth()?.unwrap_or_default(), &slot))?;
        Ok(None)
    }

    fn quota(&self, snapshot: &Snapshot, _slot: Option<&str>) -> Result<Quota> {
        let auth = snapshot.document(AUTH).unwrap_or_default();
        let key = auth
            .get("opencode-go")
            .and_then(|entry| text(entry.get("key")));
        Ok(key.and_then(opencode_usage).into())
    }

    fn grant(&self, _snapshot: &Snapshot) -> Option<String> {
        None
    }
}
