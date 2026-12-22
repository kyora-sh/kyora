use super::Provider;
use crate::date;
use crate::env;
use crate::error::{Error, Kind, Result};
use crate::fsx::{self, PRIVATE_FILE, not_json, read_text, write_atomic};
use crate::identity::{grok_identity, record};
use crate::json::{self, Object, Value, text};
use crate::lock::lock_file;
use crate::quota::{Quota, grok_usage, vendor_url};
use crate::renewal::{Renewal, Renewed, UNMOVED, network_failure, refusal, token_request};
use crate::store::iso;
use crate::types::{ProviderId, Snapshot};
use reqwest::Url;
use std::any::Any;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

const AUTH: &str = "auth.json";

/// the issuer and client Grok Build signs xAI accounts in with: its auth.json scope is `issuer::client_id`
const XAI_ISSUER: &str = "https://auth.x.ai";
const XAI_CLIENT: &str = "b1a00492-073a-47ea-816f-4c329264a828";
/// the scope older builds wrote, which grok still reads when the current one is missing
const LEGACY_SCOPE: &str = "https://accounts.x.ai/sign-in";
/// where `grok login --api-key` stores a plain xAI API key
const KEY_SCOPE: &str = "xai::api_key";
/// a session with no expiry is past grok's own limit this long after it was made
const TOKEN_TTL_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// how long load and clear wait for a grok process to let go of its lock
const LOCK_TIMEOUT: Duration = Duration::from_secs(10);

const GROK_AUTH_NOTE: &str = "GROK_AUTH is set: grok uses that login instead of auth.json, so slot switches do not change what grok runs as (unset GROK_AUTH to use slots)";
const XAI_API_KEY_NOTE: &str = "XAI_API_KEY (or GROK_CODE_XAI_API_KEY) is set and this login has no account session: grok uses the environment key, not the one stored in auth.json";
const PRECEDENCE: &str = "precedence: GROK_AUTH, then the account login in auth.json, then XAI_API_KEY (else GROK_CODE_XAI_API_KEY), then the key `grok login --api-key` stored";

pub struct Grok;

pub fn grok_home() -> PathBuf {
    let home = env::filled("GROK_HOME").map(PathBuf::from);
    home.unwrap_or_else(|| env::join(env::home(), ".grok"))
}

fn auth_path() -> PathBuf {
    let path = env::filled("GROK_AUTH_PATH").map(PathBuf::from);
    path.unwrap_or_else(|| env::join(grok_home(), AUTH))
}

/// config.toml's document; None when it is there and can't be read, an empty one when it is not
pub fn read_config() -> Option<Object> {
    match fs::read_to_string(env::join(grok_home(), "config.toml")) {
        Ok(text) => toml::from_str(&text).ok(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Object::new()),
        Err(_) => None,
    }
}

/// who signs an account in, and for which client
struct Issuer {
    issuer: String,
    client: String,
}

fn issuer(issuer: Option<String>, client: Option<String>) -> Option<Issuer> {
    Some(Issuer {
        issuer: issuer?,
        client: client?,
    })
}

/// a table of config.toml over the provider it overrides; without one it must name both fields
fn over(table: Option<&Object>, base: Option<Issuer>) -> Option<Issuer> {
    let Some(table) = table else {
        return base;
    };
    let given = |key: &str| table.get(key).and_then(Value::as_str).map(str::to_owned);
    let (known, client) = base.map(|base| (base.issuer, base.client)).unzip();
    issuer(given("issuer").or(known), given("client_id").or(client))
}

/// the scope grok looks its account login up under: an OIDC deployment's, else a custom OAuth2 provider's (each
/// from the environment or config.toml), else xAI's own. An empty variable or field counts as set
fn scope() -> String {
    let config = read_config().unwrap_or_default();
    let mut section = record(Some(&config), "auth").cloned().unwrap_or_default();
    section.extend(
        record(Some(&config), "grok_com_config")
            .cloned()
            .unwrap_or_default(),
    );
    let table = |key: &str| record(Some(&section), key);
    let own_oidc = issuer(
        env::var("GROK_OIDC_ISSUER"),
        env::var("GROK_OIDC_CLIENT_ID"),
    );
    let own_oauth2 = || {
        issuer(
            env::var("GROK_OAUTH2_ISSUER"),
            env::var("GROK_OAUTH2_CLIENT_ID"),
        )
    };
    let xai = || issuer(Some(XAI_ISSUER.into()), Some(XAI_CLIENT.into()));
    let oauth2_base = if own_oidc.is_some() {
        None
    } else {
        own_oauth2().or_else(xai)
    };
    let chosen = over(table("oidc"), own_oidc)
        .or_else(|| over(table("oauth2"), oauth2_base))
        .or_else(own_oauth2)
        .or_else(xai);
    chosen.map_or_else(String::new, |chosen| {
        format!("{}::{}", chosen.issuer.trim_end_matches('/'), chosen.client)
    })
}

