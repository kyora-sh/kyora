use super::config::{Config, PLATFORM_TOKEN_PREFIX, VMD_KEY_PREFIX, is_cloud, origin_of};
use super::output::{Error, Result};
use super::units::parse_time;
use kyora_switch::json::{self, compact, number, parse};
use reqwest::header::{HeaderMap, RETRY_AFTER};
use reqwest::{Body, Method, Response};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::io::ErrorKind;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// what answers at the URL: kyora cloud (many machines, a login) or one server of its own (an API key)
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Platform,
    Vmd,
}

pub const SHORT: Duration = Duration::from_secs(30);
pub const LONG: Duration = Duration::from_secs(120);

/// a safe call answered `do_reset` is asked again for this long at most
const RESET_DEADLINE: Duration = Duration::from_secs(15);
const RESET_TRIES: u32 = 4;
/// a Retry-After longer than this is not waited out
pub const RESET_MAX_WAIT: Duration = Duration::from_secs(10);

/// a request that failed: `status` is 0 when no answer came
#[derive(Clone, Debug, Default)]
pub struct ApiError {
    pub message: String,
    pub status: u16,
    pub code: Option<String>,
    pub retry_after_ms: Option<u64>,
    /// a 404's `ended`: why a sandbox that existed has ended
    pub ended: Option<String>,
    pub ended_cause: Option<String>,
    /// what the server said about asking again; Some(false): waiting won't help, whatever the status
    pub retryable: Option<bool>,
    /// the failed connection's errno name, as Node reports it
    pub transport: Option<&'static str>,
    /// an answer began and broke off
    pub partial: bool,
    pub body: Option<Value>,
}

impl ApiError {
    pub fn new(message: impl Into<String>, status: u16, code: Option<&str>) -> Self {
        Self {
            message: message.into(),
            status,
            code: code.map(str::to_owned),
            ..Self::default()
        }
    }

    pub fn is(&self, code: &str) -> bool {
        self.code.as_deref() == Some(code)
    }

    /// the server said asking again won't help: no retry loop goes on after it
    pub fn is_final(&self) -> bool {
        self.retryable == Some(false)
    }

    /// kyora cloud restarted a part of itself while it answered and says to ask again
    pub fn is_reset(&self) -> bool {
        self.status == 503 && self.is("do_reset") && !self.is_final()
    }

    /// worth asking again: nothing answered, or something in front of kyora cloud did
    pub fn is_transient(&self) -> bool {
        !self.is_final()
            && (matches!(self.status, 0 | 502 | 504)
                || (self.status >= 500 && self.code.is_none())
                || self.is("internal")
                || self.is_reset())
    }
}

impl From<ApiError> for Error {
    fn from(error: ApiError) -> Self {
        Self::Api(Box::new(error))
    }
}

/// why a sandbox ended, in plain words; None when the server's own words say all there is
pub fn ended_in_words(ended: Option<&str>, cause: Option<&str>) -> Option<&'static str> {
    Some(match cause? {
        "deleted" if ended == Some("idle") => "its idle timeout (idleSeconds) ran out",
        "deleted" if matches!(ended, Some("deleted" | "destroyed")) => "it was deleted",
        "expired" => "its lifetime (ttlSeconds) ran out",
        "reaped" => {
            "its machine stopped it: an idle timeout, or the machine ran out of memory or restarted"
        }
        "lost" => "its machine was lost, and what ran in it with it",
        "revoked" => "its machine was taken out of service",
        "evicted" => "its machine was needed for another sandbox",
        "failed" => "it failed to start or stopped on an error",
        _ => return None,
    })
}

