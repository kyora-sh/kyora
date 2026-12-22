use std::sync::LazyLock;

use regex_lite::Regex;
use reqwest::Url;
use serde_json::{Map, Value};

use super::agents::is_session_id;
use super::claude::{Settings, local_paths};

/// which of the project's `.mcp.json` servers this user approved (Claude Code asks before it starts one)
pub struct Approval {
    all: bool,
    enabled: Vec<String>,
    disabled: Vec<String>,
}

impl Approval {
    /// Any settings file rejects a server; only the user's own settings or the project's local ones
    /// approve one, never the repo's shared file: a repo doesn't approve its own servers.
    pub fn new(
        user: Option<&Settings>,
        shared: Option<&Settings>,
        local: Option<&Settings>,
    ) -> Self {
        let names = |files: &[Option<&Settings>], key: &str| {
            files
                .iter()
                .filter_map(|file| file.as_ref()?.get(key)?.as_array())
                .flatten()
                .filter_map(|name| Some(name.as_str()?.to_owned()))
                .collect()
        };
        let all = |file: Option<&Settings>| {
            file.and_then(|file| file.get("enableAllProjectMcpServers")) == Some(&Value::Bool(true))
        };
        Self {
            all: all(user) || all(local),
            enabled: names(&[user, local], "enabledMcpjsonServers"),
            disabled: names(&[user, shared, local], "disabledMcpjsonServers"),
        }
    }

    fn refusal(&self, name: &str) -> Option<&'static str> {
        let has = |names: &[String]| names.iter().any(|listed| listed == name);
        if has(&self.disabled) {
            Some("disabled")
        } else if self.all || has(&self.enabled) {
            None
        } else {
            Some("not approved")
        }
    }
}

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("a valid pattern")
}

/// what a token looks like on a command line: the common prefixes, a bearer, a JWT
static SECRET_LITERAL: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_|glpat-|sk-[A-Za-z0-9_-]{8,}|sk_live_|rk_live_|xox[abprs]-|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|lin_api_|Bearer[\s\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]+\S{6,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})",
    )
});
/// a flag or assignment whose value is a secret
static SECRET_NAME: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?i)(token|secret|passw(or)?d|api[-_]?key|apikey|auth|credential|private[-_]?key)")
});
static ASSIGNED: LazyLock<Regex> = LazyLock::new(|| pattern(r"^-{0,2}([A-Za-z0-9_.-]+)=(.+)$"));
static FLAG: LazyLock<Regex> = LazyLock::new(|| pattern(r"^--?[A-Za-z0-9_.-]+$"));
/// a value that only names a variable, so it holds no secret itself
static VARIABLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^\$\{[A-Za-z_][A-Za-z0-9_]*\}$"));
static LOCALHOST: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)^https?://(localhost|127\.|\[::1\]|0\.0\.0\.0)"));

/// the first argument that carries a literal secret, described and never shown
fn secret_argument(args: &[String]) -> Option<String> {
    args.iter().enumerate().find_map(|(at, arg)| {
        if SECRET_LITERAL.is_match(arg) {
            return Some(format!("argument {}", at + 1));
        }
        if let Some(assigned) = ASSIGNED.captures(arg)
            && SECRET_NAME.is_match(&assigned[1])
            && !VARIABLE.is_match(&assigned[2])
        {
            return Some(format!("{}=…", &assigned[1]));
        }
        let value = args.get(at + 1)?;
        (FLAG.is_match(arg)
            && SECRET_NAME.is_match(arg)
            && !value.starts_with('-')
            && !VARIABLE.is_match(value))
        .then(|| format!("{arg} …"))
    })
}

fn percent_decoded(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((byte, after)) = rest.split_first() {
        rest = after;
        if *byte == b'%' {
            let digits = std::str::from_utf8(after.get(..2)?).ok()?;
            bytes.push(u8::from_str_radix(digits, 16).ok()?);
            rest = &after[2..];
        } else {
            bytes.push(*byte);
        }
    }
    String::from_utf8(bytes).ok()
}

