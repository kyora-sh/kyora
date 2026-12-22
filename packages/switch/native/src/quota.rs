use crate::date;
use crate::env;
use crate::json::{self, Object, Value, text};
use crate::providers::muse::PORTAL;
use crate::renewal::DIRECT;
use crate::tokens::whole;
use crate::types::{Identity, scrub_for};
use crate::web_session::Session;
use reqwest::Url;
use std::collections::HashSet;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    pub label: String,
    pub used: f64,
    pub resets_at: Option<f64>,
    pub active: Option<bool>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LiveUsage {
    pub remaining: f64,
    pub detail: String,
    pub windows: Vec<Window>,
    /// the subscription tier the windows belong to, when the vendor names it
    pub plan: Option<String>,
}

/// a login's quota, why there is none, or nothing to say about it
#[derive(Clone, Debug, PartialEq)]
pub enum Quota {
    Left(LiveUsage),
    Unavailable(String),
    None,
}

impl From<Option<LiveUsage>> for Quota {
    fn from(usage: Option<LiveUsage>) -> Self {
        usage.map_or(Self::None, Self::Left)
    }
}

impl LiveUsage {
    /// without the account it belongs to, in private mode
    pub fn scrubbed(mut self, identity: &Identity) -> Self {
        let scrub = |text: &str| scrub_for(text, Some(identity));
        self.detail = scrub(&self.detail);
        self.plan = self.plan.as_deref().map(scrub);
        for window in &mut self.windows {
            window.label = scrub(&window.label);
        }
        self
    }

    pub fn json(&self) -> Value {
        let windows = self.windows.iter().map(|window| {
            Value::Object(json::object([
                ("label", Some(window.label.as_str().into())),
                ("usedPct", Some(window.used.into())),
                ("resetsAt", window.resets_at.map(Value::from)),
                ("active", window.active.map(Value::from)),
            ]))
        });
        Value::Object(json::object([
            ("remainingPct", Some(self.remaining.into())),
            ("detail", Some(self.detail.as_str().into())),
            ("windows", Some(windows.collect())),
            ("plan", self.plan.as_deref().map(Value::from)),
        ]))
    }
}

/// `Math.round`
pub fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// a test override of a vendor's address: only a loopback one counts
pub fn vendor_url(name: &str, vendor: &str) -> String {
    let own = env::filled(name).filter(|value| {
        Url::parse(value).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        })
    });
    own.unwrap_or_else(|| vendor.into())
}

/// a vendor's JSON answer, or None for any other: a quota that can't be read is not an error
pub fn probe(url: &str, headers: &[(&str, &str)]) -> Option<Value> {
    let mut request = DIRECT.get(url).timeout(Duration::from_secs(5));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = request.send().ok()?;
    if !response.status().is_success() {
        return None;
    }
    json::parse(&response.text().ok()?)
}

pub fn summarize(windows: Vec<Window>) -> Option<LiveUsage> {
    let worst = windows.iter().map(|window| window.used).reduce(f64::max)?;
    let used = |window: &Window| format!("{} {}% used", window.label, json::number(window.used));
    Some(LiveUsage {
        remaining: round(100.0 - worst).max(0.0),
        detail: windows.iter().map(used).collect::<Vec<_>>().join(" · "),
        windows,
        plan: None,
    })
}

pub fn timestamp(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => {
            let at = number.as_f64()?;
            Some(if at > 1e11 { at } else { at * 1000.0 })
        }
        Value::String(text) => date::parse(text),
        _ => None,
    }
}

/// a window's length, as its label
pub fn window_label(seconds: Option<&Value>) -> String {
    let Some(seconds) = seconds
        .and_then(Value::as_f64)
        .filter(|seconds| *seconds > 0.0)
    else {
        return "window".into();
    };
    let hours = round(seconds / 3600.0);
    if hours < 24.0 {
        format!("{hours}h")
    } else {
        format!("{}d", round(hours / 24.0))
    }
}

pub fn claude_usage(token: &str) -> Option<LiveUsage> {
    let url = vendor_url(
        "KYORA_CLAUDE_USAGE_URL",
        "https://api.anthropic.com/api/oauth/usage",
    );
    let payload = probe(
        &url,
        &[
            ("authorization", &format!("Bearer {token}")),
            ("anthropic-beta", "oauth-2025-04-20"),
        ],
    )?;
    parse_claude(&payload)
}

