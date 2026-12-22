use std::fs;

use serde_json::{Map, Value, json};

use super::agents::{Agent, env, home, names, read_text, sha256, write_atomic};
use super::paths::{PathMap, join};
use super::slots::pretty;
use crate::core::output::{Error, Result};

/// What the laptop remembers about a session, one file each in `$XDG_STATE_HOME/kyora/sessions`,
/// named by the session and its repo. Kept as the JSON it is, so a field another version of kyora
/// wrote survives.
#[derive(Clone, Debug, PartialEq)]
pub struct State(pub Map<String, Value>);

impl State {
    pub fn text(&self, field: &str) -> &str {
        self.opt(field).unwrap_or_default()
    }

    /// a text that is there and not empty
    pub fn opt(&self, field: &str) -> Option<&str> {
        self.0.get(field)?.as_str().filter(|text| !text.is_empty())
    }

    /// a text inside an object, such as the transcript's `file` in `local`
    pub fn inner(&self, field: &str, name: &str) -> Option<&str> {
        let text = self.0.get(field)?.get(name)?.as_str();
        text.filter(|text| !text.is_empty())
    }

    pub fn set(&mut self, field: &str, value: impl Into<Value>) {
        self.0.insert(field.into(), value.into());
    }

    pub fn name(&self) -> &str {
        self.text("name")
    }

    pub fn repo(&self) -> &str {
        self.text("repo")
    }

    pub fn sandbox(&self) -> &str {
        self.text("sandbox")
    }

    pub fn agent(&self) -> Agent {
        Agent::from_id(self.text("agent")).unwrap_or(Agent::Claude)
    }

    pub fn is_driven_from_cloud(&self) -> bool {
        self.opt("driver") == Some("cloud")
    }

    pub fn map(&self) -> PathMap {
        let side = |side| self.inner("map", side).unwrap_or_default().to_owned();
        PathMap {
            local: side("local"),
            remote: side("remote"),
        }
    }

    pub fn save(&self) -> Result<()> {
        write_atomic(&file_of(self.repo(), self.name()), pretty(&self.0))
    }

    pub fn remove(&self) -> Result<()> {
        remove(&file_of(self.repo(), self.name()))
    }
}

fn root() -> String {
    let base = env("XDG_STATE_HOME").unwrap_or_else(|| join(&home(), ".local/state"));
    join(&base, "kyora")
}

fn dir() -> String {
    join(&root(), "sessions")
}

fn file_of(repo: &str, name: &str) -> String {
    let key = &sha256(format!("kyora-repo:{repo}"))[..12];
    join(&dir(), &format!("{name}@{key}.json"))
}

fn remove(path: &str) -> Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

fn read(path: &str) -> Option<Map<String, Value>> {
    serde_json::from_str(&read_text(path).ok()?).ok()
}

/// the names of the state files, those named by the session alone moved to where they belong now
fn files() -> Result<Vec<String>> {
    let is_state = |name: &String| name.ends_with(".json");
    let old = |name: &String| is_state(name) && !name.contains('@');
    for name in names(&dir()).into_iter().filter(old) {
        let path = join(&dir(), &name);
        let Some(state) = read(&path).map(State) else {
            continue;
        };
        if state.opt("repo").is_none() || state.opt("name").is_none() {
            continue;
        }
        if read(&file_of(state.repo(), state.name())).is_none() {
            state.save()?;
        }
        remove(&path)?;
    }
    Ok(names(&dir()).into_iter().filter(is_state).collect())
}

pub fn load(name: &str, repo: &str) -> Result<Option<State>> {
    files()?;
    Ok(read(&file_of(repo, name)).map(State))
}

pub fn list() -> Result<Vec<State>> {
    Ok(files()?
        .iter()
        .filter_map(|name| read(&join(&dir(), name)).map(State))
        .collect())
}