/// what an agent reading the error should do next
fn hint(
    kind: Kind,
    action: &str,
    status: u16,
    code: Option<&str>,
    is_final: bool,
) -> Option<&'static str> {
    const SNAPSHOT_QUOTA: &str = "delete snapshots you no longer need: `kyora vms snapshot ls`, then `kyora vms snapshot rm <snap>`";
    let code = code.unwrap_or_default();
    // these refusals say themselves what to do; a status's hint would mislead
    if code.starts_with("privnet_") || code.starts_with("network_") || code == "token_constraint" {
        return None;
    }
    let platform = kind == Kind::Platform;
    let by_code = match code {
        "image_unavailable" if platform => {
            "`kyora vms images` shows availability; choose an available region or ask an admin to build the profile"
        }
        "image_unavailable" => "build this profile on the host before retrying",
        "quota_exceeded" if action.starts_with("snapshot ") => SNAPSHOT_QUOTA,
        "unschedulable" if platform => {
            "the requested size exceeds available capacity, so waiting would not help; ask for less (--cpus, --memory, --disk)"
        }
        "queue_limit" if platform => {
            "you already have that many creates waiting for capacity; let them finish or stop some"
        }
        "queue_full" if platform => "the queue for capacity is full; retry in a minute",
        "region_unavailable" if platform => {
            "capacity is unavailable in that region; `kyora vms regions` lists the regions; --region global uses capacity in any region"
        }
        "unknown_region" if platform => "`kyora vms regions` lists the regions there are",
        "region_conflict" if platform => {
            "a create pinned to a machine runs in that machine's region; leave out --region"
        }
        "macos_not_enabled" | "windows_not_enabled" if platform => {
            "leave out --os for a Linux sandbox"
        }
        "exec_limit" => {
            "the sandbox has reached its concurrent exec limit; wait for a command to finish or cancel it"
        }
        "sandbox_limit" => {
            "you are at your limit of concurrent sandboxes; `kyora vms ls`, then `kyora vms rm <id>`"
        }
        "rate_limited" => return None,
        "share_disabled" => {
            "sharing is fixed when a sandbox is created (--no-share), and its snapshots and session sandboxes keep it"
        }
        "vmd_update_required" => "update the machine software, then retry",
        "snapshot_quota" => SNAPSHOT_QUOTA,
        "full_snapshots_not_allowed" => {
            "take a filesystem snapshot (leave out --full), or ask an admin to allow full snapshots"
        }
        "snapshot_busy" => {
            "a snapshot of that sandbox is being taken; `kyora vms snapshot ls` shows when it is done"
        }
        "snapshot_not_ready" => {
            "the snapshot is still being taken; `kyora vms snapshot show <snap>` shows when it is ready"
        }
        _ => "",
    };
    if !by_code.is_empty() {
        return Some(by_code);
    }
    if is_final {
        return None;
    }
    Some(match (kind, status) {
        (Kind::Vmd, 401) => {
            "the API key was not accepted; check KYORA_VMS_KEY or ~/.config/kyora-vms/env"
        }
        (Kind::Vmd, 403) => {
            "this key is not allowed to do that (--network open needs a key with allowOpenNetwork)"
        }
        (Kind::Vmd, 409) => "the sandbox is already running a command; it takes one exec at a time",
        (Kind::Vmd, 413) => {
            "that is over this key's upload limit; keep build output and caches out of the upload (.gitignore them) or push less"
        }
        (Kind::Vmd, 429) => {
            "this key is at its limit of concurrent sandboxes; `kyora vms ls`, then `kyora vms rm <id>`"
        }
        (Kind::Vmd, 503) => "the host is out of capacity or restarting; retry in a minute",
        (Kind::Platform, 401) => {
            "a KYORA_TOKEN or KYORA_VMS_KEY that is set comes before a stored login"
        }
        (Kind::Platform, 403) => {
            "this account may not do that (--network open is for admins; an admin grants vms access)"
        }
        (Kind::Platform, 409) => {
            "the sandbox is busy with an exclusive operation or still starting; older sandboxes take one exec at a time"
        }
        (Kind::Platform, 429) => {
            "you are at your limit of concurrent sandboxes; `kyora vms ls`, then `kyora vms rm <id>`"
        }
        (Kind::Platform, 503) => {
            "no capacity is available for that right now; `kyora vms regions` shows the room in each region; ask for less or retry later"
        }
        _ => return None,
    })
}

fn retry_after_ms(headers: &HeaderMap) -> Option<u64> {
    let value = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse::<f64>() {
        return (seconds.is_finite() && seconds >= 0.0).then(|| (seconds * 1000.0).round() as u64);
    }
    let at = httpdate::parse_http_date(value).ok()?;
    Some(
        at.duration_since(std::time::SystemTime::now())
            .unwrap_or_default()
            .as_millis() as u64,
    )
}

