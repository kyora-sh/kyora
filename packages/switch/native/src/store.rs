use crate::date;
use crate::env;
use crate::error::{Error, Kind, Result};
use crate::fsx;
use crate::json::{self, Object, Value};
use crate::lock::{lock_dir, lock_file};
use crate::types::{Identity, ProviderId, Snapshot};
use jiff::SignedDuration;
use std::cell::RefCell;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const META: &str = "slot.json";
const MAX_BACKUPS: usize = 10;

/// a stored login. `cloudOwned` marks one kyora cloud's broker refreshes: `true`, or `{at, by, fingerprint}`.
/// `live` is the fingerprint of the login last written here while it was the live one, `renewedFrom` that of
/// the grant a renewal written here spent
#[derive(Clone, Debug)]
pub struct Slot {
    pub name: String,
    pub provider: ProviderId,
    pub identity: Identity,
    pub created_at: f64,
    pub updated_at: f64,
    pub cloud_owned: Option<Value>,
    pub live: Option<String>,
    pub renewed_from: Option<String>,
}

impl Slot {
    pub fn is_cloud_owned(&self) -> bool {
        self.cloud_owned.is_some()
    }

    /// the fields in the order slot.json and --json have them
    pub fn fields(&self) -> Object {
        json::object([
            ("name", Some(self.name.as_str().into())),
            ("provider", Some(self.provider.name().into())),
            ("identity", Some(self.identity.0.clone().into())),
            ("createdAt", Some(self.created_at.into())),
            ("updatedAt", Some(self.updated_at.into())),
            ("cloudOwned", self.cloud_owned.clone()),
            ("live", self.live.as_deref().map(Value::from)),
            ("renewedFrom", self.renewed_from.as_deref().map(Value::from)),
        ])
    }
}

/// any truthy value marks a slot
fn cloud_owned(value: Option<&Value>) -> Option<Value> {
    match value? {
        Value::Null | Value::Bool(false) => None,
        Value::Number(number) if number.as_f64() == Some(0.0) => None,
        Value::String(text) if text.is_empty() => None,
        Value::Object(marker) => {
            let kept = |key: &str, is: fn(&Value) -> bool| {
                marker.get(key).filter(|value| is(value)).cloned()
            };
            Some(Value::Object(json::object([
                ("at", kept("at", Value::is_number)),
                ("by", kept("by", Value::is_string)),
                ("fingerprint", kept("fingerprint", Value::is_string)),
            ])))
        }
        _ => Some(true.into()),
    }
}

pub fn root() -> PathBuf {
    match env::var("KYORA_SWITCH_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => env::join(env::home(), ".kyora/switch"),
    }
}

fn provider_dir(provider: ProviderId) -> PathBuf {
    env::join(root(), provider.name())
}

/// the private setting of settings.json; None when there is none
pub fn read_private() -> Result<Option<bool>> {
    let path = env::join(root(), "settings.json");
    if fsx::is_dir(&path) {
        return Err(Error::new(format!("{} is a directory", path.display())));
    }
    let settings = fsx::read_json(&path)?;
    Ok(settings.and_then(|settings| settings.get("private")?.as_bool()))
}

/// written whole, without reading: a broken settings file is replaced, not a reason to refuse
pub fn write_private(on: bool) -> Result<()> {
    fsx::make_dir(&root())?;
    let path = env::join(root(), "settings.json");
    // an empty directory in its place is replaced; one with files in it is never deleted from here
    if fsx::is_dir(&path) && fs::remove_dir(&path).is_err() {
        return Err(Error::new(format!(
            "{} is a directory with files in it: move it away, then run this again",
            path.display()
        )));
    }
    let settings = json::json!({ "private": on });
    fsx::write_atomic(
        &path,
        &format!("{}\n", json::pretty(&settings)),
        Some(fsx::PRIVATE_FILE),
    )
}

