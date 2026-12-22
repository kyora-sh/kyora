use super::config::{DEFAULT_URL, LEGACY_CLOUD_URL, is_cloud, origin_of};
use super::output::{Result, note};
use serde_json::{Map, Value};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// one login as the file has it, keyed by origin; fields this version does not know survive a rewrite
pub type Login = Map<String, Value>;

/// ~/.config/kyora/credentials.json, where `kyora login` keeps its tokens
#[derive(Clone, Debug)]
pub struct Store(PathBuf);

pub struct Found {
    /// the key a login for this server is saved under
    pub origin: String,
    pub stored: Option<Login>,
}

pub struct Active<'a> {
    pub token: &'a str,
    pub org: Option<&'a str>,
}

pub fn text<'a>(entry: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    entry.get(name)?.as_str().filter(|text| !text.is_empty())
}

pub fn orgs(login: &Login) -> Map<String, Value> {
    login
        .get("orgs")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn is_org(entry: &Value) -> bool {
    entry.as_object().is_some_and(|entry| {
        text(entry, "token").is_some() && entry.get("login").is_some_and(Value::is_string)
    })
}

/// the token a login means: the org in use when its token is stored, else the personal one
pub fn active(login: &Login) -> Option<Active<'_>> {
    let org = text(login, "use").and_then(|name| login.get("orgs")?.get(name)?.as_object());
    if let Some(org) = org {
        return Some(Active {
            token: text(org, "token")?,
            org: text(org, "login"),
        });
    }
    text(login, "token").map(|token| Active { token, org: None })
}

/// a personal token, or at least one org token: an org's member with no access of their own has only those
fn readable(entry: &Value) -> Option<Login> {
    let mut login = entry.as_object()?.clone();
    login.get("token")?.as_str()?;
    let mut kept = orgs(&login);
    kept.retain(|_, org| is_org(org));
    if text(&login, "token").is_none() && kept.is_empty() {
        return None;
    }
    if !login.get("login").is_some_and(Value::is_string) {
        login.insert("login".into(), "?".into());
    }
    if !text(&login, "use").is_some_and(|name| kept.contains_key(name)) {
        login.shift_remove("use");
    }
    login.insert("orgs".into(), kept.into());
    Some(login)
}

/// both hosts of kyora cloud are one server
pub fn login_origins(url: &str) -> Vec<String> {
    let origin = origin_of(url);
    let other = match origin.as_str() {
        DEFAULT_URL => LEGACY_CLOUD_URL,
        LEGACY_CLOUD_URL => DEFAULT_URL,
        _ => return vec![origin],
    };
    vec![origin, other.into()]
}

impl Store {
    pub fn new(path: PathBuf) -> Self {
        Self(path)
    }

    fn read(&self) -> Result<Map<String, Value>> {
        if !self.0.is_file() {
            return Ok(Map::new());
        }
        match serde_json::from_slice(&fs::read(&self.0)?) {
            Ok(Value::Object(logins)) => Ok(logins),
            Ok(_) => Ok(Map::new()),
            Err(_) => {
                note(format_args!(
                    "ignoring {self}: it is not valid JSON (`kyora vms login` writes a fresh one)"
                ));
                Ok(Map::new())
            }
        }
    }

    pub fn login(&self, url: &str) -> Result<Found> {
        let logins = self.read()?;
        for origin in login_origins(url) {
            if let Some(stored) = logins.get(&origin).and_then(readable) {
                return Ok(Found {
                    origin,
                    stored: Some(stored),
                });
            }
        }
        // a new kyora cloud login goes where every version of the CLI looks for it
        let origin = origin_of(url);
        Ok(Found {
            origin: if is_cloud(&origin) {
                LEGACY_CLOUD_URL.into()
            } else {
                origin
            },
            stored: None,
        })
    }

    pub fn save(&self, origin: &str, login: Login) -> Result<()> {
        let mut logins = self.read()?;
        logins.insert(origin.into(), login.into());
        self.write(&logins)
    }

    /// false when there was nothing stored for that server
    pub fn remove(&self, url: &str) -> Result<bool> {
        let mut logins = self.read()?;
        let before = logins.len();
        for origin in login_origins(url) {
            logins.shift_remove(&origin);
        }
        if logins.len() == before {
            return Ok(false);
        }
        self.write(&logins)?;
        Ok(true)
    }

    /// renamed into place from a file created 0600 in a 0700 directory, so nobody else can ever read a token
    fn write(&self, logins: &Map<String, Value>) -> Result<()> {
        let dir = self.0.parent().unwrap_or(Path::new("."));
        fs::create_dir_all(dir)?;
        #[cfg(unix)]
        fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        if logins.is_empty() {
            return Ok(fs::remove_file(&self.0)?);
        }
        let temp = dir.join(format!(
            ".credentials.{}.{}.tmp",
            std::process::id(),
            super::units::now_ms()
        ));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&temp)?;
        let text = serde_json::to_string_pretty(logins).unwrap_or_default();
        let written = file
            .write_all(format!("{text}\n").as_bytes())
            .and_then(|()| fs::rename(&temp, &self.0));
        if written.is_err() {
            let _ = fs::remove_file(&temp);
        }
        Ok(written?)
    }
}

impl fmt::Display for Store {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.display().fmt(f)
    }
}

/// `login` without the tokens known to be another person's
pub fn tokens_of(login: Login, person: Option<&str>) -> Login {
    let known = |name: Option<&str>| {
        name.filter(|name| *name != "?" && !name.is_empty())
            .map(str::to_lowercase)
    };
    let person_known = known(person);
    let other = |name: Option<&str>| {
        known(name).is_some_and(|name| person_known.as_ref().is_some_and(|person| *person != name))
    };
    let mut kept = login;
    let mut mine = orgs(&kept);
    mine.retain(|_, org| !other(org.get("actor").and_then(Value::as_str)));
    if other(text(&kept, "login")) {
        kept.insert("token".into(), "".into());
        kept.insert("expiresAt".into(), Value::Null);
        kept.insert("login".into(), person.into());
    }
    kept.insert("orgs".into(), mine.into());
    kept
}
