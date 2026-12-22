use super::Provider;
use crate::date;
use crate::env;
use crate::error::{Error, Result};
use crate::fsx::{PRIVATE_FILE, not_json, read_json, read_text, remove_file, write_atomic};
use crate::identity::{muse_api_key, muse_identity, muse_meta, record};
use crate::json::{self, Object, Value, text};
use crate::keychain;
use crate::quota::{MuseAuth, Quota, Refused, muse_quota_path, muse_teams, muse_usage};
use crate::store::{root, slot_dir};
use crate::types::{ProviderId, Snapshot};
use crate::web_session::{self, Site};
use std::collections::BTreeMap;
use std::path::PathBuf;

const AUTH: &str = "auth.json";
const KEYCHAIN_FILE: &str = "keychain.json";
const SERVICE: &str = "ai.meta.dev.credentials";
const ACCOUNT: &str = "meta";

const META_API_KEY_NOTE: &str = "META_API_KEY is set: Muse uses it instead of the account login, so slot switches do not change what Muse runs as (unset META_API_KEY to use slots)";
const DISAGREE_NOTE: &str = "auth.json and the macOS keychain hold different Muse logins; kyora-switch follows the keychain, as Muse does on macOS";
const UNREADABLE_NOTE: &str = "the macOS keychain holds a Muse login kyora-switch cannot read; it follows the keychain, as Muse does on macOS, and not the login in auth.json";

/// the portal that takes the browser session `web-login` keeps per slot
pub static PORTAL: Site = Site {
    origin: "https://dev.meta.ai",
    origin_env: "KYORA_MUSE_USAGE_URL",
    domains: &["dev.meta.ai", "meta.ai"],
    names: &["llama_dev_sess", "datr", "dpr", "_fbp"],
    session_cookies: &["llama_dev_sess"],
    probe: "/api/auth/me",
};

pub struct Muse;

pub fn config_dir() -> PathBuf {
    match env::filled("XDG_CONFIG_HOME") {
        Some(config) => env::join(config, "muse"),
        None => env::join(env::home(), ".config/muse"),
    }
}

fn auth_path() -> PathBuf {
    env::join(config_dir(), AUTH)
}

/// whether META_API_KEY is set, without its value ever reaching a slot or a message
fn api_key_set() -> bool {
    env::var("META_API_KEY").is_some_and(|key| !key.trim().is_empty())
}

fn meta_in(stored: Option<&str>) -> Option<Object> {
    muse_meta(&json::parse_object(stored?)?).cloned()
}

fn grant_of(meta: Option<&Object>) -> Option<&str> {
    let fields = ["refresh_token", "access_token", "api_key"];
    fields.into_iter().find_map(|field| text(meta?.get(field)))
}

/// the credential Muse would use: the keychain's whenever there is one, even one that does not parse, else the file's
fn preferred(snapshot: &Snapshot) -> Option<Object> {
    meta_in(snapshot.file(KEYCHAIN_FILE).or(snapshot.file(AUTH)))
}

fn expiry_of(meta: Option<&Object>) -> Option<f64> {
    let given = |key: &str| meta?.get(key).filter(|value| !value.is_null());
    match given("expires_at").or_else(|| given("expiresAt"))? {
        Value::String(text) => date::parse(text),
        value => {
            let at = value.as_f64().filter(|at| *at > 0.0)?;
            Some(if at > 1e12 { at } else { at * 1000.0 })
        }
    }
}

fn parse_auth(auth: &str, source: &str) -> Result<Object> {
    match json::parse(auth) {
        Some(Value::Object(auth)) => Ok(auth),
        Some(_) => Err(Error::new(format!("{source} is not a JSON object"))),
        None => Err(not_json(source.as_ref())),
    }
}

fn parse_live(auth: &str) -> Result<Object> {
    parse_auth(auth, &auth_path().display().to_string())
}

fn providers(live: &Object) -> Result<Object> {
    match live.get("providers") {
        None => Ok(Object::new()),
        Some(Value::Object(providers)) => Ok(providers.clone()),
        Some(_) => Err(Error::new(format!(
            "{AUTH} has a \"providers\" entry that is not an object; kyora-switch leaves it as it is"
        ))),
    }
}

