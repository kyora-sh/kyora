use crate::date;
use crate::env;
use crate::json::{self, Object, Value, text};
use crate::renewal::DIRECT;
use crate::types::{Identity, scrub_for};
use reqwest::Url;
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
    #[expect(dead_code)]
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
