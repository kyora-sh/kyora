use crate::commands::groups::Group;
use crate::core::output::{Error, Result};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

pub const LOCK_FILE: &str = "kyora.image.lock";

/// the fleet's own images, which a bare `--image` name keeps meaning
const FLEET: [&str; 12] = [
    "default",
    "build",
    "kyora",
    "base",
    "node",
    "python",
    "rust",
    "full",
    "demo",
    "desktop",
    "desktop-office",
    "gha-runner",
];

pub fn is_fleet_image(name: &str) -> bool {
    FLEET.contains(&name)
}

/// names an account image can't take: the fleet's, and what a machine calls account images
pub fn is_reserved(name: &str) -> bool {
    is_fleet_image(name) || name.starts_with("ai-")
}

pub fn is_account_image_name(text: &str) -> bool {
    text.len() <= 64
        && text.starts_with(|first: char| first.is_ascii_lowercase())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub fn is_image_id(text: &str) -> bool {
    text.strip_prefix("img_").is_some_and(|id| {
        (8..=64).contains(&id.len())
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

enum Pin<'a> {
    Version(u64),
    Sha256(&'a str),
}

/// `name@N` or `name@sha256:<hex>`: one version of an account image
fn pinned(text: &str) -> Option<(&str, Pin<'_>)> {
    let (name, version) = text
        .split_once('@')
        .filter(|(name, _)| is_account_image_name(name))?;
    if let Some(hash) = version.strip_prefix("sha256:") {
        let is_hex = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
        return (hash.len() == 64 && hash.bytes().all(is_hex)).then_some((name, Pin::Sha256(hash)));
    }
    let numbered = (1..=9).contains(&version.len())
        && !version.starts_with('0')
        && version.bytes().all(|byte| byte.is_ascii_digit());
    numbered
        .then(|| version.parse().ok())
        .flatten()
        .map(|version| (name, Pin::Version(version)))
}

pub fn is_image_ref(text: &str) -> bool {
    pinned(text).is_some()
}

/// one version of an account image, as kyora cloud lists it
#[derive(Clone, Debug, serde::Serialize)]
#[serde(transparent)]
pub struct Image(pub Value);

impl Image {
    pub fn text(&self, name: &str) -> Option<&str> {
        self.0[name].as_str()
    }

    pub fn name(&self) -> &str {
        self.text("name").unwrap_or_default()
    }

    pub fn id(&self) -> &str {
        self.text("id").unwrap_or_default()
    }

    pub fn version(&self) -> u64 {
        self.0["version"].as_u64().unwrap_or_default()
    }

    /// name@version
    pub fn pin(&self) -> String {
        format!("{}@{}", self.name(), self.version())
    }

    pub fn sha256(&self) -> &str {
        self.text("sha256").unwrap_or_default()
    }

    pub fn region(&self) -> Option<&str> {
        self.text("region")
    }

    pub fn bytes(&self) -> u64 {
        self.0["bytes"].as_u64().unwrap_or_default()
    }

    pub fn is_ready(&self) -> bool {
        self.text("status") == Some("ready")
    }
}

/// the newest of the versions that match, the first listed of equals
pub fn newest(images: &[Image], matches: impl Fn(&Image) -> bool) -> Option<&Image> {
    images
        .iter()
        .filter(|image| matches(image))
        .rev()
        .max_by_key(|image| image.version())
}

/// the version that an id, `name`, `name@N` or `name@sha256:…` names among an account's images; only an id finds one that isn't ready
pub fn find_version<'a>(images: &'a [Image], wanted: &str) -> Option<&'a Image> {
    if is_image_id(wanted) {
        return images.iter().find(|image| image.id() == wanted);
    }
    let (name, pin) = match pinned(wanted) {
        Some((name, pin)) => (name, Some(pin)),
        None => (wanted, None),
    };
    newest(images, |image| {
        image.name() == name
            && image.is_ready()
            && match pin {
                None => true,
                Some(Pin::Version(version)) => image.version() == version,
                Some(Pin::Sha256(hash)) => image.sha256() == hash,
            }
    })
}

/// the pins of the lock in `dir`, by name; None without a lock, and what is wrong with one that isn't a lock
pub fn read_lock(dir: &Path) -> Result<Option<Map<String, Value>>, String> {
    let path = dir.join(LOCK_FILE);
    if !path.exists() {
        return Ok(None);
    }
    let vms = Group::Vms.command();
    let lock: Value = std::fs::read(&path)
        .ok()
        .and_then(|text| serde_json::from_slice(&text).ok())
        .ok_or_else(|| {
            format!(
                "{} is not JSON: fix it, or run {vms} image lock again",
                path.display()
            )
        })?;
    let is_pin = |entry: &Value| entry["ref"].as_str().is_some_and(is_image_ref);
    match lock.get("images") {
        Some(Value::Object(images)) if images.values().all(is_pin) => Ok(Some(images.clone())),
        _ => Err(format!(
            "{} is not an image lock ({{\"lockVersion\": 1, \"images\": {{name: {{ref, …}}}}}}): run {vms} image lock again",
            path.display()
        )),
    }
}

/// pins `image` under its name in `dir`'s lock and keeps every other pin; the lock's path
pub fn write_lock(dir: &Path, image: &Image) -> Result<PathBuf> {
    let mut images = read_lock(dir).map_err(Error::failed)?.unwrap_or_default();
    let now = jiff::Timestamp::now();
    images.insert(
        image.name().to_owned(),
        json!({
            "ref": image.pin(),
            "version": image.version(),
            "digest": format!("sha256:{}", image.sha256()),
            "id": image.id(),
            "region": image.region(),
            "lockedAt": format!("{now:.3}"),
        }),
    );
    images.sort_keys();
    let path = dir.join(LOCK_FILE);
    let lock = json!({ "lockVersion": 1, "images": images });
    let text = serde_json::to_string_pretty(&lock).map_err(std::io::Error::from)?;
    std::fs::write(&path, format!("{text}\n")).map_err(super::file_error("open", &path))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(id: &str, name: &str, version: u64, sha256: &str) -> Image {
        Image(json!({
            "id": id, "name": name, "version": version, "sha256": sha256, "status": "ready", "region": "eu",
        }))
    }

    #[test]
    fn image_refs_name_one_version() {
        let hash = "a".repeat(64);
        for text in ["app@1", "app@123456789", &format!("app@sha256:{hash}")] {
            assert!(is_image_ref(text), "{text}");
        }
        for text in [
            "app",
            "app@0",
            "app@01",
            "App@1",
            "app@1234567890",
            "app@sha256:abc",
            "app@latest",
            "9lives@1",
            "@1",
        ] {
            assert!(!is_image_ref(text), "{text}");
        }
    }

    #[test]
    fn a_ref_finds_the_newest_version_it_names() {
        let (same, other) = ("7".repeat(64), "2".repeat(64));
        let mut images = vec![
            image("img_000000000001", "platform", 1, &same),
            image("img_000000000002", "platform", 2, &other),
            image("img_000000000003", "platform", 3, &same),
            image("img_000000000004", "platform", 4, &other),
            image("img_000000000005", "other", 1, &other),
        ];
        images[3].0["status"] = "uploading".into();
        let found = |wanted: &str| find_version(&images, wanted).map(|image| image.id());
        assert_eq!(found("platform"), Some("img_000000000003"));
        assert_eq!(found("platform@1"), Some("img_000000000001"));
        assert_eq!(found("platform@4"), None);
        let by_hash = format!("platform@sha256:{same}");
        assert_eq!(found(&by_hash), Some("img_000000000003"));
        assert_eq!(found("img_000000000004"), Some("img_000000000004"));
        assert_eq!(found("nobody"), None);
    }

    #[test]
    fn a_lock_keeps_the_other_pins() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_lock(dir.path()), Ok(None));
        let hash = "3".repeat(64);
        write_lock(dir.path(), &image("img_000000000009", "runner", 1, &hash)).unwrap();
        let path =
            write_lock(dir.path(), &image("img_000000000003", "platform", 3, &hash)).unwrap();
        let images = read_lock(dir.path()).unwrap().unwrap();
        assert_eq!(images.keys().collect::<Vec<_>>(), ["platform", "runner"]);
        assert_eq!(images["platform"]["ref"], "platform@3");
        let at = images["runner"]["lockedAt"].as_str().unwrap();
        assert!(at.len() == 24 && at.ends_with('Z'), "{at}");
        std::fs::write(&path, "{nope").unwrap();
        assert!(read_lock(dir.path()).unwrap_err().contains("not JSON"));
        std::fs::write(&path, r#"{"images":{"platform":{"ref":"latest"}}}"#).unwrap();
        assert!(
            read_lock(dir.path())
                .unwrap_err()
                .contains("not an image lock")
        );
    }
}