/// the live document with this Muse entry, or with none, and every other key and provider as it was; None when nothing
/// is left of it
fn with_meta(mut live: Object, meta: Option<Object>) -> Result<Option<String>> {
    let mut providers = providers(&live)?;
    match meta {
        Some(meta) => providers.insert("meta".into(), meta.into()),
        None => providers.shift_remove("meta"),
    };
    if providers.is_empty() {
        live.shift_remove("providers");
    } else {
        live.insert("providers".into(), providers.into());
    }
    Ok((!live.is_empty()).then(|| format!("{}\n", json::pretty(&live))))
}

fn read_item() -> Result<Option<String>> {
    if !keychain::supported() {
        return Ok(None);
    }
    keychain::read(SERVICE, ACCOUNT)
}

/// both places Muse keeps its login in, read until they hold still
fn read_both() -> Result<(Option<String>, Option<String>)> {
    if !keychain::supported() {
        return Ok((read_text(&auth_path())?, None));
    }
    let read = || Ok::<_, Error>((read_text(&auth_path())?, read_item()?));
    for _ in 0..3 {
        let first = read()?;
        if first == read()? {
            return Ok(first);
        }
    }
    Err(Error::new(
        "Muse's login changed while it was being read; try again",
    ))
}

fn put_auth(auth: Option<&str>) -> Result<()> {
    match auth {
        Some(auth) => write_atomic(&auth_path(), auth, Some(PRIVATE_FILE)),
        None => remove_file(&auth_path()),
    }
}

fn put_item(item: Option<&str>) -> Result<()> {
    match item {
        Some(item) => keychain::write(item, SERVICE, ACCOUNT),
        None => keychain::delete(SERVICE, ACCOUNT),
    }
}

/// puts a login in both places, or takes it out of them. When that fails, exactly what was touched goes back; `outgoing`
/// says where the login being replaced is, for when that fails too
fn change(meta: Option<Object>, item: Option<&str>, outgoing: &str) -> Result<()> {
    let auth = read_text(&auth_path())?;
    let previous = read_item()?;
    if auth.is_some() || meta.is_some() {
        let live = auth
            .as_deref()
            .map(parse_live)
            .transpose()?
            .unwrap_or_default();
        let next = with_meta(live, meta)?;
        put_auth(next.as_deref()).or_else(|error| {
            put_auth(auth.as_deref()).map_err(|_| split(outgoing))?;
            Err(error)
        })?;
    }
    if !keychain::supported() {
        return Ok(());
    }
    put_item(item).or_else(|error| {
        let back = put_auth(auth.as_deref()).and_then(|()| put_item(previous.as_deref()));
        back.map_err(|_| split(outgoing))?;
        Err(error)
    })
}

fn split(outgoing: &str) -> Error {
    Error::new(format!(
        "Muse login may be split between auth.json and the keychain; {outgoing}"
    ))
}

fn backups() -> String {
    env::join(root(), "backups/muse").display().to_string()
}

/// a team id as the portal shows it
fn is_team(team: &str) -> bool {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    (1..=64).contains(&team.len()) && team.bytes().all(plain)
}

fn slot_meta(slot: &str) -> Result<PathBuf> {
    Ok(env::join(slot_dir(ProviderId::Muse, slot)?, "slot.json"))
}

/// the team a slot's usage is read for, kept in the slot's own slot.json, never in Muse's auth.json
pub fn read_team(slot: &str) -> Result<Option<String>> {
    let meta = read_json(&slot_meta(slot)?)?;
    let team = meta.as_ref().and_then(|meta| meta.get("teamId")?.as_str());
    Ok(team.filter(|team| is_team(team)).map(str::to_owned))
}

/// sets the team of a saved slot, or with None unsets it
pub fn write_team(slot: &str, team: Option<&str>) -> Result<()> {
    if team.is_some_and(|team| !is_team(team)) {
        return Err(Error::new(
            "a team id is letters, digits, dash or underscore, as dev.meta.ai shows it in ?team_id=",
        ));
    }
    let path = slot_meta(slot)?;
    let mut meta =
        read_json(&path)?.ok_or_else(|| Error::new(format!("no muse slot \"{slot}\"")))?;
    meta.shift_remove("teamId");
    meta.extend(json::object([("teamId", team.map(Value::from))]));
    write_atomic(
        &path,
        &format!("{}\n", json::pretty(&meta)),
        Some(PRIVATE_FILE),
    )
}