/// `limits` covers the session, weekly and per-model windows; the older top-level keys are the fallback
fn parse_claude(payload: &Value) -> Option<LiveUsage> {
    let limits = payload.get("limits").and_then(Value::as_array);
    let windows: Vec<Window> = limits
        .into_iter()
        .flatten()
        .filter_map(claude_limit)
        .collect();
    if !windows.is_empty() {
        return summarize(windows);
    }
    let legacy = [("five_hour", "5h"), ("seven_day", "7d")];
    let windows = legacy.into_iter().filter_map(|(key, label)| {
        let window = payload.get(key)?.as_object()?;
        Some(Window {
            label: label.into(),
            used: round(utilization(window)?),
            resets_at: timestamp(window.get("resets_at")),
            active: None,
        })
    });
    summarize(windows.collect())
}

fn claude_limit(limit: &Value) -> Option<Window> {
    let used = round(limit.get("percent")?.as_f64()?);
    let kind = limit.get("kind").and_then(Value::as_str).unwrap_or("limit");
    let name = limit
        .pointer("/scope/model/display_name")
        .and_then(Value::as_str);
    let label = match (kind, name.filter(|name| !name.is_empty())) {
        ("session", _) => "session".into(),
        ("weekly_all", _) => "weekly".into(),
        ("weekly_scoped", Some(name)) => format!("weekly {name}"),
        ("weekly_scoped", None) => "weekly scoped".into(),
        (kind, Some(name)) => format!("{kind} {name}"),
        (kind, None) => kind.into(),
    };
    Some(Window {
        label,
        used,
        resets_at: timestamp(limit.get("resets_at")),
        active: Some(limit.get("is_active") == Some(&Value::Bool(true))),
    })
}

/// a percentage under any name; a share below 1 is a fraction
fn utilization(window: &Object) -> Option<f64> {
    window.iter().find_map(|(key, value)| {
        let value = value.as_f64()?;
        let key = key.to_lowercase();
        let named = ["util", "percent", "pct"]
            .iter()
            .any(|part| key.contains(part));
        named.then_some(if value < 1.0 { value * 100.0 } else { value })
    })
}

/// the ChatGPT access token and account id of a Codex auth.json
pub fn codex_credentials(auth: &str) -> Option<(String, String)> {
    let auth = json::parse(auth)?;
    let field = |key: &str| Some(auth.get("tokens")?.get(key)?.as_str()?.to_owned());
    Some((field("access_token")?, field("account_id")?))
}

pub fn codex_usage(token: &str, account: &str) -> Option<LiveUsage> {
    let url = vendor_url(
        "KYORA_CODEX_USAGE_URL",
        "https://chatgpt.com/backend-api/wham/usage",
    );
    let payload = probe(
        &url,
        &[
            ("authorization", &format!("Bearer {token}")),
            ("chatgpt-account-id", account),
            ("accept", "application/json"),
        ],
    )?;
    let mut windows = codex_windows(payload.get("rate_limit"), "");
    let extra = payload
        .get("additional_rate_limits")
        .and_then(Value::as_array);
    for entry in extra.into_iter().flatten() {
        let name = entry.get("limit_name").and_then(Value::as_str);
        let prefix = name.map_or_else(String::new, |name| format!("{name} "));
        windows.extend(codex_windows(entry.get("rate_limit"), &prefix));
    }
    summarize(windows)
}

/// every token a ChatGPT account ever used in Codex, as Codex reports it
pub fn codex_lifetime(token: &str, account: &str) -> Option<i64> {
    let url = vendor_url(
        "KYORA_CODEX_TOKENS_URL",
        "https://chatgpt.com/backend-api/wham/profiles/me",
    );
    let bearer = format!("Bearer {token}");
    let headers = [
        ("authorization", bearer.as_str()),
        ("chatgpt-account-id", account),
        ("user-agent", "codex-cli"),
        ("accept", "application/json"),
    ];
    whole(
        probe(&url, &headers)?
            .get("stats")?
            .get("lifetime_tokens")?,
    )
}

fn codex_windows(limit: Option<&Value>, prefix: &str) -> Vec<Window> {
    let window = |key: &str| {
        let entry = limit?.get(key)?;
        Some(Window {
            label: format!(
                "{prefix}{}",
                window_label(entry.get("limit_window_seconds"))
            ),
            used: round(entry.get("used_percent")?.as_f64()?),
            resets_at: timestamp(entry.get("reset_at")),
            active: None,
        })
    };
    ["primary_window", "secondary_window"]
        .into_iter()
        .filter_map(window)
        .collect()
}

