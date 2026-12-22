use super::Provider;
use crate::env;
use crate::error::{Error, Kind, Result};
use crate::fsx::{self, PRIVATE_FILE, read_json, read_text, write_atomic};
use crate::identity::claude_identity;
use crate::json::{self, Object, Value, text};
use crate::keychain;
use crate::quota::{Quota, claude_usage, vendor_url};
use crate::renewal::{FOLLOWING, Renewal, Renewed, token_request};
use crate::types::{ProviderId, Snapshot, scrub};
use std::path::PathBuf;
use std::time::Duration;

const CREDENTIALS: &str = "credentials.json";
const ACCOUNT: &str = "account.json";
const ACCOUNT_KEY: &str = "oauthAccount";

/// Claude Code renews its access token once it is within this long of expiring
const RENEWAL_MARGIN_MS: f64 = 5.0 * 60.0 * 1000.0;

pub struct Claude;

pub fn claude_dir() -> PathBuf {
    match env::var("CLAUDE_CONFIG_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => env::join(env::home(), ".claude"),
    }
}

fn config_path() -> PathBuf {
    let dir = env::filled("CLAUDE_CONFIG_DIR").map_or_else(env::home, PathBuf::from);
    env::join(dir, ".claude.json")
}

fn credentials_path() -> PathBuf {
    env::join(claude_dir(), ".credentials.json")
}

fn write_keychain(credentials: &str) -> Result<()> {
    keychain::write(credentials, keychain::CLAUDE_SERVICE, &keychain::account())
}

/// swaps the account in .claude.json and nothing else, so projects and machine state survive a switch
fn write_account(mut config: Object, account: Option<&Value>) -> Result<()> {
    match account {
        Some(account) => {
            config.insert(ACCOUNT_KEY.into(), account.clone());
        }
        None => {
            config.shift_remove(ACCOUNT_KEY);
        }
    }
    write_atomic(
        &config_path(),
        &format!("{}\n", json::pretty(&config)),
        None,
    )
}

fn oauth(snapshot: &Snapshot) -> Option<Object> {
    let credentials = snapshot.document(CREDENTIALS)?;
    credentials.get("claudeAiOauth")?.as_object().cloned()
}

/// trades a stored refresh token for a fresh access token, the same call the CLI makes when its own ages
/// out. The refresh token rotates, so the result must be kept
fn renew(credentials: &str) -> Result<String, String> {
    let mut parsed = json::parse_object(credentials)
        .ok_or("the stored login is unreadable: log in again and save")?;
    let mut oauth = parsed
        .get("claudeAiOauth")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let refresh = text(oauth.get("refreshToken"))
        .ok_or("no refresh token is stored: log in again and save")?;
    let scopes = oauth.get("scopes").and_then(Value::as_array);
    let scopes: Vec<&str> = scopes
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let client = env::var("KYORA_CLAUDE_CLIENT_ID");
    let url = vendor_url(
        "KYORA_CLAUDE_TOKEN_URL",
        "https://platform.claude.com/v1/oauth/token",
    );
    let body = json::json!({
        "grant_type": "refresh_token",
        "refresh_token": refresh,
        "client_id": client.as_deref().unwrap_or("9d1c250a-e61b-44d9-88ed-5944d1962f5e"),
        "scope": scopes.join(" "),
    });
    let request = FOLLOWING
        .post(url)
        .json(&body)
        .timeout(Duration::from_secs(30));
    let data = token_request(request)?;

    let access = data.get("access_token").filter(|token| token.is_string());
    let access = access.ok_or("the token server's answer had no access token")?;
    let now = env::now();
    let until = |key: &str| Some(Value::from(now + data.get(key)?.as_f64()? * 1000.0));
    let given = |key: &str| data.get(key).filter(|value| value.is_string()).cloned();
    let scopes = data.get("scope").and_then(Value::as_str);
    let next = [
        ("accessToken", Some(access.clone())),
        ("refreshToken", given("refresh_token")),
        ("expiresAt", until("expires_in")),
        ("refreshTokenExpiresAt", until("refresh_token_expires_in")),
        ("scopes", scopes.map(|scopes| scopes.split(' ').collect())),
    ];
    oauth.extend(json::object(next));
    parsed.insert("claudeAiOauth".into(), oauth.into());
    Ok(json::compact(&parsed))
}

/// npm installs before the native binary: `node <prefix>/bin/claude`, through its bin link, or
/// `node .../claude-code/cli.js`
fn runs_claude(arguments: &str) -> bool {
    arguments.split_whitespace().any(|argument| {
        let path = format!("/{argument}");
        [
            "/bin/claude",
            "/.bin/claude",
            "/@anthropic-ai/claude-code/cli.js",
        ]
        .iter()
        .any(|script| path.ends_with(script))
    })
}

impl Provider for Claude {
    fn id(&self) -> ProviderId {
        ProviderId::Claude
    }

