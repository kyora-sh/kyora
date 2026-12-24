use crate::Problem;
use kyora::{
    CallOptions, CancellationToken, ClientOptions, Headers, Retry, RetryOptions, bindings::Limits,
};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, value::RawValue};
use std::{collections::BTreeMap, time::Duration};
use tokio::time::Instant;

pub(crate) fn read<'a, T: Deserialize<'a>>(what: &str, json: &'a [u8]) -> Result<T, Problem> {
    serde_json::from_slice(json).map_err(|error| {
        // the error itself could quote a token
        let (line, column) = (error.line(), error.column());
        Problem::internal(&format!("invalid {what} at {line}:{column}"))
    })
}

fn millis(ms: f64) -> Duration {
    Duration::try_from_secs_f64(ms.max(0.0) / 1000.0).unwrap_or(Duration::MAX)
}

fn duration<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Duration>, D::Error> {
    Ok(Option::<f64>::deserialize(d)?.map(millis))
}

/// null is no limit, and not the default one
fn limit<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Duration>, D::Error> {
    Ok(Some(duration(d)?.unwrap_or(Duration::MAX)))
}

/// null is a value too
fn raw<'de: 'a, 'a, D: Deserializer<'de>>(d: D) -> Result<Option<&'a RawValue>, D::Error> {
    <&RawValue>::deserialize(d).map(Some)
}

/// `false` for one try only
#[derive(Deserialize)]
#[serde(untagged)]
enum Tries {
    Off(bool),
    Set(Policy),
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Policy {
    max_attempts: Option<u32>,
    #[serde(deserialize_with = "duration")]
    base_delay_ms: Option<Duration>,
    #[serde(deserialize_with = "duration")]
    max_delay_ms: Option<Duration>,
    #[serde(deserialize_with = "duration")]
    max_retry_after_ms: Option<Duration>,
}

impl Policy {
    fn options(&self) -> RetryOptions {
        RetryOptions {
            max_attempts: self.max_attempts,
            base_delay: self.base_delay_ms,
            max_delay: self.max_delay_ms,
            max_retry_after: self.max_retry_after_ms,
        }
    }
}

/// what every method takes
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Options {
    #[serde(deserialize_with = "limit")]
    timeout_ms: Option<Duration>,
    /// an absolute end, counted from the start of the call
    #[serde(deserialize_with = "duration")]
    ends_in_ms: Option<Duration>,
    retry: Option<Tries>,
    headers: Headers,
}

impl Options {
    pub(crate) fn call(self, cancel: CancellationToken) -> CallOptions {
        CallOptions {
            timeout: self.timeout_ms,
            deadline: self.ends_in_ms.and_then(|d| Instant::now().checked_add(d)),
            cancel,
            retry: match self.retry {
                Some(Tries::Off(false)) => Some(RetryOptions::DISABLED),
                Some(Tries::Set(policy)) => Some(policy.options()),
                _ => None,
            },
            headers: self.headers,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request<'a> {
    pub operation: String,
    #[serde(default)]
    pub path: BTreeMap<String, Value>,
    #[serde(default)]
    pub query: BTreeMap<String, Value>,
    pub content_type: Option<String>,
    #[serde(default, borrow, deserialize_with = "raw")]
    pub body: Option<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Create<'a> {
    #[serde(borrow)]
    pub body: &'a RawValue,
    /// the wait in the body
    pub seconds: Option<i64>,
}

#[derive(Deserialize)]
pub(crate) struct Snapshot<'a> {
    pub sandbox: String,
    #[serde(borrow)]
    pub body: &'a RawValue,
}

#[derive(Deserialize)]
pub(crate) struct Seen<'a> {
    pub id: String,
    pub status: String,
    #[serde(borrow)]
    pub body: &'a RawValue,
}

/// a sandbox by its id, or as it was last seen
#[derive(Deserialize)]
pub(crate) struct Wait<'a> {
    pub id: Option<String>,
    #[serde(borrow)]
    pub seen: Option<Seen<'a>>,
}

/// of a create, a restore, a snapshot and a wait
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Waiting {
    #[serde(default, deserialize_with = "duration")]
    pub interval_ms: Option<Duration>,
    pub idempotency_key: Option<String>,
    pub wait: Option<bool>,
    /// whether the host wants to hear of the progress
    #[serde(default)]
    pub report: bool,
}

#[derive(Deserialize)]
pub(crate) struct Run<'a> {
    #[serde(borrow)]
    pub body: &'a RawValue,
    pub key: String,
    /// the bytes of its stdin
    #[serde(default)]
    pub stdin: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Exec<'a> {
    pub sandbox: String,
    #[serde(borrow)]
    pub run: Option<Run<'a>>,
    /// the id of a command that runs already
    pub attach: Option<String>,
    pub from: Option<kyora::Offsets>,
    pub max_output_bytes: Option<usize>,
    #[serde(default, deserialize_with = "duration")]
    pub reattach_window_ms: Option<Duration>,
    #[serde(default, deserialize_with = "duration")]
    pub idle_ms: Option<Duration>,
    pub cancel_on_abort: Option<bool>,
    /// Whether the host wants the output as it comes: "handed" counts a chunk in an error's offsets
    /// once the host has it, "taken" only once the host is done with it.
    pub output: Option<Counts>,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Counts {
    Handed,
    Taken,
}