/// what is left on a Go key's five-hour, weekly and monthly windows
pub fn opencode_usage(key: &str) -> Option<LiveUsage> {
    let url = vendor_url(
        "KYORA_OPENCODE_USAGE_URL",
        "https://opencode.ai/zen/go/v1/usage",
    );
    let payload = probe(
        &url,
        &[
            ("authorization", &format!("Bearer {key}")),
            ("accept", "application/json"),
            ("user-agent", "kyora-usage"),
        ],
    )?;
    let usage = payload.get("usage")?;
    let windows = [
        ("rolling", "5h"),
        ("weekly", "weekly"),
        ("monthly", "monthly"),
    ];
    let windows = windows.into_iter().filter_map(|(key, label)| {
        let entry = usage.get(key)?;
        let percent = entry.get("percent")?.as_f64()?;
        let limited = text(entry.get("status")) == Some("rate-limited");
        Some(Window {
            label: label.into(),
            used: if limited {
                100.0
            } else {
                round(percent).clamp(0.0, 100.0)
            },
            resets_at: timestamp(entry.get("resetsAt")),
            active: None,
        })
    });
    summarize(windows.collect())
}

/// an amount in cents; proto3 JSON leaves a zero out, so $0 arrives as {}
fn cents(value: Option<&Value>) -> Option<f64> {
    match value?.as_object()?.get("val") {
        None | Some(Value::Null) => Some(0.0),
        Some(cents) => cents.as_f64(),
    }
}

/// the share of the included credits used in the current period, else the older monthly spend of a limit. A period with
/// no percentage is one with nothing used yet
fn parse_grok(payload: &Value) -> Option<LiveUsage> {
    let config = payload.get("config")?;
    let period = config.get("currentPeriod").and_then(Value::as_object);
    let limit = cents(config.get("monthlyLimit")).filter(|limit| *limit > 0.0);
    let spent = |limit| cents(config.get("used")).unwrap_or(0.0) / limit * 100.0;
    let share = config.get("creditUsagePercent").and_then(Value::as_f64);
    let used = share.or_else(|| limit.map(spent)).or(period.map(|_| 0.0))?;
    let label = period.map_or("monthly", |period| {
        let kind = text(period.get("type")).unwrap_or_default().to_uppercase();
        let labels = [("WEEK", "weekly"), ("MONTH", "monthly"), ("DAY", "daily")];
        let named = labels.into_iter().find(|(part, _)| kind.contains(part));
        named.map_or("period", |(_, label)| label)
    });
    let end = period
        .and_then(|period| period.get("end"))
        .filter(|end| !end.is_null());
    summarize(vec![Window {
        label: label.into(),
        used: round(used).clamp(0.0, 100.0),
        resets_at: timestamp(end.or(config.get("billingPeriodEnd"))),
        active: None,
    }])
}

/// what is left of a Grok Build login's included credits: the call its `/usage` makes, headers included
pub fn grok_usage(token: &str, user: &str) -> Option<LiveUsage> {
    let url = vendor_url(
        "KYORA_GROK_USAGE_URL",
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
    );
    let bearer = format!("Bearer {token}");
    let mut headers = vec![
        ("authorization", bearer.as_str()),
        ("x-xai-token-auth", "xai-grok-cli"),
        ("x-grok-client-version", "1.0.52"),
        ("x-grok-client-mode", "headless"),
        ("accept", "application/json"),
    ];
    if !user.is_empty() {
        headers.push(("x-userid", user));
    }
    parse_grok(&probe(&url, &headers)?)
}

/// a vendor refused the login itself
pub struct Refused;

/// what a request to dev.meta.ai signs in with
pub enum MuseAuth<'a> {
    Token(&'a str),
    Browser(&'a Session),
}

fn muse_portal(path: &str, auth: &MuseAuth) -> Result<Option<Value>, Refused> {
    let base = vendor_url("KYORA_MUSE_USAGE_URL", PORTAL.origin);
    let Ok(url) = Url::parse(&base).and_then(|base| base.join(path)) else {
        return Ok(None);
    };
    let headers = match auth {
        MuseAuth::Token(token) => vec![("authorization", format!("Bearer {token}"))],
        MuseAuth::Browser(session) => session.headers(&PORTAL, path),
    };
    let mut request = DIRECT.get(url).timeout(Duration::from_secs(5));
    for (name, value) in headers {
        request = request.header(name, value);
    }
    let Ok(response) = request.header("accept", "application/json").send() else {
        return Ok(None);
    };
    match response.status().as_u16() {
        401 | 403 => Err(Refused),
        200..300 => Ok(response.text().ok().and_then(|text| json::parse(&text))),
        _ => Ok(None),
    }
}

/// the ids of the teams a Muse login belongs to
pub fn muse_teams(auth: &MuseAuth) -> Result<Option<Vec<String>>, Refused> {
    let listing = muse_portal("/api/portal/teams", auth)?;
    let teams = listing
        .as_ref()
        .and_then(|listing| listing.get("teams")?.as_array());
    let id = |team: &Value| text(team.get("team_id")).map(str::to_owned);
    Ok(teams.map(|teams| teams.iter().filter_map(id).collect()))
}

/// where the portal keeps what is left of a team's subscription
pub fn muse_quota_path(team: &str) -> String {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte);
    let encoded = team.bytes().map(|byte| {
        if plain(byte) {
            char::from(byte).to_string()
        } else {
            format!("%{byte:02X}")
        }
    });
    format!(
        "/api/portal/teams/{}/subscription-quota",
        encoded.collect::<String>()
    )
}