    fn label(&self) -> &'static str {
        "Claude Code"
    }

    fn process_name(&self) -> &'static str {
        "claude(\\.exe)?"
    }

    fn node_script(&self) -> Option<fn(&str) -> bool> {
        Some(runs_claude)
    }

    fn login_hint(&self) -> &'static str {
        "run `claude` and use /login"
    }

    fn locations(&self) -> Vec<String> {
        let mut locations = vec![
            credentials_path().display().to_string(),
            config_path().display().to_string(),
        ];
        if keychain::supported() {
            let (service, account) = (keychain::CLAUDE_SERVICE, keychain::account());
            locations.insert(0, format!("macOS keychain: {service} ({account})"));
        }
        locations
    }

    fn capture(&self) -> Result<Option<Snapshot>> {
        let mut credentials = None;
        if keychain::supported() {
            credentials = keychain::read(keychain::CLAUDE_SERVICE, &keychain::account())?;
        }
        if credentials.is_none() {
            credentials = read_text(&credentials_path())?;
        }
        let Some(credentials) = credentials else {
            return Ok(None);
        };
        let config = read_json(&config_path())?;
        let account = config.and_then(|config| config.get(ACCOUNT_KEY).cloned());
        let slice = json::object([(ACCOUNT_KEY, account)]);
        let files = [
            (CREDENTIALS, credentials),
            (ACCOUNT, format!("{}\n", json::pretty(&slice))),
        ];
        Ok(Some(Snapshot::new(
            self.id(),
            claude_identity(&slice),
            files,
        )))
    }

    fn forget(&self, _outgoing: &Snapshot) -> Result<()> {
        fsx::remove_file(&credentials_path())?;
        if keychain::supported() {
            keychain::delete(keychain::CLAUDE_SERVICE, &keychain::account())?;
        }
        match read_json(&config_path())? {
            Some(config) => write_account(config, None),
            None => Ok(()),
        }
    }

    fn restore(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>> {
        let credentials = snapshot
            .file(CREDENTIALS)
            .ok_or_else(|| Error::new("slot has no Claude credentials"))?;
        if keychain::supported() {
            write_keychain(credentials)?;
        }
        write_atomic(&credentials_path(), credentials, Some(PRIVATE_FILE))?;

        let account = json::parse_object(snapshot.file(ACCOUNT).unwrap_or("{}"))
            .ok_or_else(|| Error::new(format!("the slot's {ACCOUNT} is not valid JSON")))?;
        let config = read_json(&config_path())?.unwrap_or_default();
        write_account(config, account.get(ACCOUNT_KEY))?;
        Ok(None)
    }

    fn quota(&self, snapshot: &Snapshot, _slot: Option<&str>) -> Result<Quota> {
        let oauth = oauth(snapshot).unwrap_or_default();
        Ok(text(oauth.get("accessToken")).and_then(claude_usage).into())
    }

    fn expiry(&self, snapshot: &Snapshot) -> Option<f64> {
        oauth(snapshot)?.get("expiresAt")?.as_f64()
    }

    fn grant(&self, snapshot: &Snapshot) -> Option<String> {
        let oauth = oauth(snapshot)?;
        let secret = text(oauth.get("refreshToken")).or(text(oauth.get("accessToken")));
        secret.map(str::to_owned)
    }

    fn refreshes(&self) -> bool {
        true
    }

    fn refresh(&self, snapshot: &Snapshot) -> Renewal {
        let credentials = snapshot
            .file(CREDENTIALS)
            .ok_or("no credentials are stored: log in again and save")?;
        Ok(Renewed {
            snapshot: snapshot.with_file(CREDENTIALS, renew(credentials)?),
            already_live: false,
        })
    }

    fn renewal_margin(&self) -> f64 {
        RENEWAL_MARGIN_MS
    }

    fn writes_renewal(&self) -> bool {
        true
    }

    /// into the keychain and the file both, as a load writes them; the account in .claude.json is untouched
    fn write_renewal(&self, renewed: &Snapshot) -> Result<()> {
        let credentials = renewed
            .file(CREDENTIALS)
            .ok_or_else(|| Error::new("the renewal has no Claude credentials"))?;
        let path = credentials_path();
        let file = path.display();
        let keychain = keychain::supported();
        if keychain && let Err(error) = write_keychain(credentials) {
            let why = scrub(&error.message);
            let said = format!(
                "the keychain could not be written ({why}); it and {file} still hold the spent token"
            );
            return Err(Error::of(Kind::LiveWrite, said));
        }
        write_atomic(&path, credentials, Some(PRIVATE_FILE)).map_err(|error| {
            let why = scrub(&error.message);
            let said = if keychain {
                format!("the keychain holds the renewal, which Claude Code reads first, but {file} could not be written ({why}) and still holds the spent token")
            } else {
                format!("{file} could not be written ({why}) and still holds the spent token")
            };
            Error::of(Kind::LiveWrite, said)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::runs_claude;

    #[test]
    fn claude_is_known_by_its_script() {
        for arguments in [
            " /usr/local/bin/claude",
            " bin/claude -p hi",
            " /x/node_modules/.bin/claude",
            " --max-old-space-size=8192 /x/node_modules/@anthropic-ai/claude-code/cli.js",
        ] {
            assert!(runs_claude(arguments), "{arguments}");
        }
        for arguments in [
            " /x/bin/claude-code",
            " /x/.claude/server.js",
            " x@anthropic-ai/claude-code/cli.js",
            " mybin/claude",
        ] {
            assert!(!runs_claude(arguments), "{arguments}");
        }
    }
}
