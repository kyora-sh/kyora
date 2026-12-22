use super::Provider;
use crate::date;
use crate::env;
use crate::error::{Error, Result};
use crate::fsx::{PRIVATE_FILE, write_atomic};
use crate::history::sha256;
use crate::identity::{base64_text, jwt_payload, record};
use crate::json::{self, Object, Value, text};
use crate::keychain;
use crate::process::run;
use crate::quota::{LiveUsage, Quota, Refused, agy_usage, parse_agy, vendor_url};
use crate::renewal::{Renewal, Renewed, UNMOVED, token_request};
use crate::store::{Backup, iso, write_backup};
use crate::types::{Identity, ProviderId, Snapshot};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use regex_lite::Regex;
use std::fs;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::Duration;

/// the macOS keychain item agy keeps its login in, through go-keyring
const SERVICE: &str = "gemini";
const ACCOUNT: &str = "antigravity";
/// the account of the item agy keeps a unified login in, under the same service and in the same encoding
const UNIFIED_ACCOUNT: &str = "antigravity-unified";
const KEYCHAIN_FILE: &str = "keychain.txt";
const UNIFIED_FILE: &str = "unified.txt";
const PREFIX: &str = "go-keyring-base64:";
/// agy renews a token this long before it expires
const EXPIRY_DELTA_MS: f64 = 10_000.0;
/// what the id of a unified login, or of a reference to one, starts with
const REFERENCE_PREFIX: &str = "agy:unified:";

const ENV_NOTE: &str = "AGY_LLM_GATEWAY_API_KEY, AGY_ADC_AUTH or GOOGLE_CLOUD_PROJECT is set: agy may sign in with that instead of the keychain login, so slot switches may not change what agy runs as";
const REFERENCE_NOTE: &str = "This login is not in the keychain item kyora-switch can save, so the slot is an account reference only. To change accounts, sign in through agy.";
const NO_KEYCHAIN: &str =
    "agy keeps its login in the macOS keychain, which kyora-switch cannot write on this platform";

pub struct Agy;

/// `$ANTIGRAVITY_GEMINI_DIR` when it is an absolute path, else ~/.gemini, as agy resolves it
fn gemini_dir() -> PathBuf {
    let dir = env::filled("ANTIGRAVITY_GEMINI_DIR").map(PathBuf::from);
    dir.filter(|dir| dir.is_absolute())
        .unwrap_or_else(|| env::join(env::home(), ".gemini"))
}

/// agy's app data: settings.json and the conversations it records
pub fn agy_dir() -> PathBuf {
    env::join(gemini_dir(), "antigravity-cli")
}

fn unified_marker() -> PathBuf {
    env::join(gemini_dir(), "antigravity-unified-session")
}

fn unified_session() -> bool {
    unified_marker().is_file()
}

fn unified(identity: &Identity) -> bool {
    identity
        .id()
        .is_some_and(|id| id.starts_with(REFERENCE_PREFIX))
}

/// a slot that names a unified account without holding its login: only a saved login carries the account's email
pub fn is_reference(provider: ProviderId, identity: &Identity) -> bool {
    provider == ProviderId::Agy && identity.account().is_none() && unified(identity)
}

/// agy's older and unified logins are never each other's slot, even when they share an account or a refresh token
pub fn same_form(a: &Identity, b: &Identity) -> bool {
    unified(a) == unified(b)
}

/// a save may renew a slot in its own form or turn a reference into a login, never drop a login of another form
pub fn replaceable(previous: &Identity, next: &Identity) -> bool {
    let reference = |identity| is_reference(ProviderId::Agy, identity);
    same_form(previous, next) && (reference(previous) || !reference(next))
}

fn unified_id(email: &str) -> String {
    format!(
        "{REFERENCE_PREFIX}{}",
        sha256(&format!("{REFERENCE_PREFIX}{}", email.to_lowercase()))
    )
}

static CONTROLS: LazyLock<Regex> = LazyLock::new(|| {
    let codes = r"[\x1b\x{9b}][\[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z0-9/#&.:=?%@~_]+)*|[a-zA-Z0-9]+(?:;[-a-zA-Z0-9/#&.:=?%@~_]*)*)?(?:\x07|\x1b\\|\x{9c}))|(?:(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PR-TZcf-nq-uy=><~]))";
    Regex::new(codes).expect("a valid pattern")
});
static SIGNED_IN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Signed in as ([^\s@()]+@[^\s@()]+\.[^\s@().]+)(?: \([^()]+\))?\.$")
        .expect("a valid pattern")
});

