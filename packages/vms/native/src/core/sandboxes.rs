use super::client::{
    Api, ApiError, Kind, LONG, RESET_MAX_WAIT, SHORT, api_error, encode, ended_in_words, pause,
    read_json, sandbox_path,
};
use super::names::{friendly_name, known_id, resolve_destructive, valid_name};
use super::net::{self, NetworkWait};
use super::output::{Error, Result, note};
use super::units::{LONGEST, env_ms, format_duration, plain, relative_time};
use kyora_switch::json::number;
use reqwest::Method;
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// a create's options as the API takes them, in the order they were given
pub type Spec = Map<String, Value>;

const DESKTOP_CREATE: Duration = Duration::from_secs(300);
/// a queued create's long poll: the server answers within this many seconds, sooner with news
const QUEUE_POLL_S: u64 = 25;
const QUEUE_RETRIES: u32 = 8;
/// how long past `wait` a create keeps polling a line that should have answered by then
const QUEUE_GRACE: Duration = Duration::from_secs(60);
const KEYED_CREATE_TRIES: u32 = 4;
const MAX_PAGES: usize = 100;
pub const WINDOWS_DESKTOP: &str = "windows-desktop";

#[derive(Default)]
pub struct CreateOptions<'a> {
    /// seconds in line for room on kyora cloud; 0 fails at once
    pub wait: u64,
    pub cancel: Option<&'a CancellationToken>,
    /// called with the queued create's ticket each time the server answers one
    pub on_queued: Option<&'a (dyn Fn(&Value) + Sync)>,
}

/// says a create's place in line each time it changes; the first line says how long it may wait
pub fn queue_notes(wait: u64) -> impl Fn(&Value) + Sync {
    let last = std::sync::Mutex::new(None);
    move |ticket| {
        let ahead = ticket["ahead"].as_u64().unwrap_or(0);
        let mut last = last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *last == Some(ahead) {
            return;
        }
        let place = if ahead == 0 {
            "next in line".to_owned()
        } else {
            format!("{ahead} ahead")
        };
        match *last {
            None => note(format_args!(
                "no room right now; queued: {place}… (waiting up to {}; --no-wait fails at once instead)",
                format_duration(Duration::from_secs(wait))
            )),
            Some(_) => note(format_args!("queued: {place}…")),
        }
        *last = Some(ahead);
    }
}

pub fn memory(mb: f64) -> String {
    if mb % 1024.0 == 0.0 {
        format!("{}G", number(mb / 1024.0))
    } else {
        format!("{}M", number(mb))
    }
}

/// one line on what a sandbox is and where it runs
pub fn describe(sandbox: &Value) -> String {
    let region = text(sandbox, "region").filter(|region| !region.is_empty());
    let place = match text(sandbox, "node").filter(|node| !node.is_empty()) {
        Some(node) => format!(
            " · on {node}{}",
            region
                .map(|region| format!(" in {region}"))
                .unwrap_or_default()
        ),
        None => region
            .map(|region| format!(" · in {region}"))
            .unwrap_or_default(),
    };
    let shared = if sandbox["shareable"] == false {
        " · sharing disabled"
    } else {
        ""
    };
    let expiry = match text(sandbox, "expiresAt") {
        Some(at) => format!("expires {}", relative_time(Some(at))),
        None => "no expiry".into(),
    };
    format!(
        "{} · {} vCPU · {} RAM · {}G disk · network {}{shared} · {expiry}{place}",
        text(sandbox, "status").unwrap_or_default(),
        plain(&sandbox["vcpus"]),
        memory(sandbox["memoryMb"].as_f64().unwrap_or(0.0)),
        plain(&sandbox["diskGb"]),
        text(sandbox, "network").unwrap_or_default(),
    )
}

/// says when a create went to another region than the one asked for
pub fn region_note(sandbox: &Value) {
    if let (Some(region), Some(asked)) = (text(sandbox, "region"), text(sandbox, "requestedRegion"))
        && region != asked
    {
        let id = text(sandbox, "id").unwrap_or_default();
        note(format_args!(
            "no room in {asked}; {id} runs in {region} (--region {asked} keeps a create there)"
        ));
    }
}

fn text<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value.get(name).and_then(Value::as_str)
}

fn is_desktop(spec: &Spec) -> bool {
    let given = |name: &str| spec.get(name).and_then(Value::as_str);
    (spec.get("stealth") == Some(&true.into()) && given("os") != Some("windows"))
        || (given("image") == Some(WINDOWS_DESKTOP)
            && matches!(given("os"), None | Some("windows")))
}