/// the auth.json document; an empty file is an empty store, as grok reads it after a crash
fn parse_store(text: &str, source: &str) -> Result<Object> {
    if text.trim().is_empty() {
        return Ok(Object::new());
    }
    match json::parse(text) {
        Some(Value::Object(store)) => Ok(store),
        Some(_) => Err(Error::new(format!("{source} is not a JSON object"))),
        None => Err(not_json(source.as_ref())),
    }
}

fn time(value: Option<&Value>) -> Option<f64> {
    date::parse(value?.as_str()?)
}

/// an entry grok can sign in with at all: it refuses the whole file over one that lacks a field it requires
fn readable(entry: &Object) -> bool {
    let mode = text(entry.get("auth_mode"));
    text(entry.get("key")).is_some()
        && matches!(
            mode,
            Some("web_login" | "grok" | "oidc" | "external" | "api_key")
        )
        && entry.get("user_id").is_some_and(Value::is_string)
        && time(entry.get("create_time")).is_some()
}

fn web_login(entry: &Object) -> bool {
    matches!(text(entry.get("auth_mode")), Some("web_login" | "grok"))
}

#[derive(Clone)]
pub struct Session {
    pub scope: String,
    pub entry: Object,
}

/// the account login grok signs requests with: the entry under its scope, else under the legacy one. A legacy web
/// login is no login at all: grok makes its owner sign in again
fn session_of(store: &Object) -> Option<Session> {
    for scope in [scope(), LEGACY_SCOPE.into()] {
        let Some(entry) = record(Some(store), &scope) else {
            continue;
        };
        if web_login(entry) {
            return None;
        }
        if readable(entry) {
            let entry = entry.clone();
            return Some(Session { scope, entry });
        }
    }
    None
}

/// grok's own entries in a login store: the session it signs in with, and the stored API key
#[derive(Default)]
struct Slice {
    session: Option<Session>,
    key: Option<Object>,
}

impl Slice {
    /// what the live store signs in with
    fn live(store: &Object) -> Self {
        let key = record(Some(store), KEY_SCOPE).filter(|entry| readable(entry));
        Self {
            session: session_of(store),
            key: key.cloned(),
        }
    }

    /// what a slot holds: its one session, under whatever scope it was saved from, and its key
    fn stored(store: &Object) -> Self {
        let mut slice = Self::live(store);
        slice.session = slice.session.or_else(|| {
            store.iter().find_map(|(scope, entry)| {
                let entry = entry.as_object()?;
                let usable = scope != KEY_SCOPE && readable(entry) && !web_login(entry);
                usable.then(|| Session {
                    scope: scope.clone(),
                    entry: entry.clone(),
                })
            })
        });
        slice
    }

    fn of(snapshot: &Snapshot) -> Self {
        let store = parse_store(snapshot.file(AUTH).unwrap_or_default(), AUTH);
        store.map_or_else(|_| Self::default(), |store| Self::stored(&store))
    }

    fn is_empty(&self) -> bool {
        self.session.is_none() && self.key.is_none()
    }

    /// what it is named by and matched on: its account login, else its stored API key
    fn login(&self) -> Option<&Object> {
        self.session
            .as_ref()
            .map(|session| &session.entry)
            .or(self.key.as_ref())
    }

    /// in a fixed shape, so an unchanged login always serializes the same
    fn text(self) -> String {
        let mut entries = Object::new();
        if let Some(session) = self.session {
            entries.insert(session.scope, session.entry.into());
        }
        if let Some(key) = self.key {
            entries.insert(KEY_SCOPE.into(), key.into());
        }
        format!("{}\n", json::pretty(&entries))
    }
}

/// the session a login signs in with
pub fn session(snapshot: &Snapshot) -> Option<Session> {
    session_of(&parse_store(snapshot.file(AUTH)?, AUTH).ok()?)
}