/// the email of the account agy says it is signed in as, or None when it is signed out
fn unified_email() -> Result<Option<String>> {
    let status = run(
        &["agy", "login", "--status"],
        None,
        Some(Duration::from_secs(10)),
    );
    if status.code == 1 {
        return Ok(None);
    }
    let said = format!("{}\n{}", status.stdout, status.stderr);
    let said = CONTROLS.replace_all(&said, "");
    let accounts: Vec<String> = said
        .lines()
        .filter_map(|line| Some(SIGNED_IN.captures(line.trim())?[1].to_owned()))
        .collect();
    match &accounts[..] {
        [only] if status.code == 0 => Ok(Some(only.clone())),
        _ => Err(Error::new(
            "could not identify the unified Antigravity account with `agy login --status`",
        )),
    }
}

/// the account agy itself reports, whatever the keychain holds
pub fn unified_reference() -> Result<Option<Snapshot>> {
    let reference = |email: String| {
        let id = unified_id(&email);
        let hash = &id[REFERENCE_PREFIX.len()..][..8];
        let name = format!("unified account #{hash}");
        Snapshot::new(
            ProviderId::Agy,
            Identity::new([("id", Some(id)), ("name", Some(name))]),
            [],
        )
    };
    Ok(unified_email()?.map(reference))
}

fn read_unified() -> Result<Option<String>> {
    keychain::read(SERVICE, UNIFIED_ACCOUNT)
}

/// a unified item that can be put back as it is: go-keyring's encoding around a login with a refresh token, of a
/// size the keychain takes
fn loadable(blob: &str) -> bool {
    let login = decode(blob);
    blob.starts_with(PREFIX)
        && keychain::writable(blob, SERVICE, UNIFIED_ACCOUNT)
        && token_field(login.as_ref(), "refresh_token").is_some()
}

/// the unified login agy holds, or a reference to its account when agy keeps the login where this can't read it
fn capture_unified() -> Result<Option<Snapshot>> {
    let Some(blob) = read_unified()?.filter(|blob| loadable(blob)) else {
        return unified_reference();
    };
    let email = match email_of(decode(&blob).as_ref()) {
        Some(email) => email,
        None => match unified_email()? {
            Some(email) if read_unified()?.as_ref() == Some(&blob) => email,
            _ => {
                return Err(Error::new(
                    "could not tell which account the unified Antigravity login belongs to, try again",
                ));
            }
        },
    };
    let id = unified_id(&email);
    let identity = Identity::new([("account", Some(email)), ("id", Some(id))]);
    Ok(Some(Snapshot::new(
        ProviderId::Agy,
        identity,
        [(UNIFIED_FILE, blob)],
    )))
}

fn put_unified(blob: Option<&str>) -> Result<()> {
    match blob {
        None => keychain::delete(SERVICE, UNIFIED_ACCOUNT),
        Some(blob) => keychain::write_ascii(blob, SERVICE, UNIFIED_ACCOUNT),
    }
}

/// the live unified item, refusing one that was not saved and could not be put back
fn replaceable_unified() -> Result<Option<String>> {
    let blob = read_unified()?;
    if blob.as_ref().is_some_and(|blob| !loadable(blob)) {
        return Err(Error::new(
            "the login agy holds now is in a form kyora-switch cannot back up, so it was left alone: to change accounts, sign in through agy",
        ));
    }
    Ok(blob)
}

/// puts a unified login live and has agy confirm the account; the login as agy holds it now when agy renewed it
fn put_confirmed(snapshot: &Snapshot, blob: &str) -> Result<Option<Snapshot>> {
    put_unified(Some(blob))?;
    let own = snapshot.identity.id();
    let refused = |why: &str| Err(Error::new(why));
    match unified_email()? {
        None => {
            return refused(
                "agy does not accept the login in this slot: sign in to that account in agy and save it again",
            );
        }
        Some(email) if Some(unified_id(&email).as_str()) != own => {
            return refused(
                "agy is signed in to another account after the load, so it may keep its login outside the keychain",
            );
        }
        Some(_) => {}
    }
    match capture_unified()? {
        Some(now)
            if now.identity.id() == own
                && now.file(UNIFIED_FILE).is_some_and(|now| !now.is_empty()) =>
        {
            Ok(Some(now).filter(|now| now.file(UNIFIED_FILE) != Some(blob)))
        }
        _ => refused("the Antigravity login changed while it was being loaded"),
    }
}