fn valid_name(name: &str) -> bool {
    name.starts_with(|first: char| first.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

/// slot names become path segments, so they are held to a strict alphabet
pub fn check_name(name: &str) -> Result<&str> {
    if valid_name(name) {
        return Ok(name);
    }
    // private mode never echoes it: a rejected name is often an email
    let shown = if env::private() {
        String::new()
    } else {
        format!(" \"{name}\"")
    };
    Err(Error::new(format!(
        "invalid slot name{shown}: use letters, digits, dot, dash or underscore"
    )))
}

pub fn slot_dir(provider: ProviderId, name: &str) -> Result<PathBuf> {
    Ok(env::join(provider_dir(provider), check_name(name)?))
}

pub fn list_slots(provider: ProviderId) -> Result<Vec<Slot>> {
    let names = fsx::names(&provider_dir(provider)).unwrap_or_default();
    let slots = names
        .iter()
        .filter(|name| valid_name(name))
        .map(|name| read_slot(provider, name));
    slots.filter_map(Result::transpose).collect()
}

pub fn read_slot(provider: ProviderId, name: &str) -> Result<Option<Slot>> {
    let Some(meta) = fsx::read_json(&slot_dir(provider, name)?.join(META))? else {
        return Ok(None);
    };
    let number = |key: &str| meta.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    let text = |key: &str| meta.get(key).and_then(Value::as_str).map(str::to_owned);
    let identity = meta.get("identity").and_then(Value::as_object).cloned();
    Ok(Some(Slot {
        name: name.into(),
        provider,
        identity: Identity(identity.unwrap_or_default()),
        created_at: number("createdAt"),
        updated_at: number("updatedAt"),
        cloud_owned: cloud_owned(meta.get("cloudOwned")),
        live: text("live"),
        renewed_from: text("renewedFrom"),
    }))
}

pub fn read_snapshot(provider: ProviderId, name: &str) -> Result<Option<Snapshot>> {
    let Some(slot) = read_slot(provider, name)? else {
        return Ok(None);
    };
    let dir = slot_dir(provider, name)?;
    let mut snapshot = Snapshot {
        captured_at: slot.updated_at,
        ..Snapshot::new(provider, slot.identity, [])
    };
    for file in fsx::names(&dir)? {
        if file == META {
            continue;
        }
        if let Some(text) = fsx::read_text(&dir.join(&file))? {
            snapshot.files.insert(file, text);
        }
    }
    Ok(Some(snapshot))
}

/// how a slot is written: `live` is the fingerprint of the login when it is the live one, `renewed_from`
/// the grant a renewal being written spent
#[derive(Default)]
pub struct Written {
    pub live: Option<String>,
    pub renewed_from: Option<String>,
}

#[cfg(unix)]
fn check_writable(dir: &Path) -> Result<()> {
    use nix::unistd::{AccessFlags, access};
    access(dir, AccessFlags::W_OK | AccessFlags::X_OK)
        .map_err(|error| Error::io(&error.into(), "access", dir))
}

#[cfg(not(unix))]
fn check_writable(_dir: &Path) -> Result<()> {
    Ok(())
}

pub fn write_snapshot(name: &str, snapshot: &Snapshot, written: Written) -> Result<()> {
    let provider = snapshot.provider;
    let dir = slot_dir(provider, name)?;
    let existing = read_slot(provider, name)?;
    // fields other tools keep in slot.json outlive a re-save
    let mut meta = fsx::read_json(&dir.join(META))
        .ok()
        .flatten()
        .unwrap_or_default();
    for own in [
        "name",
        "provider",
        "identity",
        "createdAt",
        "updatedAt",
        "live",
        "renewedFrom",
    ] {
        meta.shift_remove(own);
    }
    let created = existing.as_ref().map_or(0.0, |slot| slot.created_at);
    let slot = Slot {
        name: name.into(),
        provider,
        identity: snapshot.identity.clone(),
        created_at: if created == 0.0 {
            snapshot.captured_at
        } else {
            created
        },
        updated_at: snapshot.captured_at,
        cloud_owned: existing.as_ref().and_then(|slot| slot.cloud_owned.clone()),
        live: written.live,
        renewed_from: written.renewed_from,
    };
    meta.extend(slot.fields());

    // written whole beside the slot first, so a failed write leaves the slot as it was
    let staged = provider_dir(provider).join(format!(".{}", env::uuid()));
    let replaced = PathBuf::from(format!("{}.old", staged.display()));
    // a rename would move a read-only slot that a delete refuses to touch
    if existing.is_some() {
        check_writable(&dir)?;
    }
    let put = || -> Result<()> {
        fsx::make_dir(&staged)?;
        for (file, contents) in &snapshot.files {
            fsx::write_atomic(&staged.join(file), contents, Some(fsx::PRIVATE_FILE))?;
        }
        fsx::write_atomic(
            &staged.join(META),
            &format!("{}\n", json::pretty(&meta)),
            Some(fsx::PRIVATE_FILE),
        )?;
        let had = match fs::rename(&dir, &replaced) {
            Ok(()) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(Error::rename(&error, &dir, &replaced)),
        };
        if let Err(error) = fs::rename(&staged, &dir) {
            if had {
                fs::rename(&replaced, &dir)
                    .map_err(|error| Error::rename(&error, &replaced, &dir))?;
            }
            return Err(Error::rename(&error, &staged, &dir));
        }
        if had {
            fsx::remove_dir(&replaced)?;
        }
        Ok(())
    };
    let result = put();
    if result.is_err() {
        let _ = fsx::remove_dir(&staged);
    }
    result
}

pub fn remove_slot(provider: ProviderId, name: &str) -> Result<()> {
    fsx::remove_dir(&slot_dir(provider, name)?)
}

/// changes one field of a slot's slot.json, keeping every other one, those this tool doesn't know included
fn amend(provider: ProviderId, name: &str, field: &str, value: &str) -> Result<()> {
    let path = slot_dir(provider, name)?.join(META);
    let Some(mut meta) = fsx::read_json(&path)? else {
        return Ok(());
    };
    meta.insert(field.into(), value.into());
    fsx::write_atomic(
        &path,
        &format!("{}\n", json::pretty(&meta)),
        Some(fsx::PRIVATE_FILE),
    )
}

pub fn rename_slot(provider: ProviderId, from: &str, to: &str) -> Result<()> {
    fsx::make_dir(&provider_dir(provider))?;
    let (source, target) = (slot_dir(provider, from)?, slot_dir(provider, to)?);
    fs::rename(&source, &target).map_err(|error| Error::rename(&error, &source, &target))?;
    amend(provider, to, "name", to)
}

/// marks a slot as holding the live login: `load` just put it there
pub fn mark_live(provider: ProviderId, name: &str, live: &str) -> Result<()> {
    amend(provider, name, "live", live)
}

/// how long a load or a refresh waits for another kyora-switch's: past one slow token renewal
pub const LOCK_TIMEOUT: Duration = Duration::from_secs(60);

/// how long a read command waits to copy the live login into its slot: the next run copies it
pub const READ_TIMEOUT: Duration = Duration::from_secs(2);

thread_local! {
    /// the providers whose slot lock this thread holds: a nested take is a no-op
    static HELD: RefCell<Vec<ProviderId>> = const { RefCell::new(Vec::new()) };
}

struct Held;

impl Drop for Held {
    fn drop(&mut self) {
        HELD.with_borrow_mut(Vec::pop);
    }
}

/// runs `change` holding kyora-switch's own lock on a provider's slots, across processes: the directory
/// lock every client takes, then the file lock older clients know
pub fn with_lock<T>(
    provider: ProviderId,
    timeout: Duration,
    change: impl FnOnce() -> Result<T>,
) -> Result<T> {
    if HELD.with_borrow(|held| held.contains(&provider)) {
        return change();
    }
    let busy = |holder: &str| {
        Error::of(
            Kind::SwitchBusy,
            format!(
                "another kyora-switch{holder} is changing {} slots; try again once it is done",
                provider.name()
            ),
        )
    };
    let end = Instant::now() + timeout;
    let dir = provider_dir(provider);
    fsx::make_dir(&dir)?;
    let _slots = lock_dir(&dir.join(".switch.lock.d"), timeout, &busy)?;
    let left = end.saturating_duration_since(Instant::now());
    let _file = lock_file(&dir.join(".switch.lock"), left, &busy)?;
    HELD.with_borrow_mut(|held| held.push(provider));
    let _held = Held;
    change()
}

/// `load` and `clear` keep theirs in backups, the live-login sync in sync-backups with its own cap, so a
/// run of syncs never pushes out the only copy of a login `load` replaced
#[derive(Clone, Copy)]
pub enum Backup {
    Load,
    Sync,
}

/// parks a login somewhere recoverable before it is overwritten
pub fn write_backup(snapshot: &Snapshot, kind: Backup) -> Result<PathBuf> {
    let stamp = iso(env::now()).replace([':', '.'], "-");
    let kept = match kind {
        Backup::Load => "backups",
        Backup::Sync => "sync-backups",
    };
    let all = env::join(root(), kept).join(snapshot.provider.name());
    let dir = all.join(stamp);
    for (file, contents) in &snapshot.files {
        fsx::write_atomic(&dir.join(file), contents, Some(fsx::PRIVATE_FILE))?;
    }
    fsx::write_atomic(
        &dir.join(META),
        &format!("{}\n", json::pretty(&snapshot.identity.0)),
        Some(fsx::PRIVATE_FILE),
    )?;
    let names = fsx::names(&all).unwrap_or_default();
    for name in &names[..names.len().saturating_sub(MAX_BACKUPS)] {
        if fsx::remove_dir(&all.join(name)).is_err() {
            break;
        }
    }
    Ok(dir)
}

/// `Date.toISOString`
pub fn iso(ms: f64) -> String {
    let at = date::EPOCH.saturating_add(SignedDuration::from_millis(ms as i64));
    at.strftime("%Y-%m-%dT%H:%M:%S.%3fZ").to_string()
}