/// The session a command means: the one named (in this repo, else the only one of that name),
/// else the one of this repo still driven from the cloud, else this repo's newest.
pub fn resolve(name: Option<&str>, repo: Option<&str>) -> Result<State> {
    let all = list()?;
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        let wanted = name.strip_prefix("kyora/").unwrap_or(name);
        let mut named: Vec<State> = all;
        named.retain(|state| state.name() == wanted);
        let here: Vec<&State> = named
            .iter()
            .filter(|state| Some(state.repo()) == repo)
            .collect();
        if let [state] = here[..] {
            return Ok(state.clone());
        }
        return match &named[..] {
            [state] => Ok(state.clone()),
            [] => Err(Error::failed(format!(
                "no session {name} here (`kyora session list` shows them)"
            ))),
            _ => Err(Error::failed(format!(
                "session {wanted} exists in {} repos ({}); run this from the one you mean, or pass --repo",
                named.len(),
                listed(&named, State::repo)
            ))),
        };
    }
    let mut mine = all;
    mine.retain(|state| repo.is_none_or(|repo| state.repo() == repo));
    let driving: Vec<State> = mine
        .iter()
        .filter(|state| state.is_driven_from_cloud())
        .cloned()
        .collect();
    match &driving[..] {
        [state] => return Ok(state.clone()),
        [] => {}
        _ => {
            return Err(Error::failed(format!(
                "{} sessions of this repo run in the cloud ({}); name one",
                driving.len(),
                listed(&driving, State::name)
            )));
        }
    }
    mine.sort_by(|a, b| b.text("createdAt").cmp(a.text("createdAt")));
    mine.into_iter().next().ok_or_else(|| {
        Error::failed(match repo {
            Some(repo) => format!("no session for {repo}; `kyora session up` starts one"),
            None => "no sessions; `kyora session up` starts one".into(),
        })
    })
}

fn listed(states: &[State], what: fn(&State) -> &str) -> String {
    states.iter().map(what).collect::<Vec<_>>().join(", ")
}

/// the session whose conversation is driven from the cloud right now
pub fn driven_from_cloud(conversation: &str) -> Result<Option<State>> {
    Ok(list()?.into_iter().find(|state| {
        state.is_driven_from_cloud()
            && (state.opt("agentSession") == Some(conversation)
                || state.inner("local", "id") == Some(conversation))
    }))
}

fn uploads_file() -> String {
    join(&root(), "credentials.json")
}

/// What `creds sync` handed kyora cloud, by slot ("claude/work"): the login's fingerprint, and the
/// version kyora cloud gave it. Older files hold the fingerprint alone.
pub fn uploads() -> Map<String, Value> {
    read(&uploads_file())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(slot, upload)| {
            let (fingerprint, version) = match &upload {
                Value::String(fingerprint) => (fingerprint.as_str(), Value::Null),
                _ => (
                    upload["fingerprint"].as_str()?,
                    Some(&upload["version"])
                        .filter(|version| version.is_number())
                        .cloned()
                        .unwrap_or_default(),
                ),
            };
            Some((
                slot,
                json!({ "fingerprint": fingerprint, "version": version }),
            ))
        })
        .collect()
}

/// by slot: the fingerprint each login went up with
pub fn fingerprints() -> Map<String, Value> {
    uploads()
        .into_iter()
        .map(|(slot, upload)| (slot, upload["fingerprint"].clone()))
        .collect()
}

pub fn remember_upload(slot: &str, fingerprint: &str, version: Value) -> Result<()> {
    let mut all = uploads();
    all.insert(
        slot.into(),
        json!({ "fingerprint": fingerprint, "version": version }),
    );
    write_atomic(&uploads_file(), pretty(&all))
}

pub fn forget_upload(slot: &str) -> Result<()> {
    let mut all = uploads();
    all.shift_remove(slot);
    write_atomic(&uploads_file(), pretty(&all))
}

/// what `creds return` took back, by slot: the version, so a newer one in kyora cloud stands out later
fn returns_file() -> String {
    join(&root(), "returned.json")
}

pub fn remember_return(slot: &str, version: Value) -> Result<()> {
    let mut all = read(&returns_file()).unwrap_or_default();
    all.insert(slot.into(), version);
    write_atomic(&returns_file(), pretty(&all))
}

pub fn returned_version(slot: &str) -> Option<f64> {
    read(&returns_file())?.get(slot)?.as_f64()
}