/// puts a unified login live. If agy does not confirm it, the item that was live goes back exactly as it was, after a
/// backup of any login agy wrote meanwhile: one that can't be backed up stays live, since it may be the only copy of a
/// rotated token. agy drops its unified-session marker along with a login it refuses, so the marker goes back too
fn restore_unified(snapshot: &Snapshot, blob: &str) -> Result<Option<Snapshot>> {
    let before = replaceable_unified()?;
    let marker = unified_marker();
    let marked = fs::read_to_string(&marker).map_err(|error| Error::io(&error, "open", &marker))?;
    let error = match put_confirmed(snapshot, blob) {
        Err(error) => error,
        confirmed => return confirmed,
    };
    let previous = if before.is_some() {
        "; the previous login is in the agy backups"
    } else {
        ""
    };
    let now = read_unified().map_err(|failure| {
        Error::new(format!(
            "{error}; the live login could not be read ({failure}), so it was left as it is{previous}"
        ))
    })?;
    let mut kept = String::new();
    if let Some(now) = now
        .as_ref()
        .filter(|now| *now != blob && Some(*now) != before.as_ref())
    {
        let identity = Identity::new([("account", email_of(decode(now).as_ref()))]);
        let meanwhile = Snapshot::new(ProviderId::Agy, identity, [(UNIFIED_FILE, now.clone())]);
        let backup = write_backup(&meanwhile, Backup::Load).map_err(|failure| {
            Error::new(format!(
                "{error}; agy wrote a new login meanwhile that could not be backed up ({failure}), so it was left live{previous}"
            ))
        })?;
        kept = format!("; the login agy wrote meanwhile is in {}", backup.display());
    }
    let mut failures = Vec::new();
    if now != before {
        failures.extend(put_unified(before.as_deref()).err());
    }
    if !unified_session() {
        failures.extend(write_atomic(&marker, &marked, Some(PRIVATE_FILE)).err());
    }
    let failures: Vec<String> = failures.iter().map(ToString::to_string).collect();
    let back = if failures.is_empty() {
        "the previous login is back in place".into()
    } else {
        format!(
            "the previous login could not be put back ({}): it is in the agy backups",
            failures.join("; ")
        )
    };
    Err(Error::new(format!("{error}; {back}{kept}")))
}

fn require_older_session() -> Result<()> {
    if unified_session() {
        return Err(Error::new(
            "agy uses a unified login now and this slot holds the older form. Sign in to the account in agy and save it under a new slot name.",
        ));
    }
    Ok(())
}

/// the JSON document a go-keyring value holds: `go-keyring-base64:` and base64, or the JSON itself
fn decode(blob: &str) -> Option<Object> {
    let decoded = match blob.strip_prefix(PREFIX) {
        Some(encoded) => json::parse(&base64_text(encoded)?),
        None => json::parse(blob),
    };
    match decoded? {
        Value::Object(login) => Some(login),
        _ => None,
    }
}

fn encode(login: &Object) -> String {
    format!("{PREFIX}{}", STANDARD.encode(json::compact(login)))
}

fn login_of(snapshot: &Snapshot) -> Option<Object> {
    decode(
        snapshot
            .file(UNIFIED_FILE)
            .or(snapshot.file(KEYCHAIN_FILE))?,
    )
}

fn token_field(login: Option<&Object>, field: &str) -> Option<String> {
    text(record(login, "token")?.get(field)).map(str::to_owned)
}

fn claims_of(login: Option<&Object>) -> Object {
    let token = login.and_then(|login| text(login.get("id_token")));
    token.and_then(jwt_payload).unwrap_or_default()
}

fn email_of(login: Option<&Object>) -> Option<String> {
    let own = login.and_then(|login| text(login.get("id_token_email")));
    own.or(text(claims_of(login).get("email")))
        .map(str::to_owned)
}

/// the Google account a login signs in as: the email of its ID token, else its subject
fn identity_of(login: Option<&Object>) -> Identity {
    let claims = claims_of(login);
    let claim = |key: &str| text(claims.get(key));
    let account = claim("email");
    let id = claim("sub")
        .filter(|_| account.is_none())
        .map(|subject| format!("google {subject}"));
    Identity::new([("account", account.map(str::to_owned)), ("id", id)])
}

