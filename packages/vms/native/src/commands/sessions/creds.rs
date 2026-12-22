use std::io::Read;

use serde_json::{Map, Value, json};

use super::agents::Agent;
use super::slots::{self, is_slot_name};
use super::{cloud, state};
use crate::core::client::{Api, Kind};
use crate::core::config::DEFAULT_URL;
use crate::core::output::{Error, FAILED, Result, note, print_json, println};
use crate::core::units::plain;

pub struct Sync {
    pub provider: Agent,
    /// the kyora-switch slots to upload; empty with `all`
    pub slots: Vec<String>,
    pub all: bool,
    /// take a slot even though it is the login this laptop uses
    pub allow_live: bool,
    /// upload over a login the broker owns even though it may have refreshed it since
    pub force: bool,
    /// a bare token or key from stdin instead of a slot: its kind and name
    pub stdin: Option<(&'static str, String)>,
    pub json: bool,
}

pub async fn stdin_text() -> Result<String> {
    let read = tokio::task::spawn_blocking(|| {
        let mut bytes = Vec::new();
        std::io::stdin().read_to_end(&mut bytes).map(|_| bytes)
    });
    let bytes = read.await.map_err(std::io::Error::other)??;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn key_of(credential: &Value) -> String {
    let text = |field: &str| credential[field].as_str().unwrap_or_default();
    format!("{}/{}", text("provider"), text("name"))
}

/// What the laptop keeps once a login went up: its fingerprint and version, the slot marked as the
/// broker's, and the running sessions told. Done as each goes up, so a sync that fails half way
/// leaves the record of exactly what did.
fn record(provider: Agent, name: &str, credential: &Value, from_slot: bool) -> Result<()> {
    let key = key_of(credential);
    let fingerprint = credential["fingerprint"].as_str().unwrap_or_default();
    state::remember_upload(&key, fingerprint, credential["version"].clone())?;
    if from_slot {
        slots::mark_cloud_owned(provider, name, fingerprint)?;
    }
    for mut session in state::list()? {
        if !session.is_driven_from_cloud() {
            continue;
        }
        let mut slots = session.0.get("slots").cloned().unwrap_or_default();
        if !slots.is_object() {
            slots = json!({});
        }
        slots[&key] = fingerprint.into();
        session.set("slots", slots);
        session.save()?;
    }
    Ok(())
}

struct Uploading<'a> {
    api: &'a Api,
    options: &'a Sync,
    done: Vec<Value>,
    refused: Vec<Value>,
    unchanged: Vec<String>,
    /// what kyora cloud holds, asked once
    held: Option<Vec<Value>>,
}

impl Uploading<'_> {
    /// whether kyora cloud's broker still has this slot's login
    async fn is_held(&mut self, key: &str) -> Result<bool> {
        if self.held.is_none() {
            self.held = Some(cloud::list_credentials(self.api).await?);
        }
        Ok(self
            .held
            .iter()
            .flatten()
            .any(|held| key_of(held) == key && held["cloudOwned"] == true))
    }

    async fn put(
        &mut self,
        name: &str,
        login: slots::Login,
        identity: Value,
        position: Option<usize>,
    ) -> Result<()> {
        let provider = self.options.provider;
        let from_slot = position.is_some();
        let key = format!("{}/{name}", provider.id());
        let previous = state::uploads().shift_remove(&key);
        let is_same = previous
            .as_ref()
            .is_some_and(|previous| previous["fingerprint"] == login.fingerprint.as_str());
        // nothing to send, nor to disturb: a refresh may be in flight
        if is_same && !self.options.force && self.is_held(&key).await? {
            if from_slot {
                slots::mark_cloud_owned(provider, name, &login.fingerprint)?;
            }
            self.unchanged.push(key);
            return Ok(());
        }
        let mut body = json!({
            "kind": login.kind,
            "credential": login.credential,
            "fingerprint": login.fingerprint,
            "identity": identity,
        });
        if let Some(position) = position {
            body["position"] = position.into();
        }
        let version = previous.map(|previous| previous["version"].clone());
        if let Some(version) = version.filter(|version| version.as_f64().unwrap_or(0.0) != 0.0) {
            body["expectVersion"] = version;
        }
        if self.options.force {
            body["force"] = true.into();
        }
        match cloud::put_credential(self.api, provider, name, body).await {
            Ok(credential) => {
                record(provider, name, &credential, from_slot)?;
                self.done.push(credential);
            }
            Err(error) if error.status() == Some(409) => self
                .refused
                .push(json!({ "slot": key, "why": error.to_string() })),
            Err(error) => return Err(error),
        }
        Ok(())
    }
}