fn web_login(slot: Option<&str>) -> String {
    let program = env::program();
    match slot {
        Some(slot) => format!("run `{program} muse web-login {slot}`"),
        None => format!("save this login to a slot, then run `{program} muse web-login <slot>`"),
    }
}

fn set_team(slot: Option<&str>) -> String {
    let program = env::program();
    match slot {
        Some(slot) => format!("set the team id with `{program} muse team {slot} <teamId>`"),
        None => {
            format!(
                "save this login to a slot, then set its team id with `{program} muse team <slot> <teamId>`"
            )
        }
    }
}

/// what is left of the login's subscription, read from the portal for the slot's team, else for the login's only one
fn portal_quota(auth: &MuseAuth, slot: Option<&str>, team: Option<&str>) -> Result<Quota, Refused> {
    let unavailable = |why: String| Ok(Quota::Unavailable(why));
    let only;
    let asked = match team {
        Some(team) => team,
        None => match muse_teams(auth)?.as_deref() {
            None => {
                return unavailable(format!(
                    "the Muse teams of this login could not be read; {}",
                    set_team(slot)
                ));
            }
            Some([one]) => {
                only = one.clone();
                &only
            }
            Some(teams) => {
                let has = match teams.len() {
                    0 => "no team".into(),
                    count => format!("{count} teams"),
                };
                return unavailable(format!("this login has {has}; {}", set_team(slot)));
            }
        },
    };
    if let Some(usage) = muse_usage(auth, asked)? {
        return Ok(Quota::Left(usage));
    }
    unavailable(match (team, slot) {
        (Some(team), Some(slot)) => {
            let own = format!("{} muse team {slot}", env::program());
            format!(
                "dev.meta.ai returned no usage for team {team}; fix it with `{own} <teamId>` or clear it with `{own} unset`"
            )
        }
        _ => "dev.meta.ai returned no usage for this login's team".into(),
    })
}

impl Provider for Muse {
    fn id(&self) -> ProviderId {
        ProviderId::Muse
    }