/// the marker agy leaves while it bypasses the keychain and keeps its login in a file, when there is one
fn keyring_bypass() -> Option<PathBuf> {
    [agy_dir(), gemini_dir()].into_iter().find_map(|dir| {
        let names = crate::fsx::names(&dir).ok()?;
        let marker = names
            .iter()
            .find(|name| name.starts_with("keyring-marker-"))?;
        Some(dir.join(marker))
    })
}

fn notes(snapshot: Option<&Snapshot>) -> Vec<String> {
    let gateway = [
        "AGY_LLM_GATEWAY_API_KEY",
        "AGY_ADC_AUTH",
        "GOOGLE_CLOUD_PROJECT",
    ];
    let mut notes = Vec::new();
    if gateway.into_iter().any(|name| env::filled(name).is_some()) {
        notes.push(ENV_NOTE.into());
    }
    if snapshot.is_some_and(|snapshot| is_reference(snapshot.provider, &snapshot.identity)) {
        notes.push(REFERENCE_NOTE.into());
    } else if let Some(marker) = keyring_bypass() {
        notes.push(format!(
            "agy's keyring-bypass marker is at {}: agy may keep its login in a file instead of the keychain, so slot switches may not change what agy runs as",
            marker.display()
        ));
    }
    notes
}

/// trades the login's refresh token at Google's token endpoint for a new access token, as agy does when its own runs
/// out, for the OAuth client its ID token was issued to
fn renew(blob: &str) -> Result<String, String> {
    let mut login = decode(blob).unwrap_or_default();
    let mut token = record(Some(&login), "token")
        .cloned()
        .ok_or("the stored login is unreadable: log in to agy again and save")?;
    let refresh = text(token.get("refresh_token"))
        .map(str::to_owned)
        .ok_or("no refresh token is stored: log in to agy again and save")?;
    let claims = claims_of(Some(&login));
    let client = text(claims.get("azp"))
        .or(text(claims.get("aud")))
        .ok_or("the stored login names no OAuth client: log in to agy again and save")?;

    let secret = env::filled("KYORA_AGY_OAUTH_CLIENT_SECRET");
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh.as_str()),
        ("client_id", client),
    ];
    form.extend(secret.as_deref().map(|secret| ("client_secret", secret)));
    let url = vendor_url("KYORA_AGY_TOKEN_URL", "https://oauth2.googleapis.com/token");
    let data = token_request(
        UNMOVED
            .post(url)
            .form(&form)
            .timeout(Duration::from_secs(15)),
    )?;
    let given = |key: &str| text(data.get(key)).map(Value::from);
    let access = given("access_token").ok_or("the token server's answer had no access token")?;
    let seconds = data.get("expires_in").and_then(Value::as_f64);
    token.extend(json::object([
        ("access_token", Some(access)),
        ("token_type", given("token_type")),
        (
            "refresh_token",
            Some(given("refresh_token").unwrap_or(refresh.into())),
        ),
        (
            "expiry",
            seconds.map(|seconds| iso(env::now() + seconds * 1000.0).into()),
        ),
    ]));
    login.insert("token".into(), token.into());
    login.extend(json::object([("id_token", given("id_token"))]));
    Ok(encode(&login))
}

/// the older login agy holds
fn read_older() -> Result<Option<String>> {
    if !keychain::supported() || unified_session() {
        return Ok(None);
    }
    keychain::read(SERVICE, ACCOUNT)
}

fn expiry_in(login: Option<&Object>) -> Option<f64> {
    date::parse(&token_field(login, "expiry")?)
}

/// lets agy renew the live login itself, for a client Google will not renew without its secret: `agy models` is the
/// lightest call that makes agy talk to Google, and it sends no prompt. None when agy holds another login than this one
fn renew_through_agy(blob: &str) -> Result<Option<String>, String> {
    let read = || read_older().map_err(|error| error.message);
    if read()?.as_deref() != Some(blob) {
        return Ok(None);
    }
    if run(&["agy", "models"], None, Some(Duration::from_secs(60))).code != 0 {
        return Err("`agy models` failed, so agy could not renew the login: run `agy` and sign in if it asks".into());
    }
    let renewed = read()?.filter(|renewed| {
        let expiry = expiry_in(decode(renewed).as_ref());
        renewed != blob && expiry.is_some_and(|expiry| expiry > env::now())
    });
    match renewed {
        Some(renewed) => Ok(Some(renewed)),
        None => Err("agy ran but left the login expired: run `agy` and sign in if it asks".into()),
    }
}