/// auth.json as grok writes it: its scopes in sorted order, pretty printed
fn store_text(store: &Object) -> String {
    let mut sorted = store.clone();
    sorted.sort_keys();
    json::pretty(&sorted)
}

fn is_xai(entry: &Object) -> bool {
    let issuer = text(entry.get("oidc_issuer")).map(|issuer| issuer.trim_end_matches('/'));
    matches!(text(entry.get("auth_mode")), Some("oidc" | "external")) && issuer == Some(XAI_ISSUER)
}

/// the credential behind an entry: its refresh token, else its key
fn grant_of(entry: &Object) -> Option<&str> {
    text(entry.get("refresh_token")).or(text(entry.get("key")))
}

/// the token endpoint xAI's discovery document names; only ever an https x.ai host
fn token_endpoint() -> Result<String, String> {
    let own = vendor_url("KYORA_GROK_TOKEN_URL", "");
    if !own.is_empty() {
        return Ok(own);
    }
    let discovery = format!("{XAI_ISSUER}/.well-known/openid-configuration");
    let answer = UNMOVED
        .get(discovery)
        .timeout(Duration::from_secs(10))
        .send();
    let response = answer.map_err(|error| network_failure(&error))?;
    if !response.status().is_success() {
        return Err(refusal(response));
    }
    let named = response
        .text()
        .ok()
        .and_then(|text| json::parse_object(&text));
    let endpoint = named.and_then(|named| Some(named.get("token_endpoint")?.as_str()?.to_owned()));
    let ours = |endpoint: &String| {
        Url::parse(endpoint).is_ok_and(|url| {
            let host = url.host_str().unwrap_or_default();
            url.scheme() == "https" && (host == "x.ai" || host.ends_with(".x.ai"))
        })
    };
    endpoint
        .filter(ours)
        .ok_or_else(|| "xAI's sign-in configuration names no usable token endpoint".into())
}

/// trades a slot's xAI refresh token for a new session, the call grok makes when its own token ages out. xAI
/// refresh tokens are single use, so the result must be kept. The slot's stored key stays as it was
fn renew(auth: &str) -> Result<String, String> {
    let store = parse_store(auth, AUTH)
        .map_err(|_| "the stored login is unreadable: log in again and save")?;
    let mut slice = Slice::stored(&store);
    let session = slice
        .session
        .as_mut()
        .ok_or("no account login is stored, only a key, which never expires")?;
    let entry = &mut session.entry;
    if text(entry.get("auth_mode")) != Some("oidc") || !is_xai(entry) {
        return Err("grok renews this login itself, not through xAI".into());
    }
    let field = |key: &str| text(entry.get(key)).map(str::to_owned);
    let (Some(refresh), Some(client)) = (field("refresh_token"), field("oidc_client_id")) else {
        return Err("no refresh token is stored: log in again and save".into());
    };

    let endpoint = token_endpoint()?;
    let mut form = vec![
        ("grant_type", "refresh_token".to_owned()),
        ("refresh_token", refresh.clone()),
        ("client_id", client),
    ];
    for key in ["principal_type", "principal_id"] {
        form.extend(field(key).map(|value| (key, value)));
    }
    let request = UNMOVED
        .post(endpoint)
        .form(&form)
        .timeout(Duration::from_secs(15));
    let data = token_request(request)?;
    let access =
        text(data.get("access_token")).ok_or("the token server's answer had no access token")?;

    let now = env::now();
    let rotated = text(data.get("refresh_token")).unwrap_or(&refresh);
    entry.insert("key".into(), access.into());
    entry.insert("create_time".into(), iso(now).into());
    entry.insert("refresh_token".into(), rotated.into());
    match data.get("expires_in").and_then(Value::as_f64) {
        Some(seconds) => entry.insert("expires_at".into(), iso(now + seconds * 1000.0).into()),
        None => entry.shift_remove("expires_at"),
    };
    Ok(slice.text())
}

fn read_live() -> Result<(Option<String>, Object)> {
    let path = auth_path();
    let auth = read_text(&path)?;
    let store = parse_store(
        auth.as_deref().unwrap_or_default(),
        &path.display().to_string(),
    )?;
    Ok((auth, store))
}