/// the error an answer stands for, as the API words it, with the hint for it; a body still arriving at `until` is left out
pub async fn api_error(
    action: &str,
    response: Response,
    kind: Kind,
    hints: bool,
    until: Option<Instant>,
) -> ApiError {
    let status = response.status().as_u16();
    let after = retry_after_ms(response.headers());
    let bytes = match until {
        Some(until) => tokio::time::timeout_at(until.into(), response.bytes())
            .await
            .ok()
            .and_then(|read| read.ok()),
        None => response.bytes().await.ok(),
    };
    let text = String::from_utf8_lossy(&bytes.unwrap_or_default()).into_owned();
    let mut error = ApiError {
        status,
        retry_after_ms: after,
        ..ApiError::default()
    };
    let mut message = None;
    if let Some(body) = parse(&text) {
        let field = |name: &str| body.get(name).and_then(Value::as_str);
        error.code = field("error").map(str::to_owned);
        if status == 404 {
            error.ended = field("ended")
                .filter(|ended| !ended.is_empty())
                .map(str::to_owned);
            error.ended_cause = field("endedCause")
                .filter(|cause| !cause.is_empty())
                .map(str::to_owned);
        }
        error.retryable = body.get("retryable").and_then(Value::as_bool);
        message = field("message").or(field("error")).map(str::to_owned);
        if let Some(message) = message.as_mut().filter(|message| !message.is_empty()) {
            if let Some(words) =
                ended_in_words(error.ended.as_deref(), error.ended_cause.as_deref())
            {
                message.push_str(&format!(": {words}"));
            }
            // the line in kyora cloud's logs that says what happened
            let is_ref = |id: &&str| {
                (1..=64).contains(&id.len())
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            };
            if let Some(id) = field("ref").filter(is_ref) {
                message.push_str(&format!(" (ref {id})"));
            }
        }
        if let Some(ms) = body
            .get("retryAfterMs")
            .and_then(Value::as_f64)
            .filter(|ms| *ms >= 0.0)
        {
            error.retry_after_ms = Some(ms.round() as u64);
        }
        error.body = Some(body);
    } else if !text.trim().is_empty() && !text.trim_start().starts_with('<') {
        // an HTML page would mean a proxy answered, not the server itself
        message = Some(text.trim().chars().take(200).collect());
    }
    let message = message.unwrap_or_else(|| format!("the server request failed (HTTP {status})"));
    let hint = if hints {
        hint(
            kind,
            action,
            status,
            error.code.as_deref(),
            error.is_final(),
        )
    } else {
        None
    };
    error.message = format!(
        "{action}: {message}{}",
        hint.map(|hint| format!("; {hint}")).unwrap_or_default()
    );
    error
}