    fn label(&self) -> &'static str {
        "Muse"
    }

    fn process_name(&self) -> &'static str {
        "muse(-bin-.+)?"
    }

    fn login_hint(&self) -> &'static str {
        "run `muse login`"
    }

    fn quota_hint(&self) -> Option<&'static str> {
        Some("no quota reported (a login without a subscription, or an API key, has no windows)")
    }

    fn web_session(&self) -> Option<&'static Site> {
        Some(&PORTAL)
    }

    fn locations(&self) -> Vec<String> {
        let mut locations = vec![auth_path().display().to_string()];
        if keychain::supported() {
            locations.push(format!("macOS keychain: {SERVICE} ({ACCOUNT})"));
        }
        if api_key_set() {
            locations.push(META_API_KEY_NOTE.into());
        }
        locations
    }

    fn notes(&self, snapshot: Option<&Snapshot>) -> Vec<String> {
        let mut notes = Vec::new();
        if api_key_set() {
            notes.push(META_API_KEY_NOTE.into());
        }
        let item = snapshot.and_then(|snapshot| snapshot.file(KEYCHAIN_FILE));
        let auth = snapshot.and_then(|snapshot| meta_in(snapshot.file(AUTH)));
        let (Some(item), Some(grant)) = (item, grant_of(auth.as_ref())) else {
            return notes;
        };
        match meta_in(Some(item)) {
            None => notes.push(UNREADABLE_NOTE.into()),
            Some(meta) if grant_of(Some(&meta)).is_some_and(|held| held != grant) => {
                notes.push(DISAGREE_NOTE.into());
            }
            Some(_) => {}
        }
        notes
    }

    fn capture(&self) -> Result<Option<Snapshot>> {
        let (auth, item) = read_both()?;
        let mut files = BTreeMap::new();
        if let Some(auth) = auth {
            let live = parse_live(&auth)?;
            // the Muse entry alone, in a fixed shape, so an unchanged login always serializes the same
            if let Some(meta) = record(record(Some(&live), "providers"), "meta") {
                let slice = json::json!({ "providers": { "meta": meta } });
                files.insert(AUTH.to_owned(), format!("{}\n", json::pretty(&slice)));
            }
        }
        files.extend(item.map(|item| (KEYCHAIN_FILE.to_owned(), item)));
        if files.is_empty() {
            return Ok(None);
        }
        let mut snapshot = Snapshot::new(self.id(), Default::default(), []);
        snapshot.files = files;
        snapshot.identity = muse_identity(preferred(&snapshot).as_ref());
        Ok(Some(snapshot))
    }

    fn forget(&self, _outgoing: &Snapshot) -> Result<()> {
        let outgoing = format!("the login you signed out is backed up in {}", backups());
        change(None, None, &outgoing)
    }

    fn restore(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>> {
        let item = snapshot.file(KEYCHAIN_FILE);
        let auth = snapshot
            .file(AUTH)
            .map(|auth| parse_auth(auth, &format!("the slot's {AUTH}")));
        let meta = auth.transpose()?.and_then(|auth| muse_meta(&auth).cloned());
        if meta.is_none() && item.is_none() {
            return Err(Error::new("slot has no Muse credentials"));
        }
        if meta.is_none() && !keychain::supported() {
            return Err(Error::new(
                "slot holds only a macOS keychain login, which cannot be restored on this platform",
            ));
        }
        let outgoing = format!(
            "the login you switched away from is backed up in {}",
            backups()
        );
        change(meta, item, &outgoing)?;
        Ok(None)
    }

    fn quota(&self, snapshot: &Snapshot, slot: Option<&str>) -> Result<Quota> {
        let unavailable = |why: String| Ok(Quota::Unavailable(why));
        let meta = preferred(snapshot);
        let api_key = meta.as_ref().is_some_and(muse_api_key);
        let token = meta
            .as_ref()
            .and_then(|meta| text(meta.get("access_token")));
        let token = token.filter(|_| !api_key);
        let expired = expiry_of(meta.as_ref()).is_some_and(|expiry| expiry <= env::now());
        let team = slot.map(read_team).transpose()?.flatten();
        if let Some(token) = token.filter(|_| !expired)
            && let Ok(quota) = portal_quota(&MuseAuth::Token(token), slot, team.as_deref())
        {
            return Ok(quota);
        }
        if let Some(slot) = slot
            && let Some(session) = web_session::read(self.id(), slot)?
        {
            let path = team
                .as_deref()
                .map_or_else(|| "/api/portal/teams".into(), muse_quota_path);
            let quota = if session.live(&PORTAL, &path) {
                portal_quota(&MuseAuth::Browser(&session), Some(slot), team.as_deref())
            } else {
                Err(Refused)
            };
            return quota.or_else(|Refused| {
                unavailable(format!("web session expired: {}", web_login(Some(slot))))
            });
        }
        if api_key {
            let what = if slot.is_some() { "slot" } else { "login" };
            return unavailable(format!(
                "this {what} is an API key, which dev.meta.ai shows no usage for; {}",
                web_login(slot)
            ));
        }
        match token {
            None => Ok(Quota::None),
            Some(_) if expired => unavailable(
                "stored access token expired; load this slot and start muse, which renews it"
                    .into(),
            ),
            Some(_) => unavailable(format!(
                "dev.meta.ai does not take the CLI login for usage; {}",
                web_login(slot)
            )),
        }
    }

    fn expiry(&self, snapshot: &Snapshot) -> Option<f64> {
        expiry_of(preferred(snapshot).as_ref())
    }

    fn grant(&self, snapshot: &Snapshot) -> Option<String> {
        let meta = preferred(snapshot);
        let whole = || {
            let files = [KEYCHAIN_FILE, AUTH].into_iter();
            files
                .filter_map(|file| snapshot.file(file))
                .find(|text| !text.is_empty())
        };
        grant_of(meta.as_ref()).or_else(whole).map(str::to_owned)
    }

    /// what each stored file holds: its grant when it parses into one, else its whole text
    fn file_grants(&self, snapshot: &Snapshot) -> BTreeMap<String, String> {
        let grant = |(file, stored): (&String, &String)| {
            let meta = meta_in(Some(stored));
            let grant = grant_of(meta.as_ref()).unwrap_or(stored);
            (file.clone(), grant.to_owned())
        };
        snapshot.files.iter().map(grant).collect()
    }
}