/// into a sandbox, or to a key of a bucket
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Upload {
    pub sandbox: Option<String>,
    pub dest: Option<String>,
    pub bucket: Option<String>,
    pub key: Option<String>,
    pub content_type: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct Download {
    pub sandbox: String,
    pub paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Config {
    pub base_url: String,
    pub token: Option<String>,
    pub user_agent: String,
    #[serde(deserialize_with = "limit")]
    pub timeout_ms: Option<Duration>,
    /// false: no call is tried again
    #[serde(default)]
    retry: Option<Tries>,
    /// Its URL, credentials included. Without it there is none: the environment is not looked at.
    pub proxy: Option<String>,
    /// false: only the roots given with the session are trusted
    #[serde(default = "yes")]
    pub built_in_roots: bool,
    /// The sessions of a process with the same proxy and the same roots share their connections, which
    /// outlive them.
    #[serde(default)]
    pub shared: bool,
    /// The host has another way to send a call. One ends at once with the reason "fallback" at a
    /// certificate that isn't trusted, or when there is no version or cipher in common with the server,
    /// as long as nothing of it can have been sent. An answer in an encoding that is not decoded here
    /// is an error with the reason "encoded". Without this its bytes come with their header.
    #[serde(default)]
    pub fallback: bool,
    /// without it only the call's own time limits a connect
    #[serde(default, deserialize_with = "duration")]
    pub connect_ms: Option<Duration>,
    /// the host sends the requests
    #[serde(default)]
    pub fetch: bool,
    #[serde(default)]
    limits: Caps,
}

fn yes() -> bool {
    true
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Caps {
    single_upload: Option<usize>,
    #[serde(deserialize_with = "duration")]
    exec_start_ms: Option<Duration>,
    #[serde(deserialize_with = "duration")]
    exec_attach_ms: Option<Duration>,
    #[serde(deserialize_with = "duration")]
    exec_delay_ms: Option<Duration>,
    #[serde(deserialize_with = "duration")]
    error_body_ms: Option<Duration>,
    #[serde(deserialize_with = "duration")]
    cleanup_ms: Option<Duration>,
    #[serde(deserialize_with = "duration")]
    sandbox_delete_ms: Option<Duration>,
}

impl Config {
    pub(crate) fn client(&self) -> ClientOptions {
        let retry = match &self.retry {
            Some(Tries::Off(false)) => None,
            Some(Tries::Set(policy)) => Some(policy.options().apply(Retry::default())),
            _ => Some(Retry::default()),
        };
        ClientOptions {
            base_url: self.base_url.clone(),
            token: self.token.clone(),
            region: None,
            user_agent: self.user_agent.clone(),
            timeout: self.timeout_ms.unwrap_or(Duration::MAX),
            retry,
        }
    }

    /// deleting a sandbox that nobody got may take longer here than in the Rust SDK
    pub(crate) fn limits(&self) -> Limits {
        let (caps, base) = (&self.limits, Limits::default());
        Limits {
            single_upload: caps.single_upload.unwrap_or(base.single_upload),
            exec_start: caps.exec_start_ms.unwrap_or(base.exec_start),
            exec_attach: caps.exec_attach_ms.unwrap_or(base.exec_attach),
            exec_delay: caps.exec_delay_ms.unwrap_or(base.exec_delay),
            error_body: caps.error_body_ms.unwrap_or(base.error_body),
            cleanup: caps.cleanup_ms.unwrap_or(base.cleanup),
            sandbox_delete: caps.sandbox_delete_ms.unwrap_or(Duration::from_secs(30)),
            redacted: "[token]",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(json: &str) -> CallOptions {
        let options: Options = read("options", json.as_bytes()).unwrap();
        options.call(CancellationToken::new())
    }

    #[test]
    fn null_is_no_limit_and_nothing_is_the_clients_own() {
        assert_eq!(call("{}").timeout, None);
        assert_eq!(call(r#"{"timeoutMs":null}"#).timeout, Some(Duration::MAX));
        let short = Duration::from_micros(1500);
        assert_eq!(call(r#"{"timeoutMs":1.5}"#).timeout, Some(short));
        for ms in ["0", "-1"] {
            let options = call(&format!(r#"{{"timeoutMs":{ms},"endsInMs":{ms}}}"#));
            assert_eq!(options.timeout, Some(Duration::ZERO));
            assert!(options.deadline.unwrap() <= Instant::now());
        }
        assert!(call(r#"{"endsInMs":1e300}"#).deadline.is_none());
        assert!(call(r#"{"retry":null}"#).retry.is_none());
        let once = call(r#"{"retry":false}"#).retry.unwrap();
        assert_eq!(once.max_attempts, RetryOptions::DISABLED.max_attempts);
        let some = call(r#"{"retry":{"maxDelayMs":7}}"#).retry.unwrap();
        assert_eq!(some.max_delay, Some(Duration::from_millis(7)));
        assert_eq!(some.max_attempts, None);
    }

    #[test]
    fn a_sandbox_nobody_got_has_30_seconds_to_go() {
        let config = r#"{"baseUrl":"","userAgent":"","timeoutMs":null,"limits":{"execIdleMs":1}}"#;
        assert!(read::<Config>("config", config.as_bytes()).is_err());
        let config: Config = read(
            "config",
            config.replace("execIdleMs", "cleanupMs").as_bytes(),
        )
        .unwrap();
        assert_eq!(config.client().timeout, Duration::MAX);
        let limits = config.limits();
        assert_eq!(limits.sandbox_delete, Duration::from_secs(30));
        assert_eq!(limits.cleanup, Duration::from_millis(1));
        assert_eq!(limits.exec_start, Limits::default().exec_start);
    }
}