/// kyora-switch slots up to kyora cloud's vault, for the broker. A slot whose login this laptop
/// uses now is refused: both sides would refresh the same rotating token, and one would be signed
/// out. A login the broker owns already is only replaced over the version this laptop put there.
pub async fn sync(api: &Api, options: &Sync) -> Result<i32> {
    if api.kind().await? != Kind::Platform {
        return Err(Error::failed(format!(
            "credential sync requires kyora cloud; set KYORA_VMS_URL to {DEFAULT_URL}"
        )));
    }
    let provider = options.provider;
    let mut uploading = Uploading {
        api,
        options,
        done: Vec::new(),
        refused: Vec::new(),
        unchanged: Vec::new(),
        held: None,
    };
    if let Some((kind, name)) = &options.stdin {
        let text = stdin_text().await?;
        // PowerShell starts what it pipes with a byte order mark
        let value =
            text.trim_matches(|letter: char| letter.is_whitespace() || letter == '\u{feff}');
        if value.is_empty() {
            return Err(Error::failed(
                "nothing on stdin: pipe the token in, e.g. `claude setup-token | kyora session creds sync --setup-token --name ci`",
            ));
        }
        if !is_slot_name(name) {
            return Err(Error::failed(format!(
                "--name {name}: letters, digits, . _ -"
            )));
        }
        let login = slots::Login {
            kind,
            credential: value.to_owned(),
            fingerprint: slots::fingerprint_of(value),
        };
        uploading.put(name, login, json!({}), None).await?;
    } else {
        let names = if options.all {
            slots::list(provider)
        } else {
            options.slots.clone()
        };
        let id = provider.id();
        if names.is_empty() {
            return Err(Error::failed(format!(
                "no kyora-switch slots for {id}; `kyora-switch {id} save <name>` makes one"
            )));
        }
        let live = (provider == Agent::Claude)
            .then(slots::live_claude_fingerprint)
            .flatten();
        for (position, name) in names.iter().enumerate() {
            let slot = slots::read(provider, name)?
                .ok_or_else(|| Error::failed(format!("no kyora-switch slot {id}/{name}")))?;
            let login = slots::login(&slot)?;
            if live.as_ref() == Some(&login.fingerprint) && !options.allow_live {
                return Err(Error::failed(format!(
                    "slot {id}/{name} is in use locally; syncing it may sign this laptop out. Log in once more for the cloud (`/login`, then `kyora-switch claude save cloud-…`), or use `claude setup-token`; --allow-live takes it anyway"
                )));
            }
            uploading
                .put(name, login, slot.identity, Some(position))
                .await?;
        }
    }
    let Uploading {
        done,
        refused,
        unchanged,
        ..
    } = uploading;
    let code = if refused.is_empty() { 0 } else { FAILED };
    if options.json {
        print_json(&json!({ "credentials": done, "refused": refused, "unchanged": unchanged }));
        return Ok(code);
    }
    for slot in unchanged {
        println(format_args!(
            "{slot}: kyora cloud has this very login already; nothing sent"
        ));
    }
    for credential in done {
        let account = match credential["identity"]["account"].as_str() {
            Some(account) if !account.is_empty() => format!(", {account}"),
            _ => String::new(),
        };
        println(format_args!(
            "uploaded {} ({}{account}) · version {} · in use by kyora cloud until `kyora session creds return`",
            key_of(&credential),
            credential["kind"].as_str().unwrap_or_default(),
            plain(&credential["version"])
        ));
    }
    for refusal in refused {
        println(format_args!(
            "not uploaded {}: {}",
            refusal["slot"].as_str().unwrap_or_default(),
            refusal["why"].as_str().unwrap_or_default()
        ));
    }
    Ok(code)
}

/// handed-back logins whose cloud copy is newer than the version this laptop took back
pub fn behind(credentials: &[Value]) -> Vec<String> {
    credentials
        .iter()
        .filter(|credential| credential["cloudOwned"] != true)
        .filter_map(|credential| {
            let key = key_of(credential);
            let took = state::returned_version(&key)?;
            (credential["version"].as_f64()? > took).then_some(key)
        })
        .collect()
}

pub fn note_behind(slots: &[String]) {
    for slot in slots {
        let name = slot.split('/').nth(1).unwrap_or_default();
        note(format_args!(
            "{slot}: a newer login is available in kyora cloud; run `kyora session creds return --slot {name}` again"
        ));
    }
}