/// the live login's quota as agy's own `/usage` reports it, a local command that sends no prompt. Only for the login
/// agy holds, and only while its token is valid, so reading usage never makes agy renew a login
fn quota_through_agy(blob: &str) -> Result<Option<LiveUsage>> {
    if read_older()?.as_deref() != Some(blob) {
        return Ok(None);
    }
    let command = ["agy", "-p", "/usage", "--output-format", "json"];
    let answer = run(&command, None, Some(Duration::from_secs(30)));
    Ok((answer.code == 0)
        .then(|| parse_usage(&answer.stdout))
        .flatten())
}

fn parse_usage(out: &str) -> Option<LiveUsage> {
    let result = json::parse(out)?;
    let command = result.get("command");
    let known = |value: Option<&Value>, name: &str| match value {
        None | Some(Value::Null) => true,
        Some(value) => value
            .as_str()
            .is_some_and(|value| value.is_empty() || value == name),
    };
    if !known(result.get("status"), "SUCCESS")
        || !known(command.and_then(|command| command.get("name")), "usage")
    {
        return None;
    }
    let data = command
        .and_then(|command| command.get("data"))
        .filter(|data| !data.is_null());
    parse_agy(data.unwrap_or(&result))
}

fn write_live(snapshot: &Snapshot) -> Result<()> {
    let blob = older_blob(snapshot)?;
    require_older_session()?;
    if !keychain::supported() {
        return Err(Error::new(NO_KEYCHAIN));
    }
    keychain::write_ascii(blob, SERVICE, ACCOUNT)
}

fn older_blob(snapshot: &Snapshot) -> Result<&str> {
    let blob = snapshot.file(KEYCHAIN_FILE);
    blob.ok_or_else(|| Error::new("slot has no Antigravity login"))
}

/// what agy says is left of the unified login it holds, once it confirms that login is still the same account
fn unified_quota(snapshot: &Snapshot) -> Quota {
    let unavailable = |why: &str| Quota::Unavailable(why.into());
    let answer = run(
        &["agy", "usage", "--json"],
        None,
        Some(Duration::from_secs(30)),
    );
    let usage = (answer.code == 0)
        .then(|| parse_usage(&answer.stdout))
        .flatten();
    let Some(usage) = usage else {
        return unavailable("could not read quota with `agy usage --json`");
    };
    match unified_reference() {
        Err(_) => unavailable("could not confirm the account with `agy login --status`"),
        Ok(Some(now)) if now.identity.id() == snapshot.identity.id() => Quota::Left(usage),
        Ok(_) => unavailable("Antigravity account changed while reading quota"),
    }
}

impl Provider for Agy {
    fn id(&self) -> ProviderId {
        ProviderId::Agy
    }

