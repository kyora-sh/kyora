use crate::env;
use crate::error::{Error, Result};
use crate::fsx;
use crate::identity::opencode_credential;
use crate::json::{self, Value};
use crate::providers::opencode::SUBSCRIPTION_KEYS;
use crate::store::{read_slot, read_snapshot, root};
use crate::types::{Identity, ProviderId, Snapshot};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

const MAX_LINE: u64 = 16 * 1024 * 1024;
const ROTATE: u64 = 15 * 1024 * 1024;

pub fn sha256(text: &str) -> String {
    format!("{:x}", Sha256::digest(text))
}

pub fn identity_key(identity: &Identity) -> String {
    sha256(&json::compact(&identity.key()))
}

/// which slot each provider was switched to, and when: `tokens` attributes local logs by it
pub fn history_path() -> PathBuf {
    env::join(root(), "switch-history.jsonl")
}

/// switches whose outcome the history may not show: from each, until the next history line, `tokens`
/// attributes nothing, rather than putting it down to the slot that was live before
pub fn gaps_path() -> PathBuf {
    env::join(root(), "switch-history.gaps.jsonl")
}

/// OpenCode's subscriptions in a slot, each by a fingerprint of its key: Go and Zen are attributed apart
pub fn subscription_prints(snapshot: &Snapshot) -> json::Object {
    let auth = snapshot.document("auth.json").unwrap_or_default();
    SUBSCRIPTION_KEYS
        .iter()
        .filter_map(|key| {
            let credential = opencode_credential(auth.get(*key))?;
            Some(((*key).into(), sha256(credential)[..16].into()))
        })
        .collect()
}

/// opens a history file to add to it: never waits on a FIFO and never follows a link
fn open(path: &Path) -> Result<File> {
    let mut options = fsx::private_options();
    options.read(true).append(true).create(true);
    #[cfg(unix)]
    {
        use nix::fcntl::OFlag;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlag::O_NONBLOCK | OFlag::O_NOFOLLOW).bits());
    }
    let file = options
        .open(path)
        .map_err(|error| Error::io(&error, "open", path))?;
    let info = file
        .metadata()
        .map_err(|error| Error::io(&error, "fstat", path))?;
    if !info.is_file() {
        #[cfg(unix)]
        if std::os::unix::fs::FileTypeExt::is_fifo(&info.file_type()) {
            return Err(Error::coded("ENXIO", "not a regular file"));
        }
        return Err(Error::coded("ENOTREG", "not a regular file"));
    }
    Ok(file)
}

fn ends_inside_a_line(file: &mut File, size: u64) -> std::io::Result<bool> {
    use std::io::{Read, Seek, SeekFrom};
    let mut last = *b"\n";
    if size > 0 {
        file.seek(SeekFrom::Start(size - 1))?;
        file.read_exact(&mut last)?;
    }
    Ok(last != *b"\n")
}

/// adds one line. A file that ends inside a line, as a crash leaves it, is set aside whole like one that
/// is full: a line added there would run into the unfinished one, and neither could be read
fn append_line(path: &Path, line: &str) -> Result<()> {
    let failed = |call: &'static str| move |error: std::io::Error| Error::io(&error, call, path);
    fsx::make_dir(&root())?;
    let bytes = line.len() as u64;
    if bytes > MAX_LINE {
        return Err(Error::coded("EFBIG", "too large"));
    }
    let mut file = open(path)?;
    let size = file.metadata().map_err(failed("fstat"))?.len();
    let unfinished = ends_inside_a_line(&mut file, size).map_err(failed("read"))?;
    if unfinished || (size > 0 && size + bytes >= ROTATE) {
        drop(file);
        let aside = PathBuf::from(format!("{}.{}.segment", path.display(), env::uuid()));
        match fs::rename(path, &aside) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(Error::rename(&error, path, &aside));
            }
            _ => file = open(path)?,
        }
    }
    let written = file.write(line.as_bytes()).map_err(failed("write"))?;
    if written != line.len() {
        return Err(Error::coded("EIO", "short write"));
    }
    Ok(())
}

/// where a provider's history is marked as not to be trusted
pub fn invalid_paths(provider: ProviderId) -> [PathBuf; 2] {
    let name = provider.name();
    [
        env::join(root(), &format!("switch-history.{name}.invalid")),
        env::join(root(), name).join(".switch-history.invalid"),
    ]
}

fn write_mark(path: &Path) -> Result<()> {
    fsx::make_dir(&root())?;
    let temp = PathBuf::from(format!("{}.{}.tmp", path.display(), env::uuid()));
    let written = fsx::private_options()
        .write(true)
        .create_new(true)
        .open(&temp)
        .and_then(|mut file| {
            file.write_all(b"invalid\n")?;
            file.sync_all()
        })
        .map_err(|error| Error::io(&error, "open", &temp))
        .and_then(|()| fs::rename(&temp, path).map_err(|error| Error::rename(&error, &temp, path)));
    let _ = fs::remove_file(&temp);
    written
}

fn invalidate(provider: ProviderId) {
    for path in invalid_paths(provider) {
        match write_mark(&path) {
            Ok(()) => return,
            Err(error) => debug("switch invalidation", &error),
        }
    }
}

/// a write that failed, for KYORA_SWITCH_DEBUG=1: the error's code alone, never a path or a message
fn debug(what: &str, error: &Error) {
    if env::debugging() {
        let code = error.code.as_deref().unwrap_or("error");
        env::note(format!("{what} not written ({code})"));
    }
}

fn gap(provider: ProviderId, at: f64) {
    let row = json::json!({ "provider": provider.name(), "at": at });
    if let Err(error) = append_line(&gaps_path(), &format!("{}\n", json::compact(&row))) {
        debug("switch gap", &error);
        invalidate(provider);
    }
}

/// before a load, save or clear changes the live login: from here until its history line attribution is
/// unknown, so a switch that never gets its line leaves a gap instead of the slot before it
pub fn begin_switch(provider: ProviderId) {
    gap(provider, env::now());
}

fn record(provider: ProviderId, slot: Option<&str>, at: f64) -> Result<()> {
    let saved = match slot {
        Some(name) => read_slot(provider, name)?,
        None => None,
    };
    let subscriptions = match &saved {
        Some(slot) if provider == ProviderId::Opencode => {
            let held = read_snapshot(provider, &slot.name)?;
            Some(held.map_or_else(json::Object::new, |held| subscription_prints(&held)))
        }
        _ => None,
    };
    let identity = saved.as_ref().map(|slot| identity_key(&slot.identity));
    let row = json::object([
        ("provider", Some(provider.name().into())),
        ("slot", Some(slot.into())),
        ("at", Some(at.into())),
        ("createdAt", saved.map(|slot| slot.created_at.into())),
        ("identityKey", Some(identity.into())),
        ("subscriptions", subscriptions.map(Value::Object)),
    ]);
    append_line(&history_path(), &format!("{}\n", json::compact(&row)))
}

/// appends one switch (a slot, or None for signed out). A switch that went through is never failed over
/// its log: a line that can't be written leaves a gap where it can
pub fn record_switch(provider: ProviderId, slot: Option<&str>) {
    let at = env::now();
    if let Err(error) = record(provider, slot, at) {
        debug("switch history", &error);
        gap(provider, at);
    }
}