pub fn muse_usage(auth: &MuseAuth, team: &str) -> Result<Option<LiveUsage>, Refused> {
    let payload = muse_portal(&muse_quota_path(team), auth)?;
    Ok(payload.as_ref().and_then(parse_muse))
}

/// a rolling window and a weekly one, each an amount used of a limit in decimal strings, and the tier's name
fn parse_muse(payload: &Value) -> Option<LiveUsage> {
    let quota = payload.get("subscription_quota")?;
    let amount = |key: &str| match quota.get(key)? {
        Value::String(text) => text
            .trim()
            .parse()
            .ok()
            .filter(|amount: &f64| amount.is_finite()),
        value => value.as_f64(),
    };
    let window = |name: &str, label: String| {
        let limit = amount(&format!("{name}_weighted_limit")).filter(|limit| *limit > 0.0)?;
        Some(Window {
            label,
            used: round(amount(&format!("{name}_weighted_used"))? / limit * 100.0).max(0.0),
            resets_at: timestamp(quota.get(format!("{name}_resets_at"))),
            active: None,
        })
    };
    let rolling = window("window", window_label(quota.get("window_duration_secs")));
    let windows = [rolling, window("weekly", "weekly".into())];
    let usage = summarize(windows.into_iter().flatten().collect())?;
    let plan = text(quota.get("tier")).map(str::to_owned);
    Some(LiveUsage { plan, ..usage })
}

/// a field under its camelCase or its snake_case name
fn either<'a>(bucket: &'a Value, camel: &str, snake: &str) -> Option<&'a Value> {
    let given = |key: &str| bucket.get(key).filter(|value| !value.is_null());
    given(camel).or_else(|| given(snake))
}

/// a bucket's share left; proto3 JSON leaves a zero out, so a bucket with a reset and no share is spent
fn agy_window(bucket: &Value, label: String) -> Option<Window> {
    if bucket.get("disabled") == Some(&Value::Bool(true)) {
        return None;
    }
    let resets_at = timestamp(either(bucket, "resetTime", "reset_time"));
    let left = either(bucket, "remainingFraction", "remaining_fraction").and_then(Value::as_f64);
    let left = left.or(resets_at.map(|_| 0.0))?;
    let used = round((1.0 - left) * 100.0).clamp(0.0, 100.0);
    Some(Window {
        label,
        used,
        resets_at,
        active: None,
    })
}

struct Bucket<'a> {
    bucket: &'a Value,
    label: String,
    /// what tells it from another bucket of the same label
    detail: Option<String>,
}

impl<'a> Bucket<'a> {
    fn new(bucket: &'a Value, group: Option<&str>) -> Self {
        let field = |key: &str| text(bucket.get(key));
        let names = [
            "displayName",
            "window",
            "modelId",
            "bucketId",
            "tokenType",
            "name",
        ];
        let name = names.into_iter().find_map(field).unwrap_or("quota");
        let details = [
            field("window").map(str::to_owned),
            field("tokenType").map(str::to_lowercase),
            field("bucketId").map(str::to_owned),
        ];
        let label = match group.filter(|group| *group != name) {
            Some(group) => format!("{group} {name}"),
            None => name.into(),
        };
        let detail = details.into_iter().flatten().find(|detail| detail != name);
        Self {
            bucket,
            label,
            detail,
        }
    }
}