pub async fn list(api: &Api, json: bool) -> Result<i32> {
    let credentials = cloud::list_credentials(api).await?;
    if json {
        print_json(&json!({ "credentials": credentials }));
        return Ok(0);
    }
    if credentials.is_empty() {
        println(
            "kyora cloud holds no credentials; `kyora session creds sync` uploads kyora-switch slots",
        );
        return Ok(0);
    }
    for credential in &credentials {
        let text = |field: &str| credential[field].as_str().filter(|text| !text.is_empty());
        let state = match (text("state"), text("cooldownUntil")) {
            (Some("cooling"), Some(until)) => format!("rate-limited until {until}"),
            (state, _) => state.unwrap_or_default().to_owned(),
        };
        let error = text("lastError")
            .map(|error| format!(": {error}"))
            .unwrap_or_default();
        let owner = if credential["cloudOwned"] == true {
            "cloud"
        } else {
            "returned"
        };
        println(format_args!(
            "{:<24}  {:<11}  {owner:<8}  {state}{error}",
            key_of(credential),
            text("kind").unwrap_or_default()
        ));
    }
    note_behind(&behind(&credentials));
    Ok(0)
}

/// The hand-back: the broker stops using the slot, and the login it kept refreshing goes back into
/// it, unless the slot moved on here too (then both copies may be spent; `force` writes it anyway).
pub async fn give_back(
    api: &Api,
    provider: Agent,
    names: &[String],
    force: bool,
    json: bool,
) -> Result<i32> {
    let mut results = Vec::new();
    let mut code = 0;
    for name in names {
        let key = format!("{}/{name}", provider.id());
        let local = slots::read(provider, name)?;
        let returned = cloud::return_credential(api, provider, name).await?;
        let credential = &returned["credential"];
        let value = returned["value"].as_str();
        state::remember_return(&key, credential["version"].clone())?;
        let file = match provider {
            Agent::Claude => "credentials.json",
            Agent::Codex => "auth.json",
        };
        let (written, why) = if let Some(local) = local {
            // the broker let go of it, whatever happens to the value: kyora-switch's again
            slots::clear_cloud_owned(provider, name)?;
            let here = slots::login(&local)?.fingerprint;
            let uploaded = state::fingerprints().shift_remove(&key);
            let has_moved = uploaded
                .as_ref()
                .and_then(Value::as_str)
                .is_some_and(|uploaded| !uploaded.is_empty() && uploaded != here);
            if credential["kind"] != "oauth"
                || value
                    .is_some_and(|value| local.files.get(file).is_some_and(|text| text == value))
            {
                state::forget_upload(&key)?;
                (false, "the slot already holds it")
            } else if has_moved && !force {
                code = FAILED;
                (
                    false,
                    "the local login changed while in use by kyora cloud; log in again, or use --force to keep the cloud login",
                )
            } else {
                let value = value
                    .ok_or_else(|| Error::failed("kyora cloud returned no login to write back"))?;
                slots::write_back(provider, name, file, value)?;
                state::forget_upload(&key)?;
                (true, "the slot holds the latest cloud login")
            }
        } else {
            (
                false,
                "no such slot here; the value is not written anywhere",
            )
        };
        results.push(json!({ "name": name, "written": written, "why": why }));
    }
    if json {
        print_json(&json!({ "returned": results }));
        return Ok(code);
    }
    for result in results {
        let how = if result["written"] == true {
            "returned"
        } else {
            "returned to you, not written"
        };
        let text = |field: &str| result[field].as_str().unwrap_or_default().to_owned();
        println(format_args!(
            "{}/{}: {how} ({})",
            provider.id(),
            text("name"),
            text("why")
        ));
    }
    Ok(code)
}

pub async fn remove(api: &Api, provider: Agent, names: &[String]) -> Result<i32> {
    for name in names {
        let key = format!("{}/{name}", provider.id());
        cloud::delete_credential(api, provider, name).await?;
        state::forget_upload(&key)?;
        if is_slot_name(name) {
            slots::clear_cloud_owned(provider, name)?;
        }
        println(format_args!("deleted {key} from kyora cloud"));
    }
    Ok(0)
}

/// Slots the broker owns whose login changed on this laptop since it went up: one of the two copies
/// is spent now, and whichever refreshes next with it is signed out.
pub fn rotated(session: &state::State) -> Vec<Value> {
    let mut uploaded: Map<String, Value> = session
        .0
        .get("slots")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    uploaded.extend(state::fingerprints());
    uploaded
        .into_iter()
        .filter_map(|(key, fingerprint)| {
            let (provider, name) = key.split_once('/')?;
            let slot = slots::read(Agent::from_id(provider)?, name).ok()??;
            let now = slots::login(&slot).ok()?.fingerprint;
            (fingerprint != now.as_str()).then(|| {
                json!({ "slot": key, "why": "its login changed on this laptop while in use by kyora cloud" })
            })
        })
        .collect()
}
