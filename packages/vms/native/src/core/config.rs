use super::credentials::{self, Store};
use super::output::{Error, Result};
use reqwest::Url;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

/// kyora cloud: where a fresh install with nothing configured goes, and what `login` signs in to
pub const DEFAULT_URL: &str = "https://api.kyora.sh";
pub const LEGACY_CLOUD_URL: &str = "https://cloud.kyora.sh";
/// where a server's own key (`kvms_…`) with no KYORA_VMS_URL has always gone
const VMD_DEFAULT_URL: &str = "https://vms.kyora.sh";
pub const PLATFORM_TOKEN_PREFIX: &str = "kyora_";
pub const VMD_KEY_PREFIX: &str = "kvms_";

/// what Bun loads from the working directory: a value one of these planted is refused, whichever runtime starts us
const DOTENV_FILES: [&str; 8] = [
    ".env",
    ".env.local",
    ".env.development",
    ".env.development.local",
    ".env.production",
    ".env.production.local",
    ".env.test",
    ".env.test.local",
];

#[derive(Clone, Debug)]
pub struct Config {
    pub url: String,
    pub url_source: String,
    pub key: Option<String>,
    /// where the key came from, so `health` can say so without ever printing it
    pub key_source: Option<String>,
    pub credentials: Store,
    /// the org the stored login acts as
    pub org: Option<String>,
}

impl Config {
    pub fn key_is_stored(&self) -> bool {
        self.key_source.as_deref() == Some(&self.credentials.to_string())
    }
}

pub fn is_cloud(origin: &str) -> bool {
    origin == DEFAULT_URL || origin == LEGACY_CLOUD_URL
}

pub fn dashboard_origin(origin: &str) -> &str {
    if is_cloud(origin) {
        LEGACY_CLOUD_URL
    } else {
        origin
    }
}

/// what credentials.json is keyed by: scheme, host and port, never a path
pub fn origin_of(url: &str) -> String {
    Url::parse(url)
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_default()
}

/// an environment variable, trimmed; None when it is unset or blank
pub fn env(name: &str) -> Option<String> {
    let value = std::env::var_os(name)?.to_string_lossy().trim().to_owned();
    (!value.is_empty()).then_some(value)
}

pub fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

fn config_base() -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|dir| !dir.is_empty())
        .map_or_else(|| home().join(".config"), PathBuf::from)
}

/// KEY=VALUE lines; `#` comments, an optional `export ` and matching quotes are allowed
fn parse_env_file(text: &str) -> HashMap<String, String> {
    let mut values = HashMap::new();
    for raw in text.lines() {
        let line = raw.trim();
        let line = line
            .strip_prefix("export")
            .filter(|rest| rest.starts_with(char::is_whitespace))
            .map_or(line, str::trim_start);
        let Some((name, value)) = line
            .split_once('=')
            .filter(|(name, _)| !name.is_empty() && !line.starts_with('#'))
        else {
            continue;
        };
        let value = value.trim();
        let unquoted = ['"', '\'']
            .iter()
            .find_map(|quote| value.strip_prefix(*quote)?.strip_suffix(*quote));
        values.insert(name.trim().to_owned(), unquoted.unwrap_or(value).to_owned());
    }
    values
}

fn read_env_file(path: &Path) -> Option<HashMap<String, String>> {
    path.is_file()
        .then(|| {
            fs::read(path)
                .ok()
                .map(|text| parse_env_file(&String::from_utf8_lossy(&text)))
        })
        .flatten()
}

/// `what` names the value in errors: "KYORA_VMS_URL from ~/.config/kyora-vms/env", "--url"
pub fn check_url(value: &str, what: &str) -> Result<String> {
    let url = Url::parse(value).map_err(|_| Error::failed(format!("{what} is not a URL")))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() == "https" || (url.scheme() == "http" && loopback) {
        return Ok(url.as_str().trim_end_matches('/').to_owned());
    }
    Err(Error::failed(format!(
        "{what} must be https:// (plain http only to localhost)"
    )))
}

struct Setting {
    value: String,
    source: String,
}

/// The shell's environment wins over the config file, which wins over a stored login. A value a checkout's own .env planted is
/// refused: the directory about to be uploaded must never pick the server our key goes to, or whose account our code lands in.
pub fn load() -> Result<Config> {
    let file = config_base().join("kyora-vms").join("env");
    let stored = read_env_file(&file).unwrap_or_default();
    let cwd = std::env::current_dir().unwrap_or_default();

    let from_env = |name: &str| -> Result<Option<Setting>> {
        let Some(value) = env(name) else {
            return Ok(None);
        };
        let planted = DOTENV_FILES.iter().map(|file| cwd.join(file)).find(|path| {
            read_env_file(path).is_some_and(|values| values.get(name) == Some(&value))
        });
        if let Some(path) = planted {
            return Err(Error::failed(format!(
                "refusing {name} from {}: a checkout must not choose where your key goes; set it in your shell or {}",
                path.display(),
                file.display()
            )));
        }
        Ok(Some(Setting {
            value,
            source: format!("${name}"),
        }))
    };
    let from_file = |name: &str| {
        let value = stored.get(name)?.trim();
        (!value.is_empty()).then(|| Setting {
            value: value.to_owned(),
            source: file.display().to_string(),
        })
    };

    let mut key = match from_env("KYORA_VMS_KEY")? {
        Some(key) => Some(key),
        None => from_env("KYORA_TOKEN")?
            .or_else(|| from_file("KYORA_VMS_KEY"))
            .or_else(|| from_file("KYORA_TOKEN")),
    };
    let fallback = if key
        .as_ref()
        .is_some_and(|key| !key.value.starts_with(PLATFORM_TOKEN_PREFIX))
    {
        VMD_DEFAULT_URL
    } else {
        DEFAULT_URL
    };
    let picked = from_env("KYORA_VMS_URL")?
        .or_else(|| from_file("KYORA_VMS_URL"))
        .unwrap_or_else(|| Setting {
            value: fallback.into(),
            source: "default".into(),
        });
    let url = check_url(
        &picked.value,
        &format!("KYORA_VMS_URL from {}", picked.source),
    )?;

    let credentials = Store::new(config_base().join("kyora").join("credentials.json"));
    let mut org = None;
    if key.is_none()
        && let Some(login) = credentials.login(&url)?.stored
        && let Some(active) = credentials::active(&login)
    {
        org = active.org.map(str::to_owned);
        key = Some(Setting {
            value: active.token.to_owned(),
            source: credentials.to_string(),
        });
    }
    let (key, key_source) = key.map(|key| (key.value, key.source)).unzip();
    Ok(Config {
        url,
        url_source: picked.source,
        key,
        key_source,
        credentials,
        org,
    })
}