/// Antigravity's quota: the summary agy's `/usage` shows (buckets, alone or in groups, each a share left and a reset),
/// else per model buckets, in the camelCase of the service or the snake_case agy prints
pub fn parse_agy(payload: &Value) -> Option<LiveUsage> {
    let list = |value: &'_ Value, key: &str| {
        value
            .get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let mut all: Vec<(Option<String>, Value)> = Vec::new();
    all.extend(
        list(payload, "buckets")
            .into_iter()
            .map(|bucket| (None, bucket)),
    );
    for group in list(payload, "groups") {
        let name = text(group.get("displayName"))
            .or(text(group.get("name")))
            .map(str::to_owned);
        all.extend(
            list(&group, "buckets")
                .into_iter()
                .map(|bucket| (name.clone(), bucket)),
        );
    }
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for (group, bucket) in all.iter().filter(|(_, bucket)| bucket.is_object()) {
        // the same bucket only when every field that names it matches: one model's REQUESTS and TOKENS buckets are two
        let names = ["bucketId", "displayName", "window", "modelId", "tokenType"];
        if seen.insert(json::compact(&(group, names.map(|name| bucket.get(name))))) {
            found.push(Bucket::new(bucket, group.as_deref()));
        }
    }
    let windows = found.iter().filter_map(|entry| {
        let shared = found
            .iter()
            .filter(|other| other.label == entry.label)
            .count()
            > 1;
        let label = match &entry.detail {
            Some(detail) if shared => format!("{} {detail}", entry.label),
            _ => entry.label.clone(),
        };
        agy_window(entry.bucket, label)
    });
    summarize(windows.collect())
}

/// KYORA_SWITCH_DEBUG=1 prints a call's path, status and the answer's field names, never a value
fn code_assist(path: &str, token: &str, body: &Value) -> Result<Option<Value>, Refused> {
    let base = vendor_url(
        "KYORA_AGY_USAGE_URL",
        "https://daily-cloudcode-pa.googleapis.com",
    );
    let url = format!("{}/v1internal:{path}", base.trim_end_matches('/'));
    let request = DIRECT
        .post(url)
        .bearer_auth(token)
        .header("accept", "application/json");
    let request = request
        .header("content-type", "application/json")
        .body(json::compact(body));
    let Ok(response) = request.timeout(Duration::from_secs(10)).send() else {
        return Ok(None);
    };
    let status = response.status();
    let answer = if status.is_success() {
        let Some(answer) = response.text().ok().and_then(|text| json::parse(&text)) else {
            return Ok(None);
        };
        Some(answer)
    } else {
        None
    };
    if env::debugging() {
        let fields = answer
            .as_ref()
            .and_then(Value::as_object)
            .filter(|answer| !answer.is_empty());
        let fields = fields.map_or_else(String::new, |answer| {
            let names: Vec<&str> = answer.keys().map(String::as_str).collect();
            format!(" ({})", names.join(","))
        });
        eprintln!("agy {path}: HTTP {}{fields}", status.as_u16());
    }
    if status.as_u16() == 401 {
        Err(Refused)
    } else {
        Ok(answer)
    }
}

/// what is left of an Antigravity login's quota, read only: its Code Assist project and tier, then that project's quota
pub fn agy_usage(token: &str) -> Result<Option<LiveUsage>, Refused> {
    let client = json::json!({ "metadata": {
        "ideType": "IDE_UNSPECIFIED", "platform": "PLATFORM_UNSPECIFIED", "pluginType": "GEMINI",
    } });
    let Some(info) = code_assist("loadCodeAssist", token, &client)? else {
        return Ok(None);
    };
    let named = info.get("cloudaicompanionProject");
    let Some(project) = text(named).or(text(named.and_then(|named| named.get("id")))) else {
        return Ok(None);
    };
    let tier = |key: &str| text(info.get(key)?.get("name")).map(str::to_owned);
    let plan = tier("paidTier").or_else(|| tier("currentTier"));
    for path in ["retrieveUserQuotaSummary", "retrieveUserQuota"] {
        let payload = code_assist(path, token, &json::json!({ "project": project }))?;
        if let Some(usage) = payload.as_ref().and_then(parse_agy) {
            return Ok(Some(LiveUsage { plan, ..usage }));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::json;

    #[test]
    fn claude_limits_come_before_the_older_windows() {
        let limits = json!({ "limits": [
            { "kind": "session", "percent": 12.5, "resets_at": 1_800_000_000, "is_active": true },
            { "kind": "weekly_scoped", "percent": 3, "scope": { "model": { "display_name": "Opus" } } },
            { "kind": "weekly_all" },
        ], "five_hour": { "utilization": 90 } });
        let usage = parse_claude(&limits).unwrap();
        assert_eq!(usage.detail, "session 13% used · weekly Opus 3% used");
        assert_eq!(usage.remaining, 87.0);
        assert_eq!(usage.windows[0].resets_at, Some(1_800_000_000_000.0));
        let older = json!({ "limits": [], "five_hour": { "utilization": 0.25 }, "seven_day": { "used_percent": 40 } });
        assert_eq!(
            parse_claude(&older).unwrap().detail,
            "5h 25% used · 7d 40% used"
        );
        assert_eq!(parse_claude(&json!({})), None);
    }
}