/// writes the live store as grok would, through a linked auth.json to its target; an unchanged store is left byte
/// for byte
fn write_live(previous: Option<&str>, next: &Object) -> Result<()> {
    let path = auth_path();
    let target = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
    if next.is_empty() {
        // a linked auth.json keeps its link, and its target no longer holds the login
        return if path.is_symlink() {
            write_atomic(&target, "{}", Some(PRIVATE_FILE))
        } else {
            fsx::remove_file(&path)
        };
    }
    let text = store_text(next);
    if let Some(previous) = previous
        && store_text(&parse_store(previous, &path.display().to_string())?) == text
    {
        return Ok(());
    }
    write_atomic(&target, &text, Some(PRIVATE_FILE))
}

/// the live store without the session grok signs in with
fn without_session(mut store: Object) -> Object {
    if let Some(session) = session_of(&store) {
        store.shift_remove(&session.scope);
    }
    store
}

/// what restore would put live of a slot, or why it would refuse it, leaving auth.json unchanged
fn restorable(snapshot: &Snapshot, store: &Object) -> Result<Slice> {
    let auth = snapshot.file(AUTH).unwrap_or_default();
    let slot = Slice::stored(&parse_store(auth, &format!("the slot's {AUTH}"))?);
    if slot.is_empty() {
        return Err(Error::new("slot has no Grok Build credentials"));
    }
    let current = scope();
    if let Some(Session { scope, .. }) = &slot.session
        && *scope != current
        && (scope != LEGACY_SCOPE || without_session(store.clone()).contains_key(&current))
    {
        return Err(Error::new(format!(
            "the slot's login is for {scope}, but grok signs in with {current} (GROK_OIDC_*, GROK_OAUTH2_* or config.toml); auth.json is unchanged"
        )));
    }
    Ok(slot)
}

impl Provider for Grok {
    fn id(&self) -> ProviderId {
        ProviderId::Grok
    }