/// the id of a queued create's ticket
fn ticket(status: u16, body: &Value) -> Option<&str> {
    text(body, "ticket").filter(|_| status == 202 && text(body, "status") == Some("queued"))
}

fn invalid(message: String) -> Error {
    ApiError::new(message, 0, Some("invalid_request")).into()
}

impl Api {
    /// A new sandbox. On kyora cloud with `wait`, a create there is no room for waits in line; the create request itself is never cut
    /// short, since that would leave a sandbox whose id nobody learns.
    pub async fn create(&self, spec: &Spec, options: &CreateOptions<'_>) -> Result<Value> {
        for attempt in 0.. {
            let mut named = spec.clone();
            let name = match spec.get("name").and_then(Value::as_str) {
                Some(name) => valid_name(name)?.to_owned(),
                None => friendly_name(),
            };
            named.insert("name".into(), name.into());
            match self.create_once(named, options).await {
                Err(Error::Api(error))
                    if error.is("name_taken") && !spec.contains_key("name") && attempt < 5 => {}
                Err(error) => return Err(error),
                Ok(sandbox) => {
                    known_id("create sandbox", &sandbox)?;
                    for warning in sandbox["warnings"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                    {
                        note(format_args!("warning: {warning}"));
                    }
                    if spec.get("shareable") == Some(&false.into()) && sandbox["shareable"] != false
                    {
                        return Err(self.unconfirmed_no_share(&sandbox).await);
                    }
                    return Ok(sandbox);
                }
            }
        }
        unreachable!("the last attempt returns")
    }

    /// a server from before --no-share ignores it, so that sandbox could be shared: it is destroyed and the create fails
    async fn unconfirmed_no_share(&self, sandbox: &Value) -> Error {
        let id = text(sandbox, "id").unwrap_or_default();
        let after = match self.destroy(id).await {
            Ok(_) => format!("sandbox {id} was destroyed"),
            Err(_) => format!("destroy sandbox {id} yourself: it can be shared"),
        };
        let message = format!(
            "create sandbox: asked for shareable: false, but {} did not confirm it (a server from before unshareable sandboxes?); {after}",
            self.url
        );
        ApiError::new(message, 0, Some("share_policy_unconfirmed")).into()
    }

    async fn create_once(&self, mut spec: Spec, options: &CreateOptions<'_>) -> Result<Value> {
        let started = Instant::now();
        let platform = self.kind().await? == Kind::Platform;
        if spec.contains_key("egressAllow") && !platform {
            self.need_network_policy("create sandbox: user egress policies are unavailable on this server; update the machine software").await?;
        }
        if !platform {
            // one server is one place: global means nothing to it, and a named region can't be kept
            match spec.shift_remove("region").as_ref().and_then(Value::as_str) {
                None | Some("global") => {}
                Some(region) => {
                    return Err(invalid(format!(
                        "create sandbox: {} does not support regions; omit --region {region} and KYORA_VMS_REGION",
                        self.url
                    )));
                }
            }
            if spec.contains_key("arch") {
                return Err(invalid(
                    "create sandbox: --arch arm64 needs kyora cloud".into(),
                ));
            }
            if spec.contains_key("stealth") {
                return Err(invalid(
                    "create sandbox: --stealth needs kyora cloud".into(),
                ));
            }
        }
        let wait = if platform { options.wait } else { 0 };
        if options.cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(Error::Interrupted);
        }
        let desktop = is_desktop(&spec);
        let timeout = if desktop { DESKTOP_CREATE } else { LONG };
        if wait > 0 {
            spec.insert("wait".into(), wait.into());
        }
        let response = if platform {
            self.keyed_create(spec.into(), timeout, options.cancel)
                .await?
        } else {
            self.request("create sandbox", Method::POST, "/v1/sandboxes")
                .body_json(spec.into())
                .timeout(timeout)
                .send()
                .await?
        };
        let status = response.status().as_u16();
        // not tied to Ctrl-C: it holds the id of a sandbox that runs
        let body = read_json("create sandbox", response, None).await?;
        let Some(id) = ticket(status, &body) else {
            return Ok(body);
        };
        let grace = env_ms("KYORA_VMS_TIMEOUT_GRACE_MS").unwrap_or(if desktop {
            DESKTOP_CREATE
        } else {
            QUEUE_GRACE
        });
        let path = format!("/v1/queue/{}", encode(id));
        if let Some(on_queued) = options.on_queued {
            on_queued(&body);
        }
        let answer = self
            .wait_in_line(
                &path,
                wait,
                started + Duration::from_secs(wait).min(LONGEST) + grace,
                options,
            )
            .await;
        if answer.is_err() {
            self.cancel_queued(&path).await;
        }
        answer
    }