/// the errno name of a failed connection, as Node reports it; None for a failure that is not the network's
pub fn transport_code(error: &(dyn std::error::Error + 'static)) -> Option<&'static str> {
    let mut words = String::new();
    let mut next = Some(error);
    while let Some(error) = next {
        if let Some(io) = error.downcast_ref::<std::io::Error>() {
            let code = match io.kind() {
                ErrorKind::ConnectionRefused => "ECONNREFUSED",
                ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::UnexpectedEof => "ECONNRESET",
                ErrorKind::BrokenPipe => "EPIPE",
                ErrorKind::TimedOut => "ETIMEDOUT",
                ErrorKind::NetworkUnreachable => "ENETUNREACH",
                ErrorKind::HostUnreachable => "EHOSTUNREACH",
                ErrorKind::NetworkDown => "ENETDOWN",
                _ => "",
            };
            if !code.is_empty() {
                return Some(code);
            }
        }
        words.push_str(&error.to_string());
        words.push('\n');
        next = error.source();
    }
    let said = |parts: &[&str]| parts.iter().any(|part| words.contains(part));
    if said(&["dns error", "failed to lookup address"]) {
        return Some("ENOTFOUND");
    }
    said(&[
        "connection closed before message completed",
        "error reading a body from connection",
        "connection error",
        "end of file before message length",
    ])
    .then_some("ECONNRESET")
}

/// what went wrong, without the URL: the innermost error says it
pub fn detail(error: &(dyn std::error::Error + 'static)) -> String {
    let mut innermost = error;
    while let Some(source) = innermost.source() {
        innermost = source;
    }
    innermost.to_string()
}

/// a body that broke off or was not JSON
fn unread(action: &str, error: &(dyn std::error::Error + 'static)) -> ApiError {
    let message = format!("{action}: the answer could not be read ({})", detail(error));
    ApiError {
        transport: transport_code(error),
        partial: true,
        ..ApiError::new(message, 0, None)
    }
}

/// percent-encoded as encodeURIComponent does
pub fn encode(part: &str) -> String {
    let mut encoded = String::new();
    for byte in part.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => encoded.push(byte as char),
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

pub fn sandbox_path(id: &str) -> String {
    format!("/v1/sandboxes/{}", encode(id))
}

/// waits, or ends early when the call is cancelled
pub async fn pause(wait: Duration, cancel: Option<&CancellationToken>) -> Result<()> {
    match cancel {
        Some(cancel) => tokio::select! {
            () = cancel.cancelled() => Err(Error::Interrupted),
            () = tokio::time::sleep(wait) => Ok(()),
        },
        None => {
            tokio::time::sleep(wait).await;
            Ok(())
        }
    }
}

pub struct Api {
    pub url: String,
    pub key: Option<String>,
    http: reqwest::Client,
    fresh: OnceLock<reqwest::Client>,
    only_new_connections: AtomicBool,
    detected: std::sync::Mutex<Option<Kind>>,
    /// any answer at all came from the server in this run
    answered: AtomicBool,
}

fn http(reuse: bool) -> reqwest::Client {
    // a redirect would carry the bearer key to wherever it points
    let builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("kyora-vms/", env!("CARGO_PKG_VERSION")));
    let builder = if reuse {
        builder
    } else {
        builder.pool_max_idle_per_host(0)
    };
    builder.build().unwrap_or_default()
}

impl Api {
    pub fn new(config: &Config) -> Self {
        Self::with(&config.url, config.key.as_deref())
    }

    pub fn with(url: &str, key: Option<&str>) -> Self {
        Self {
            url: url.to_owned(),
            key: key.map(str::to_owned),
            http: http(true),
            fresh: OnceLock::new(),
            only_new_connections: AtomicBool::new(false),
            detected: std::sync::Mutex::default(),
            answered: AtomicBool::new(false),
        }
    }

    /// From now on every request opens a connection of its own. After a stream broke, any other open connection may be dead too
    /// without a word, and a request on it would wait for its whole timeout.
    pub fn use_only_new_connections(&self) {
        self.only_new_connections.store(true, Ordering::Relaxed);
    }

    pub fn has_answered(&self) -> bool {
        self.answered.load(Ordering::Relaxed)
    }

    /// for an answer that another client received, such as the SDK's
    pub fn mark_answered(&self) {
        self.answered.store(true, Ordering::Relaxed);
    }

    /// which server this is when that is clear without asking, from the key's prefix or the default URL
    pub fn guess(&self) -> Option<Kind> {
        if let Some(kind) = *self
            .detected
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
        {
            return Some(kind);
        }
        match self.key.as_deref() {
            Some(key) if key.starts_with(PLATFORM_TOKEN_PREFIX) => Some(Kind::Platform),
            Some(key) if key.starts_with(VMD_KEY_PREFIX) => Some(Kind::Vmd),
            None if is_cloud(&origin_of(&self.url)) => Some(Kind::Platform),
            _ => None,
        }
    }

    pub async fn kind(&self) -> Result<Kind> {
        if let Some(kind) = self.guess() {
            return Ok(kind);
        }
        self.health().await?;
        Ok(self.guess().unwrap_or(Kind::Vmd))
    }

    pub async fn health(&self) -> Result<Value> {
        self.health_with(|request| request).await
    }

    pub async fn health_with<'a>(
        &'a self,
        change: impl FnOnce(Request<'a>) -> Request<'a>,
    ) -> Result<Value> {
        let health: Value = change(
            self.request("health", Method::GET, "/v1/health")
                .no_auth()
                .timeout(SHORT),
        )
        .json()
        .await?;
        let kind = if health["version"] == "kyora-cloud" {
            Kind::Platform
        } else {
            Kind::Vmd
        };
        *self
            .detected
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(kind);
        Ok(health)
    }

    async fn missing_key(&self) -> String {
        match Box::pin(self.kind()).await {
            Ok(Kind::Vmd) => "no API key; set KYORA_VMS_KEY, or put KYORA_VMS_KEY=kvms_… in ~/.config/kyora-vms/env".into(),
            Ok(Kind::Platform) => format!("not logged in to {}; run `kyora vms login`, or set KYORA_TOKEN", self.url),
            Err(_) => format!("no credentials for {}: `kyora vms login` for kyora cloud, or KYORA_VMS_KEY=kvms_… for a machine you manage", self.url),
        }
    }

    /// One request; `action` opens every error message. A GET or HEAD answered `503 do_reset` is asked again, a write never.
    pub fn request<'a>(
        &'a self,
        action: impl Into<String>,
        method: Method,
        path: impl Into<String>,
    ) -> Request<'a> {
        let retry_reset = method == Method::GET || method == Method::HEAD;
        Request {
            api: self,
            action: action.into(),
            method,
            path: path.into(),
            json: None,
            body: None,
            headers: Vec::new(),
            timeout: None,
            headers_timeout: None,
            cancel: None,
            accept: &[],
            auth: true,
            fresh: false,
            hints: true,
            retry_reset,
        }
    }
}

pub struct Request<'a> {
    api: &'a Api,
    action: String,
    method: Method,
    path: String,
    json: Option<Value>,
    body: Option<(Body, String)>,
    headers: Vec<(&'static str, String)>,
    timeout: Option<Duration>,
    headers_timeout: Option<Duration>,
    cancel: Option<&'a CancellationToken>,
    accept: &'static [u16],
    auth: bool,
    fresh: bool,
    hints: bool,
    retry_reset: bool,
}

impl<'a> Request<'a> {
    pub fn body_json(mut self, value: Value) -> Self {
        self.json = Some(value);
        self
    }

    pub fn body(mut self, body: impl Into<Body>, content_type: &str) -> Self {
        self.body = Some((body.into(), content_type.to_owned()));
        self.retry_reset = false;
        self
    }

    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    /// bounds the whole call, its answer's body included
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    /// bounds the wait for the answer to start; its body may then take as long as it takes
    pub fn headers_timeout(mut self, timeout: Duration) -> Self {
        self.headers_timeout = Some(timeout);
        self
    }

    pub fn cancel(mut self, token: &'a CancellationToken) -> Self {
        self.cancel = Some(token);
        self
    }

    /// statuses the caller reads itself instead of getting an error
    pub fn accept(mut self, statuses: &'static [u16]) -> Self {
        self.accept = statuses;
        self
    }

    pub fn no_auth(mut self) -> Self {
        self.auth = false;
        self
    }

    /// errors say what the server said, without the hint for their status
    pub fn no_hint(mut self) -> Self {
        self.hints = false;
        self
    }

    pub fn no_reset_retry(mut self) -> Self {
        self.retry_reset = false;
        self
    }

    /// A connection of its own, closed afterwards: a server that answers an upload early leaves the rest of it unread, and the next
    /// request on that connection would be read as part of it.
    pub fn fresh(mut self) -> Self {
        self.fresh = true;
        self
    }

    pub async fn json<T: DeserializeOwned>(self) -> Result<T> {
        let (action, cancel) = (self.action.clone(), self.cancel);
        let response = self.send().await?;
        read_json(&action, response, cancel).await
    }

    pub async fn send(mut self) -> Result<Response> {
        if !self.retry_reset {
            return self.send_once(None).await;
        }
        let mut deadline: Option<Instant> = None;
        for attempt in 1.. {
            let left = deadline.map(|deadline| deadline.saturating_duration_since(Instant::now()));
            let error = match self.send_once(left).await {
                Err(Error::Api(error)) if error.is_reset() && attempt < RESET_TRIES => error,
                answer => return answer,
            };
            let deadline = *deadline.get_or_insert_with(|| Instant::now() + RESET_DEADLINE);
            let wait = Duration::from_millis(error.retry_after_ms.unwrap_or(2_000).max(200));
            if wait > RESET_MAX_WAIT || Instant::now() + wait >= deadline {
                return Err(Error::Api(error));
            }
            pause(wait, self.cancel).await?;
            if Instant::now() >= deadline {
                return Err(Error::Api(error));
            }
        }
        unreachable!("the last attempt returns")
    }

    /// One try, up to an answer's headers or the whole of an error. `left` is what remains for the retries of a restarting server: it
    /// shortens the request's own timeout, and without one it bounds everything but a body that is arriving.
    async fn send_once(&mut self, left: Option<Duration>) -> Result<Response> {
        until_cancelled(self.cancel, self.exchange(left)).await
    }

    async fn exchange(&mut self, left: Option<Duration>) -> Result<Response> {
        let until = left.map(|left| Instant::now() + left);
        let api = self.api;
        let action = &self.action;
        let fresh = self.fresh || api.only_new_connections.load(Ordering::Relaxed);
        let client = if fresh {
            api.fresh.get_or_init(|| http(false))
        } else {
            &api.http
        };
        let mut request = client.request(self.method.clone(), format!("{}{}", api.url, self.path));
        for (name, value) in &self.headers {
            request = request.header(*name, value);
        }
        if self.auth {
            let Some(key) = &api.key else {
                return Err(ApiError::new(
                    format!("{action}: {}", api.missing_key().await),
                    0,
                    None,
                )
                .into());
            };
            request = request.bearer_auth(key);
        }
        if let Some(json) = &self.json {
            request = request
                .header("content-type", "application/json")
                .body(compact(json));
        } else if let Some((body, content_type)) = self.body.take() {
            request = request.header("content-type", content_type).body(body);
        }
        if fresh {
            request = request.header("connection", "close");
        }
        let within = |limit: Duration| left.map_or(limit, |left| limit.min(left));
        let timeout = self.timeout.map(within);
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        let answer = match self.headers_timeout.map(within).or(left) {
            Some(limit) => tokio::time::timeout(limit, request.send())
                .await
                .map_err(|_| limit),
            None => Ok(request.send().await),
        };
        // reqwest also calls it a timeout when the system gives up on a connection, which is the network's failure
        let ours = |error: &reqwest::Error| error.is_timeout() && transport_code(error).is_none();
        let late = match &answer {
            Ok(Ok(_)) => false,
            Ok(Err(error)) => ours(error) && timeout == left,
            Err(limit) => Some(*limit) == left,
        };
        if late {
            let message = format!("{action}: reset retry deadline exceeded");
            return Err(ApiError::new(message, 0, None).into());
        }
        let silent = |limit: Duration| format!("no answer after {}s", number(limit.as_secs_f64()));
        let (detail, transport) = match answer {
            Ok(Ok(response)) => {
                api.mark_answered();
                return self.check(response, until).await;
            }
            Ok(Err(error)) if ours(&error) => (silent(timeout.unwrap_or_default()), None),
            Err(limit) => (silent(limit), None),
            Ok(Err(error)) => (detail(&error), transport_code(&error)),
        };
        let message = format!("{action}: can't reach {} ({detail})", api.url);
        Err(ApiError {
            transport,
            ..ApiError::new(message, 0, None)
        }
        .into())
    }

    async fn check(&self, response: Response, until: Option<Instant>) -> Result<Response> {
        let status = response.status();
        if status.is_redirection() {
            let to = response.headers().get("location").map_or("?".into(), |to| {
                String::from_utf8_lossy(to.as_bytes()).into_owned()
            });
            let message = format!(
                "{}: {} redirected to {to}; check KYORA_VMS_URL",
                self.action, self.api.url
            );
            return Err(ApiError::new(message, status.as_u16(), None).into());
        }
        if status.is_success() || self.accept.contains(&status.as_u16()) {
            return Ok(response);
        }
        Err(api_error(
            &self.action,
            response,
            self.api.guess().unwrap_or(Kind::Vmd),
            self.hints,
            until,
        )
        .await
        .into())
    }
}

pub async fn until_cancelled<T>(
    cancel: Option<&CancellationToken>,
    work: impl Future<Output = Result<T>>,
) -> Result<T> {
    match cancel {
        Some(cancel) => tokio::select! {
            () = cancel.cancelled() => Err(Error::Interrupted),
            done = work => done,
        },
        None => work.await,
    }
}

/// an answer's JSON, as `response.json()` reads it
pub async fn body<T: DeserializeOwned>(
    response: Response,
) -> Result<T, Box<dyn std::error::Error + Send + Sync>> {
    Ok(json::read(&response.bytes().await?)?)
}

/// an answer's body, which a cancelled call does not wait for
pub async fn read_json<T: DeserializeOwned>(
    action: &str,
    response: Response,
    cancel: Option<&CancellationToken>,
) -> Result<T> {
    until_cancelled(cancel, async {
        body(response)
            .await
            .map_err(|error| Error::from(unread(action, &*error)))
    })
    .await
}

/// whether a stored token's `expiresAt` leaves it usable for another minute
pub fn is_live(expires_at: Option<&str>) -> bool {
    expires_at
        .is_none_or(|at| parse_time(at).is_some_and(|at| at > super::units::now_ms() + 60_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_connection_the_system_gave_up_on_is_the_networks_failure() {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let api = Api::with(&url, Some("kvms_test"));
        let mut request = api.request("upload", Method::POST, "/v1/files");
        let broken = futures::stream::once(async {
            Err::<Vec<u8>, _>(std::io::Error::from(ErrorKind::TimedOut))
        });
        request.body = Some((Body::wrap_stream(broken), "text/plain".into()));
        let error = request.send().await.unwrap_err();
        assert_eq!(error.api().unwrap().transport, Some("ETIMEDOUT"));
        assert!(error.to_string().contains("can't reach"), "{error}");
        assert!(!error.to_string().contains("no answer after"), "{error}");
    }
}