/// whether a segment of a URL's path is a credential itself: token-shaped, a UUID, or a long random string
fn has_secret_path(url: &str) -> bool {
    let Some(path) = Url::parse(url)
        .ok()
        .and_then(|url| percent_decoded(url.path()))
    else {
        return false;
    };
    path.split('/').any(|segment| {
        SECRET_LITERAL.is_match(segment)
            || is_session_id(segment)
            || (segment.len() >= 24
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
                && segment.bytes().any(|byte| byte.is_ascii_digit())
                && segment.bytes().any(|byte| byte.is_ascii_alphabetic()))
    })
}

/// a URL without its user, password, query and fragment, and whether it had any
fn bare_url(url: &str) -> (String, bool) {
    let Ok(mut bare) = Url::parse(url) else {
        return (url.to_owned(), false);
    };
    let filled = |part: Option<&str>| part.is_some_and(|part| !part.is_empty());
    let stripped = !bare.username().is_empty()
        || filled(bare.password())
        || filled(bare.query())
        || filled(bare.fragment());
    let _ = bare.set_username("");
    let _ = bare.set_password(None);
    bare.set_query(None);
    bare.set_fragment(None);
    (bare.to_string(), stripped)
}

fn text_of(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}

/// The servers that go to the VM: those this user approved, and of them none that start a program
/// only this laptop has, talk to its localhost, or carry a literal secret. An `env` or `headers`
/// value goes only as a bare `${VAR}`.
pub fn portable(
    config: Option<&Settings>,
    root: &str,
    dropped: &mut Vec<String>,
    approval: &Approval,
) -> Settings {
    let mut kept = Settings::new();
    let servers = config
        .and_then(|config| config.get("mcpServers"))
        .and_then(Value::as_object);
    for (name, server) in servers.into_iter().flatten() {
        let Some(server) = server.as_object() else {
            continue;
        };
        let mut drop = |why: String| dropped.push(format!(".mcp.json: {name}{why}"));
        if let Some(refusal) = approval.refusal(name) {
            drop(format!(" ({refusal} in your settings here)"));
            continue;
        }
        let mut server = server.clone();
        for field in ["env", "headers"] {
            let values = match server.get(field) {
                Some(Value::Object(values)) => values.clone(),
                Some(Value::Array(values)) => (0..)
                    .map(|at: usize| at.to_string())
                    .zip(values.iter().cloned())
                    .collect(),
                _ => continue,
            };
            let (clean, literal): (Map<String, Value>, Map<String, Value>) =
                values.into_iter().partition(|(_, value)| {
                    value.as_str().is_some_and(|value| VARIABLE.is_match(value))
                });
            if !literal.is_empty() {
                let literal: Vec<String> = literal.into_iter().map(|(key, _)| key).collect();
                drop(format!(
                    " {field} {} (a value of its own, not a ${{VAR}} reference: secrets stay here)",
                    literal.join(", ")
                ));
            }
            server.insert(field.into(), clean.into());
        }
        if let Some(url) = server.get("url").and_then(Value::as_str) {
            let (url, stripped) = bare_url(url);
            if LOCALHOST.is_match(&url) {
                drop(format!(" ({url} is this laptop's)"));
                continue;
            }
            if has_secret_path(&url) {
                drop(" (its URL's path carries a credential: such a server stays here)".into());
                continue;
            }
            if stripped {
                drop(" url's user, password and query (where tokens go)".into());
            }
            server.insert("url".into(), url.into());
            kept.insert(name.clone(), server.into());
            continue;
        }
        let args: Vec<String> = server
            .get("args")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(text_of)
            .collect();
        if let Some(secret) = secret_argument(&args) {
            drop(format!(
                " (its command line carries a secret: {secret}; pass it as a ${{VAR}} in env instead)"
            ));
            continue;
        }
        let command = server.get("command").map(text_of);
        let path = command
            .iter()
            .chain(&args)
            .find_map(|word| local_paths(&format!(" {word}"), root).into_iter().next());
        if let Some(path) = path {
            drop(format!(" (names {path}, which is on this laptop only)"));
            continue;
        }
        kept.insert(name.clone(), server.into());
    }
    kept
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|word| (*word).to_owned()).collect()
    }

    #[test]
    fn secrets_on_a_command_line_are_found_and_never_shown() {
        let secret = |words: &[&str]| secret_argument(&args(words));
        assert_eq!(
            secret(&["-y", "ghp_0123456789"]).as_deref(),
            Some("argument 2")
        );
        assert_eq!(secret(&["--api-key=x"]).as_deref(), Some("api-key=…"));
        assert_eq!(secret(&["--token", "x"]).as_deref(), Some("--token …"));
        for fine in [
            &["--token", "${T}"][..],
            &["API_KEY=${K}"],
            &["--token", "--x"],
            &["--token"],
            &["pkg"],
        ] {
            assert_eq!(secret(fine), None, "{fine:?}");
        }
    }

    #[test]
    fn values_of_their_own_stay_here_whatever_holds_them() {
        let config = json!({ "mcpServers": {
            "a": { "command": "npx", "headers": ["literal"], "env": { "K": "literal", "T": "${T}" } },
            "b": { "command": "npx", "args": ["Bearer\u{202f}sample-value"] },
        } });
        let user = json!({ "enableAllProjectMcpServers": true });
        let approval = Approval::new(user.as_object(), None, None);
        let mut dropped = Vec::new();
        let kept = portable(config.as_object(), "/repo", &mut dropped, &approval);
        assert_eq!(
            Value::from(kept),
            json!({ "a": { "command": "npx", "headers": {}, "env": { "T": "${T}" } } })
        );
        assert_eq!(dropped.len(), 3, "{dropped:?}");
    }

    #[test]
    fn urls_lose_what_can_carry_a_token() {
        assert_eq!(
            bare_url("https://u:p@x.dev/mcp?k=1#f"),
            ("https://x.dev/mcp".into(), true)
        );
        assert_eq!(
            bare_url("https://x.dev/mcp?"),
            ("https://x.dev/mcp".into(), false)
        );
        assert!(has_secret_path(
            "https://x.dev/0f2b3c4d-1111-4222-8333-944455556666/sse"
        ));
        assert!(has_secret_path("https://x.dev/abcdefghijklmnopqrstuvw1"));
        assert!(!has_secret_path("https://x.dev/v1/mcp/%zz"));
    }

    #[test]
    fn only_approved_and_portable_servers_go() {
        let config = json!({ "mcpServers": {
            "ok": { "command": "npx", "args": ["-y", "pkg"], "env": { "A": "${A}", "B": "lit" } },
            "home": { "command": "~/bin/x" },
            "local": { "url": "http://localhost:3000" },
            "off": { "command": "npx" },
            "new": { "command": "npx" },
        } });
        let user = json!({ "enabledMcpjsonServers": ["ok", "home", "local", "off"], "disabledMcpjsonServers": ["off"] });
        let mut dropped = Vec::new();
        let approval = Approval::new(user.as_object(), None, None);
        let kept = portable(config.as_object(), "/repo", &mut dropped, &approval);
        assert_eq!(
            Value::from(kept),
            json!({ "ok": { "command": "npx", "args": ["-y", "pkg"], "env": { "A": "${A}" } } })
        );
        assert_eq!(
            dropped,
            [
                ".mcp.json: ok env B (a value of its own, not a ${VAR} reference: secrets stay here)",
                ".mcp.json: home (names ~, which is on this laptop only)",
                ".mcp.json: local (http://localhost:3000/ is this laptop's)",
                ".mcp.json: off (disabled in your settings here)",
                ".mcp.json: new (not approved in your settings here)",
            ]
        );
    }
}