    /// `POST /v1/sandboxes` under an Idempotency-Key. It is sent again only when the answer carried the key back: then the server keeps
    /// the create under it, and a repeat gets the first try's sandbox, never a second one.
    async fn keyed_create(
        &self,
        spec: Value,
        timeout: Duration,
        cancel: Option<&CancellationToken>,
    ) -> Result<reqwest::Response> {
        let key = uuid::Uuid::new_v4().to_string();
        for attempt in 1.. {
            let response = self
                .request("create sandbox", Method::POST, "/v1/sandboxes")
                .body_json(spec.clone())
                .timeout(timeout)
                .header("idempotency-key", &key)
                .header("cloudflare-workers-version-key", &key)
                .accept(&[500, 503])
                .send()
                .await?;
            if response.status().is_success() {
                return Ok(response);
            }
            let carried = response
                .headers()
                .get_all("idempotency-key")
                .iter()
                .map(|carried| carried.as_bytes())
                .eq([key.as_bytes()]);
            let error = api_error("create sandbox", response, Kind::Platform, true, None).await;
            if error.is_final()
                || !carried
                || !(error.is("do_reset") || error.is("internal"))
                || attempt >= KEYED_CREATE_TRIES
            {
                return Err(error.into());
            }
            pause(
                Duration::from_millis(error.retry_after_ms.unwrap_or(2_000).max(500))
                    .min(RESET_MAX_WAIT),
                cancel,
            )
            .await?;
        }
        unreachable!("the last attempt returns")
    }