    fn label(&self) -> &'static str {
        "Antigravity"
    }

    fn process_name(&self) -> &'static str {
        "agy"
    }

    fn login_hint(&self) -> &'static str {
        "run `agy` and sign in"
    }

    fn loads_only_when_idle(&self) -> bool {
        true
    }

    fn locations(&self) -> Vec<String> {
        let item = |account: &str| format!("macOS keychain: {SERVICE} ({account})");
        let mut locations = vec![if !keychain::supported() {
            "macOS keychain (not available on this platform)".into()
        } else if unified_session() {
            item(UNIFIED_ACCOUNT)
        } else {
            item(ACCOUNT)
        }];
        locations.extend(notes(None));
        locations
    }

    fn notes(&self, snapshot: Option<&Snapshot>) -> Vec<String> {
        notes(snapshot)
    }

    fn capture(&self) -> Result<Option<Snapshot>> {
        if keychain::supported() && unified_session() {
            return capture_unified();
        }
        let older = |blob: String| {
            let identity = identity_of(decode(&blob).as_ref());
            Snapshot::new(ProviderId::Agy, identity, [(KEYCHAIN_FILE, blob)])
        };
        Ok(read_older()?.map(older))
    }

    fn forget(&self, outgoing: &Snapshot) -> Result<()> {
        if !keychain::supported() {
            return Ok(());
        }
        let unified = outgoing.file(UNIFIED_FILE);
        let account = if unified.is_some() {
            UNIFIED_ACCOUNT
        } else {
            ACCOUNT
        };
        let held = keychain::read(SERVICE, account)?;
        if held.is_none() || held.as_deref() != unified.or(outgoing.file(KEYCHAIN_FILE)) {
            return Err(Error::new(
                "the Antigravity login changed meanwhile, so it was left as it is: try again",
            ));
        }
        keychain::delete(SERVICE, account)
    }

    fn check_restore(&self, snapshot: &Snapshot) -> Result<()> {
        let refused = |why: &str| Err(Error::new(why));
        let Some(unified) = snapshot.file(UNIFIED_FILE) else {
            require_older_session()?;
            older_blob(snapshot)?;
            return if keychain::supported() {
                Ok(())
            } else {
                refused(NO_KEYCHAIN)
            };
        };
        if !keychain::supported() {
            return refused(NO_KEYCHAIN);
        }
        if !unified_session() {
            return refused(
                "agy is not using a unified login now: sign in through agy once, then load this slot",
            );
        }
        if !loadable(unified) {
            return refused(
                "the stored login is unreadable: sign in to that account in agy and save it again",
            );
        }
        replaceable_unified().map(|_| ())
    }

    fn restore(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>> {
        match snapshot.file(UNIFIED_FILE) {
            Some(unified) => restore_unified(snapshot, unified),
            None => write_live(snapshot).map(|()| None),
        }
    }

    fn quota(&self, snapshot: &Snapshot, _slot: Option<&str>) -> Result<Quota> {
        let unified = snapshot.file(UNIFIED_FILE);
        let live = keychain::supported() && unified_session();
        let held = unified.is_some() && live && read_unified()?.as_deref() == unified;
        if held || is_reference(snapshot.provider, &snapshot.identity) {
            return Ok(if live {
                unified_quota(snapshot)
            } else {
                Quota::None
            });
        }
        let login = login_of(snapshot);
        let lapsed = expiry_in(login.as_ref()).is_some_and(|expiry| expiry <= env::now());
        let Some(token) = token_field(login.as_ref(), "access_token").filter(|_| !lapsed) else {
            return Ok(Quota::None);
        };
        if let Some(older) = snapshot.file(KEYCHAIN_FILE)
            && let Some(usage) = quota_through_agy(older)?
        {
            return Ok(Quota::Left(usage));
        }
        Ok(agy_usage(&token).map_or_else(
            |Refused| {
                let then = if unified.is_some() {
                    "load this slot and run agy once"
                } else {
                    "run agy once, or refresh this slot"
                };
                Quota::Unavailable(format!("Google refused the stored access token: {then}"))
            },
            Quota::from,
        ))
    }

    fn expiry(&self, snapshot: &Snapshot) -> Option<f64> {
        expiry_in(login_of(snapshot).as_ref())
    }

    fn grant(&self, snapshot: &Snapshot) -> Option<String> {
        let whole = || {
            snapshot
                .file(UNIFIED_FILE)
                .or(snapshot.file(KEYCHAIN_FILE))
                .map(str::to_owned)
        };
        token_field(login_of(snapshot).as_ref(), "refresh_token").or_else(whole)
    }

    fn renews_itself(&self, snapshot: &Snapshot) -> bool {
        snapshot.file(UNIFIED_FILE).is_some()
    }

    fn refreshes(&self) -> bool {
        true
    }

    fn refresh(&self, snapshot: &Snapshot) -> Renewal {
        let blob = snapshot
            .file(KEYCHAIN_FILE)
            .ok_or("no login is stored: log in to agy again and save")?;
        if unified_session() {
            return Err(
                "agy uses a unified login now, so a login of the older form is left as it is"
                    .into(),
            );
        }
        let renewed = |blob: String, already_live: bool| Renewed {
            snapshot: snapshot.with_file(KEYCHAIN_FILE, blob),
            already_live,
        };
        let failure = match renew(blob) {
            Ok(blob) => return Ok(renewed(blob, false)),
            Err(failure) => failure,
        };
        let refusals = ["invalid_client", "invalid_request", "unauthorized_client"];
        let refused = refusals.iter().any(|code| failure.contains(code));
        if !refused || env::filled("KYORA_AGY_OAUTH_CLIENT_SECRET").is_some() {
            return Err(failure);
        }
        match renew_through_agy(blob)? {
            Some(blob) => Ok(renewed(blob, true)),
            None => Err(format!(
                "{failure}; without agy's client secret only the live login renews, through agy: load this slot, then refresh"
            )),
        }
    }

    fn renewal_margin(&self) -> f64 {
        EXPIRY_DELTA_MS
    }

    fn writes_renewal(&self) -> bool {
        true
    }

    fn write_renewal(&self, renewed: &Snapshot) -> Result<()> {
        write_live(renewed)
    }
}