    fn label(&self) -> &'static str {
        "Grok Build"
    }

    fn process_name(&self) -> &'static str {
        "grok(-[0-9].*)?"
    }

    fn login_hint(&self) -> &'static str {
        "run `grok login`"
    }

    fn locations(&self) -> Vec<String> {
        let mut locations = vec![auth_path().display().to_string(), PRECEDENCE.into()];
        if env::filled("GROK_AUTH").is_some() {
            locations.push(GROK_AUTH_NOTE.into());
        }
        locations
    }

    fn notes(&self, snapshot: Option<&Snapshot>) -> Vec<String> {
        let mut notes = Vec::new();
        if env::filled("GROK_AUTH").is_some() {
            notes.push(GROK_AUTH_NOTE.into());
        }
        let key = env::filled("XAI_API_KEY").or(env::filled("GROK_CODE_XAI_API_KEY"));
        if key.is_some() && snapshot.is_some_and(|snapshot| Slice::of(snapshot).session.is_none()) {
            notes.push(XAI_API_KEY_NOTE.into());
        }
        notes
    }

    fn capture(&self) -> Result<Option<Snapshot>> {
        let slice = Slice::live(&read_live()?.1);
        if slice.is_empty() {
            return Ok(None);
        }
        let scope = slice.session.as_ref().map(|session| session.scope.as_str());
        let identity = grok_identity(slice.login(), scope);
        Ok(Some(Snapshot::new(
            self.id(),
            identity,
            [(AUTH, slice.text())],
        )))
    }

    /// signs out the login grok uses, its scope alone, as `grok logout` does; every other scope stays
    fn forget(&self, _outgoing: &Snapshot) -> Result<()> {
        let (auth, mut store) = read_live()?;
        let slice = Slice::live(&store);
        let scope = slice.session.map(|session| session.scope);
        let Some(scope) = scope.or(slice.key.map(|_| KEY_SCOPE.into())) else {
            return Ok(());
        };
        store.shift_remove(&scope);
        write_live(auth.as_deref(), &store)
    }

    fn check_restore(&self, snapshot: &Snapshot) -> Result<()> {
        restorable(snapshot, &read_live()?.1).map(|_| ())
    }

    /// puts a slot's login in place of the live one: the session grok signs in with and the stored key are replaced
    /// as a pair, and every other scope stays
    fn restore(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>> {
        let (auth, store) = read_live()?;
        let slot = restorable(snapshot, &store)?;
        let mut next = without_session(store);
        next.shift_remove(KEY_SCOPE);
        if let Some(session) = slot.session {
            next.insert(session.scope, session.entry.into());
        }
        if let Some(key) = slot.key {
            next.insert(KEY_SCOPE.into(), key.into());
        }
        write_live(auth.as_deref(), &next)?;
        Ok(None)
    }

    fn quota(&self, snapshot: &Snapshot, _slot: Option<&str>) -> Result<Quota> {
        let session = Slice::of(snapshot)
            .session
            .filter(|session| is_xai(&session.entry));
        let usage = session.and_then(|session| {
            let user = text(session.entry.get("user_id")).unwrap_or_default();
            grok_usage(text(session.entry.get("key"))?, user)
        });
        Ok(usage.into())
    }

    fn expiry(&self, snapshot: &Snapshot) -> Option<f64> {
        let entry = Slice::of(snapshot).session?.entry;
        let limit = || Some(time(entry.get("create_time"))? + TOKEN_TTL_MS);
        time(entry.get("expires_at")).or_else(limit)
    }

    fn grant(&self, snapshot: &Snapshot) -> Option<String> {
        grant_of(Slice::of(snapshot).login()?).map(str::to_owned)
    }

    fn file_grants(&self, snapshot: &Snapshot) -> BTreeMap<String, String> {
        let store = snapshot
            .file(AUTH)
            .and_then(|auth| parse_store(auth, AUTH).ok());
        let grants = store
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(scope, entry)| {
                let grant = grant_of(entry.as_object()?)?.to_owned();
                Some((scope, grant))
            });
        grants.collect()
    }

    fn renews_itself(&self, snapshot: &Snapshot) -> bool {
        let session = Slice::of(snapshot).session;
        session.is_some_and(|session| {
            text(session.entry.get("auth_mode")) == Some("external") || !is_xai(&session.entry)
        })
    }

    /// flock on auth.json.lock beside auth.json, the lock grok takes before it refreshes or rewrites its logins
    fn exclusive(&self) -> Result<Option<Box<dyn Any>>> {
        let path = auth_path().with_file_name("auth.json.lock");
        if let Some(parent) = path.parent() {
            fsx::make_dir(parent)?;
        }
        let busy = |holder: &str| {
            let said = format!(
                "grok holds {}{holder}; kyora-switch left auth.json unchanged, try again once grok is idle",
                path.display()
            );
            Error::of(Kind::LoginBusy, said)
        };
        if cfg!(not(unix)) {
            return Err(Error::new(
                "kyora-switch cannot take file locks on this platform or runtime, so it leaves grok's auth.json alone",
            ));
        }
        Ok(Some(Box::new(lock_file(&path, LOCK_TIMEOUT, &busy)?)))
    }

    /// a renewal of one slot carried into another that holds the same grant: its session, and the other slot's own key
    fn carry_renewal(&self, renewed: &Snapshot, onto: &Snapshot) -> Snapshot {
        let slice = Slice {
            session: Slice::of(renewed).session,
            key: Slice::of(onto).key,
        };
        onto.with_file(AUTH, slice.text())
    }

    fn refreshes(&self) -> bool {
        true
    }

    fn refresh(&self, snapshot: &Snapshot) -> Renewal {
        let auth = snapshot
            .file(AUTH)
            .ok_or("no login is stored: log in again and save")?;
        Ok(Renewed {
            snapshot: snapshot.with_file(AUTH, renew(auth)?),
            already_live: false,
        })
    }

    /// grok renews its session this long before it expires
    fn renewal_margin(&self) -> f64 {
        let own = env::var("GROK_AUTH_EARLY_INVALIDATION_SECS");
        let own =
            own.filter(|own| !own.is_empty() && own.bytes().all(|byte| byte.is_ascii_digit()));
        own.and_then(|own| own.parse::<f64>().ok()).unwrap_or(300.0) * 1000.0
    }

    fn writes_renewal(&self) -> bool {
        true
    }

    /// the renewed session under its own scope, as grok writes a renewal: every other scope, the stored key included, stays
    fn write_renewal(&self, renewed: &Snapshot) -> Result<()> {
        let session = Slice::of(renewed)
            .session
            .ok_or_else(|| Error::new("the renewal has no Grok Build session"))?;
        let (auth, mut store) = read_live()?;
        store.insert(session.scope, session.entry.into());
        write_live(auth.as_deref(), &store)
    }
}