    /// Long-polls the ticket until its answer: a line that never answers is left, not waited on for ever. An answer lost on its way is
    /// asked for again, since the server repeats it.
    async fn wait_in_line(
        &self,
        path: &str,
        wait: u64,
        until: Instant,
        options: &CreateOptions<'_>,
    ) -> Result<Value> {
        let mut failures = 0;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let waited = format_duration(Duration::from_secs(wait));
                let message = format!(
                    "create sandbox: still in line for room well past --wait ({waited}), with no answer from kyora cloud; kyora took the create out of line"
                );
                return Err(ApiError::new(message, 503, Some("queue_timeout")).into());
            }
            let mut poll = self
                .request(
                    "create sandbox",
                    Method::GET,
                    format!("{path}?wait={QUEUE_POLL_S}"),
                )
                .timeout(left.min(Duration::from_secs(QUEUE_POLL_S + 30)))
                .no_reset_retry();
            if let Some(cancel) = options.cancel {
                poll = poll.cancel(cancel);
            }
            let answer = async {
                let response = poll.send().await?;
                let status = response.status().as_u16();
                let body: Value = read_json("create sandbox", response, options.cancel).await?;
                Ok((status, body))
            };
            let (status, body) = match answer.await {
                Ok(answer) => answer,
                Err(Error::Api(error)) if error.is_transient() && failures < QUEUE_RETRIES => {
                    failures += 1;
                    let asked = Duration::from_millis(
                        error
                            .retry_after_ms
                            .filter(|_| error.is_reset())
                            .unwrap_or(0),
                    )
                    .min(RESET_MAX_WAIT);
                    let backoff =
                        Duration::from_millis(250 << failures).min(Duration::from_secs(5));
                    pause(
                        asked
                            .max(backoff)
                            .min(until.saturating_duration_since(Instant::now())),
                        options.cancel,
                    )
                    .await?;
                    continue;
                }
                Err(error) => return Err(error),
            };
            failures = 0;
            if ticket(status, &body).is_none() {
                known_id("create sandbox", &body)?;
                return Ok(body);
            }
            if let Some(on_queued) = options.on_queued {
                on_queued(&body);
            }
        }
    }

    /// Takes a create out of line, and destroys the sandbox it may have got: never for one whose answer was kept. Not tied to Ctrl-C, since
    /// this is the cleanup after one. Says so when it failed: the sandbox may run then, and nobody has its id.
    async fn cancel_queued(&self, path: &str) {
        let Err(error) = self
            .request("cancel the queued create", Method::DELETE, path)
            .timeout(SHORT)
            .no_hint()
            .send()
            .await
        else {
            return;
        };
        if !matches!(error.status(), Some(404 | 410)) {
            note(format_args!(
                "WARNING: taking the create out of the queue failed ({error}). Its sandbox may be running or still start: check `kyora vm ls` and stop it with `kyora vm rm`"
            ));
        }
    }

    pub async fn need_network_policy(&self, otherwise: &str) -> Result<()> {
        let health = self.health().await?;
        if health["features"]
            .as_array()
            .is_some_and(|features| features.contains(&"network.policy".into()))
        {
            return Ok(());
        }
        Err(ApiError::new(otherwise, 501, Some("egress_unsupported")).into())
    }

    /// every page of a listing: `rm --all` and name lookups act on it, so never a part of it passed off as the whole
    pub async fn pages(
        &self,
        action: &str,
        path: &str,
        field: &str,
        filter: &[(&str, String)],
    ) -> Result<Vec<Value>> {
        let mut rows = Vec::new();
        let mut cursors: Vec<String> = Vec::new();
        loop {
            let cursor = cursors.last().map(|cursor| ("cursor", cursor.clone()));
            let query = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(filter.iter().cloned().chain(cursor))
                .finish();
            let path = if query.is_empty() {
                path.to_owned()
            } else {
                format!("{path}?{query}")
            };
            let mut body: Value = self
                .request(action, Method::GET, path)
                .timeout(SHORT)
                .json()
                .await?;
            if let Some(Value::Array(page)) = body.get_mut(field).map(Value::take) {
                rows.extend(page);
            }
            let Some(next) = text(&body, "next_cursor").filter(|next| !next.is_empty()) else {
                return Ok(rows);
            };
            let pages = cursors.len() + 1;
            if cursors.iter().any(|cursor| cursor == next) || pages >= MAX_PAGES {
                return Err(ApiError::new(
                    format!(
                        "{action}: {} kept answering next_cursor ({pages} pages)",
                        self.url
                    ),
                    0,
                    Some("too_many_pages"),
                )
                .into());
            }
            cursors.push(next.to_owned());
        }
    }

    pub async fn list(&self) -> Result<Vec<Value>> {
        self.pages("list sandboxes", "/v1/sandboxes", "sandboxes", &[])
            .await
    }

    pub async fn list_labelled(&self, labels: &[(&str, &str)]) -> Result<Vec<Value>> {
        let filter: Vec<(&str, String)> = labels
            .iter()
            .map(|(key, value)| ("label", format!("{key}={value}")))
            .collect();
        let mut sandboxes = self
            .pages("list sandboxes", "/v1/sandboxes", "sandboxes", &filter)
            .await?;
        sandboxes.retain(|sandbox| {
            labels.iter().all(|(key, value)| {
                sandbox["labels"].get(key).and_then(Value::as_str) == Some(value)
            })
        });
        Ok(sandboxes)
    }

    pub async fn get(&self, id: &str) -> Result<Value> {
        self.request(format!("get {id}"), Method::GET, sandbox_path(id))
            .timeout(SHORT)
            .json()
            .await
    }

    pub async fn resolve(&self, input: &str) -> Result<Value> {
        self.request(
            format!("resolve {input}"),
            Method::GET,
            format!("{}/resolve", sandbox_path(input)),
        )
        .timeout(SHORT)
        .no_hint()
        .json()
        .await
    }

    pub async fn update(&self, id: &str, change: Value) -> Result<Value> {
        let action = format!("update {id}");
        let updated = self
            .request(&action, Method::PATCH, sandbox_path(id))
            .body_json(change)
            .timeout(LONG)
            .json()
            .await;
        if let Err(Error::Api(error)) = &updated
            && error.status == 400
        {
            let component = match error.code.as_deref() {
                Some("unknown_method") => "kyora-node",
                _ if error
                    .message
                    .contains("only cpuLimit, memoryMb and autoscale can change") =>
                {
                    "kyora-vmd"
                }
                _ => return updated,
            };
            let code = format!("{component}_update_required");
            return Err(ApiError::new("sandbox metadata changes are unavailable on this server; update the machine software", 409, Some(&code)).into());
        }
        updated
    }

    pub async fn resize(&self, input: &str, disk_gb: u64) -> Result<Value> {
        let id = resolve_destructive(self, input).await?;
        let resized = self
            .request("resize sandbox", Method::PATCH, sandbox_path(&id))
            .body_json(json!({ "diskGb": disk_gb }))
            .timeout(Duration::from_secs(100))
            .json()
            .await;
        match resized {
            Err(Error::Api(error))
                if error.status == 400
                    && error
                        .message
                        .contains("only cpuLimit, memoryMb and autoscale can change") =>
            {
                Err(ApiError::new(
                    "update the machine software to grow disks",
                    409,
                    Some("vmd_update_required"),
                )
                .into())
            }
            resized => resized,
        }
    }

    /// false when the sandbox was already gone
    pub async fn destroy(&self, id: &str) -> Result<bool> {
        match self
            .request(format!("destroy {id}"), Method::DELETE, sandbox_path(id))
            .timeout(SHORT)
            .send()
            .await
        {
            Ok(_) => Ok(true),
            Err(error) if error.status() == Some(404) => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// destroys what an interrupted or failed command leaves behind, waiting for the network when told how; says so when it may still be
    /// running
    pub async fn destroy_quietly(
        &self,
        id: &str,
        network: Option<(&NetworkWait<'_>, &CancellationToken)>,
    ) -> bool {
        let destroy = async || match network {
            Some((network, cancel)) => {
                let options = net::Options::default();
                network
                    .retry(Some(cancel), options, async |_| self.destroy(id).await)
                    .await
            }
            None => self.destroy(id).await,
        };
        let Err(first) = destroy().await else {
            return true;
        };
        if first.api().is_some_and(ApiError::is_final) {
            note(format_args!(
                "WARNING: sandbox {id} may still be running (destroy failed: {first}). Check `kyora vm ls` and stop it with `kyora vm rm {id}`"
            ));
            return false;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        let Err(second) = destroy().await else {
            return true;
        };
        note(format_args!(
            "WARNING: sandbox {id} is still running (destroy failed twice: {first}; then {second}). It keeps running and billing until `kyora vm rm {id}` stops it"
        ));
        false
    }

    /// Why the sandbox ended, when a look at it is answered so. Any other 404 proves nothing: a token that no longer covers a live
    /// sandbox gets one too. The connection is closed, so that none is left idle beside a stream.
    pub async fn ended(&self, id: &str, cancel: Option<&CancellationToken>) -> Option<String> {
        let mut look = self
            .request(format!("get {id}"), Method::GET, sandbox_path(id))
            .fresh()
            .timeout(SHORT);
        if let Some(cancel) = cancel {
            look = look.cancel(cancel);
        }
        let Err(Error::Api(error)) = look.send().await else {
            return None;
        };
        if error.status != 404 {
            return None;
        }
        if let Some(ended) = &error.ended {
            let words = ended_in_words(Some(ended), error.ended_cause.as_deref())
                .map(|words| format!(": {words}"))
                .unwrap_or_default();
            return Some(format!("sandbox {id} is gone ({ended}){words}"));
        }
        let at = error.message.find(&format!("sandbox {id} is gone ("))?;
        Some(error.message[at..].to_owned())
    }

    /// the sandbox's terminal sessions; `passive` asks without waking anything
    pub async fn tty_sessions(&self, id: &str, passive: bool) -> Result<Vec<Value>> {
        let path = format!(
            "{}/tty/sessions{}",
            sandbox_path(id),
            if passive { "?passive=1" } else { "" }
        );
        let listed: Result<Value> = self
            .request(
                format!("list the terminal sessions of {id}"),
                Method::GET,
                path,
            )
            .timeout(SHORT)
            .json()
            .await;
        Ok(self.terminals(listed).await?["sessions"]
            .as_array()
            .cloned()
            .unwrap_or_default())
    }

    /// a server from before terminals answers their routes 404, which would read as a missing sandbox
    pub async fn terminals<T>(&self, answer: Result<T>) -> Result<T> {
        if let Err(Error::Api(error)) = &answer
            && error.status == 404
            && error.is("not_found")
            && let Ok(health) = self.health().await
            && health["features"]
                .as_array()
                .is_some_and(|features| !features.contains(&"tty".into()))
        {
            return Err(ApiError::new(
                format!(
                    "terminals are unavailable on {}; update the machine software",
                    self.url
                ),
                501,
                Some("unsupported"),
            )
            .into());
        }
        answer
    }
}
