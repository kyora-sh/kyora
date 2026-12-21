use crate::{
    CallOptions, Client, Error, Input, Result, RetryOptions,
    http::{decode, read},
    wire::*,
};
use futures::Stream;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, time::Duration};

#[derive(Clone, Copy)]
pub struct Sandboxes<'a>(&'a Client);
#[derive(Clone, Copy)]
pub struct Snapshots<'a>(&'a Client);
impl Client {
    pub fn sandboxes(&self) -> Sandboxes<'_> {
        Sandboxes(self)
    }
    pub fn snapshots(&self) -> Snapshots<'_> {
        Snapshots(self)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub enum Placement {
    Queued(Box<QueueTicket>),
    Placed(Box<Sandbox>),
}

pub enum Progress<'a> {
    Replayed(Option<bool>),
    Queued(&'a QueueTicket),
    Sandbox(&'a Sandbox),
    Snapshot(&'a Snapshot),
}

pub type ProgressCallback<'a> = Box<dyn FnMut(Progress<'_>) + Send + 'a>;

#[derive(Default)]
pub struct WaitOptions<'a> {
    pub call: CallOptions,
    pub interval: Option<Duration>,
    pub idempotency_key: Option<String>,
    pub wait: Option<bool>,
    pub on_progress: Option<ProgressCallback<'a>>,
}

impl WaitOptions<'_> {
    fn report(&mut self, progress: Progress<'_>) {
        if let Some(callback) = &mut self.on_progress {
            callback(progress)
        }
    }
    async fn pause(&mut self, op: &'static str) -> Result<()> {
        let delay = self.interval.unwrap_or(Duration::from_secs(1));
        if delay >= self.call.remaining() {
            return Err(Error::timeout(op));
        }
        self.interval = Some(delay.saturating_mul(2).min(Duration::from_secs(5)));
        self.call.pause(op, delay).await
    }
}

#[derive(Clone, Default)]
pub struct ListOptions {
    pub call: CallOptions,
    pub labels: Labels,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}
impl ListOptions {
    fn input(&self) -> Input {
        Input::default()
            .query("limit", self.limit)
            .query("cursor", self.cursor.clone())
            .query(
                "label",
                self.labels
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>(),
            )
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListPage<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

pub(crate) fn follow<T, F, Fut>(
    op: &'static str,
    mut cursor: Option<String>,
    mut fetch: F,
) -> impl Stream<Item = Result<T>>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: Future<Output = Result<ListPage<T>>>,
{
    async_stream::try_stream! {
        let mut seen = HashSet::new();
        loop {
            let page = fetch(cursor).await?;
            for item in page.items {
                yield item;
            }
            let Some(next) = page.next_cursor else { break };
            if !seen.insert(next.clone()) {
                Err(Error::bad(op, 0))?;
            }
            cursor = Some(next);
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum SandboxRef {
    Id(String),
    Model(Box<Sandbox>),
}
impl From<&str> for SandboxRef {
    fn from(s: &str) -> Self {
        Self::Id(s.into())
    }
}
impl From<Sandbox> for SandboxRef {
    fn from(s: Sandbox) -> Self {
        Self::Model(Box::new(s))
    }
}

impl<'a> Sandboxes<'a> {
    pub async fn create(
        &self,
        spec: CreateSandboxRequest,
        mut options: WaitOptions<'_>,
    ) -> Result<Sandbox> {
        self.place(spec, &mut options).await.map(|p| p.0)
    }

    async fn place(
        &self,
        mut spec: CreateSandboxRequest,
        options: &mut WaitOptions<'_>,
    ) -> Result<(Sandbox, bool)> {
        let key = options
            .call
            .key(options.idempotency_key.as_deref(), &Default::default())?;
        if let Some(key) = &key {
            options
                .call
                .headers
                .insert("idempotency-key".into(), key.clone());
        }
        let seconds = spec
            .wait
            .filter(|s| *s > 0)
            .map_or(crate::CREATE_TIMEOUT.as_secs(), |s| {
                s as u64 + crate::QUEUE_GRACE.as_secs()
            });
        let call = options
            .call
            .clone()
            .bounded(Some(Duration::from_secs(seconds)));
        if spec.region.is_none() {
            spec.region.clone_from(&self.0.config.region)
        }
        let (placement, replayed) = self
            .0
            .request(
                "createSandbox",
                Input::default().json(spec)?,
                &call,
                false,
                |r, _| async move {
                    let replayed = r
                        .headers()
                        .get("idempotent-replayed")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.trim().to_ascii_lowercase().parse().ok());
                    let status = r.status().as_u16();
                    let placement: Placement =
                        decode("createSandbox", status, &read("createSandbox", r).await?)?;
                    let valid = match &placement {
                        Placement::Queued(t) => {
                            status == 202 && t.status == "queued" && !t.ticket.is_empty()
                        }
                        Placement::Placed(s) => !s.id.is_empty(),
                    };
                    if !valid {
                        return Err(Error::bad("createSandbox", status));
                    }
                    Ok((placement, replayed))
                },
            )
            .await?;
        let owned = key.is_none() || replayed == Some(false);
        options.report(Progress::Replayed(replayed));
        match placement {
            Placement::Placed(s) => Ok((*s, owned)),
            Placement::Queued(t) => {
                options.report(Progress::Queued(&t));
                let result = self.wait_in_line(&t.ticket, call, options).await;
                if owned && result.is_err() {
                    let _ = self.cancel_ticket(&t.ticket, CallOptions::cleanup()).await;
                }
                result.map(|s| (s, owned))
            }
        }
    }

    async fn wait_in_line(
        &self,
        ticket: &str,
        mut call: CallOptions,
        options: &mut WaitOptions<'_>,
    ) -> Result<Sandbox> {
        call.retry = Some(RetryOptions::DISABLED);
        call.headers.clear();
        let mut failures = 0;
        loop {
            let left = call.remaining();
            if left <= Duration::from_secs(1) {
                return Err(Error::timeout("createSandbox"));
            }
            let wait = left.as_secs().saturating_sub(1).clamp(1, 25);
            let mut poll = call.clone();
            poll.timeout = Some(Duration::from_secs(wait + 30));
            match self.ticket(ticket, Some(wait), poll).await {
                Ok(Placement::Placed(s)) => return Ok(*s),
                Ok(Placement::Queued(t)) => {
                    options.report(Progress::Queued(&t));
                    failures = 0;
                }
                Err(e)
                    if failures < 8
                        && !e.refused
                        && (matches!(e.status, 502 | 504)
                            || matches!(e.code.as_str(), "network_error" | "do_reset")
                            || e.code.starts_with("http_")) =>
                {
                    failures += 1;
                    let delay = Duration::from_millis(
                        e.retry_after_ms.unwrap_or((250 << failures).min(5000)),
                    );
                    if delay >= call.remaining()
                        || delay.as_millis() > self.0.config.retry.max_retry_after_ms.into()
                    {
                        return Err(e);
                    }
                    call.pause("getQueueTicket", delay).await?;
                }
                Err(e) => return Err(e),
            }
        }
    }
    pub async fn ticket(
        &self,
        ticket: &str,
        wait: Option<u64>,
        options: CallOptions,
    ) -> Result<Placement> {
        self.0
            .json(
                "getQueueTicket",
                Input::default().path("ticket", ticket).query("wait", wait),
                options,
            )
            .await
    }
    pub async fn cancel_ticket(&self, ticket: &str, options: CallOptions) -> Result<()> {
        self.0
            .void(
                "cancelQueueTicket",
                Input::default().path("ticket", ticket),
                options,
            )
            .await
    }
    pub async fn get(&self, id: &str, options: CallOptions) -> Result<Sandbox> {
        self.0.json("getSandbox", Input::id(id), options).await
    }
    pub async fn list(&self, options: ListOptions) -> Result<ListPage<Sandbox>> {
        let mut page: SandboxList = self
            .0
            .json("listSandboxes", options.input(), options.call)
            .await?;
        page.sandboxes.retain(|s| {
            options
                .labels
                .iter()
                .all(|(k, v)| s.labels.get(k) == Some(v))
        });
        Ok(ListPage {
            items: page.sandboxes,
            next_cursor: page.next_cursor.filter(|s| !s.is_empty()),
        })
    }
    pub fn iterate(self, mut options: ListOptions) -> impl Stream<Item = Result<Sandbox>> + 'a {
        options.call = options.call.bounded(Some(self.0.config.timeout));
        follow("listSandboxes", options.cursor.take(), move |cursor| {
            let page = ListOptions {
                cursor,
                ..options.clone()
            };
            async move { self.list(page).await }
        })
    }
    pub async fn stats(&self, options: CallOptions) -> Result<SandboxStats> {
        self.0
            .json("listSandboxes", Input::default().query("stats", 1), options)
            .await
    }
    pub async fn update(
        &self,
        id: &str,
        change: UpdateSandboxRequest,
        options: CallOptions,
    ) -> Result<Sandbox> {
        self.0
            .json("updateSandbox", Input::id(id).json(change)?, options)
            .await
    }
    pub async fn resolve(&self, id: &str, options: CallOptions) -> Result<ResolveResponse> {
        self.0.json("resolveSandbox", Input::id(id), options).await
    }
    pub async fn set_network(
        &self,
        id: &str,
        change: NetworkUpdateRequest,
        options: CallOptions,
    ) -> Result<NetworkUpdateResponse> {
        self.0
            .json("setSandboxNetwork", Input::id(id).json(change)?, options)
            .await
    }
    pub async fn delete(&self, id: &str, options: CallOptions) -> Result<bool> {
        self.0
            .deleted("deleteSandbox", Input::id(id), options)
            .await
    }
    pub async fn wait_until_running(
        &self,
        sandbox: impl Into<SandboxRef>,
        mut options: WaitOptions<'_>,
    ) -> Result<Sandbox> {
        options.call = options.call.bounded(Some(crate::POLL_TIMEOUT));
        let mut model = match sandbox.into() {
            SandboxRef::Id(id) => self.get(&id, options.call.clone()).await?,
            SandboxRef::Model(model) => *model,
        };
        let id = model.id.clone();
        loop {
            options.report(Progress::Sandbox(&model));
            match model.status.as_str() {
                "running" => return Ok(model),
                "failed" | "lost" | "destroyed" => {
                    return Err(Error::new(
                        "getSandbox",
                        "sandbox_ended",
                        0,
                        "sandbox ended",
                    ));
                }
                _ => options.pause("getSandbox").await?,
            }
            model = self.get(&id, options.call.clone()).await?;
        }
    }
}

impl<'a> Snapshots<'a> {
    pub async fn create(
        &self,
        sandbox: &str,
        request: CreateSnapshotRequest,
        mut options: WaitOptions<'_>,
    ) -> Result<Snapshot> {
        options.call = options.call.bounded(Some(crate::POLL_TIMEOUT));
        let mut create = options.call.clone();
        create.timeout = Some(crate::CREATE_TIMEOUT);
        let mut snapshot: Snapshot = self
            .0
            .json("createSnapshot", Input::id(sandbox).json(request)?, create)
            .await?;
        if options.wait == Some(false) {
            return Ok(snapshot);
        }
        let id = snapshot.id.clone();
        loop {
            options.report(Progress::Snapshot(&snapshot));
            match snapshot.status.as_str() {
                "ready" => return Ok(snapshot),
                "failed" => {
                    return Err(Error::new(
                        "getSnapshot",
                        "snapshot_failed",
                        0,
                        "snapshot failed",
                    ));
                }
                "deleted" => {
                    return Err(Error::new(
                        "getSnapshot",
                        "not_found",
                        404,
                        "snapshot deleted",
                    ));
                }
                _ => options.pause("getSnapshot").await?,
            }
            snapshot = self.get(&id, options.call.clone()).await?;
        }
    }
    pub async fn get(&self, id: &str, options: CallOptions) -> Result<Snapshot> {
        self.0.json("getSnapshot", Input::id(id), options).await
    }
    pub async fn delete(&self, id: &str, options: CallOptions) -> Result<bool> {
        self.0
            .deleted("deleteSnapshot", Input::id(id), options)
            .await
    }
    pub async fn list(&self, options: ListOptions) -> Result<ListPage<Snapshot>> {
        let page: SnapshotList = self
            .0
            .json("listSnapshots", options.input(), options.call)
            .await?;
        Ok(ListPage {
            items: page.snapshots,
            next_cursor: page.next_cursor.filter(|s| !s.is_empty()),
        })
    }
    pub fn iterate(self, mut options: ListOptions) -> impl Stream<Item = Result<Snapshot>> + 'a {
        options.call = options.call.bounded(Some(self.0.config.timeout));
        follow("listSnapshots", options.cursor.take(), move |cursor| {
            let page = ListOptions {
                cursor,
                ..options.clone()
            };
            async move { self.list(page).await }
        })
    }
    pub async fn restore(
        &self,
        snapshot: &str,
        mut spec: CreateSandboxRequest,
        mut options: WaitOptions<'_>,
    ) -> Result<Sandbox> {
        if spec.image.is_some() || spec.from_snapshot.is_some() {
            return Err(Error::caller(
                "restore takes a snapshot instead of an image",
            ));
        }
        options.call = options.call.bounded(Some(crate::POLL_TIMEOUT));
        spec.from_snapshot = Some(snapshot.into());
        let sandboxes = self.0.sandboxes();
        let (sandbox, owned) = sandboxes.place(spec, &mut options).await?;
        if options.wait == Some(false) {
            return Ok(sandbox);
        }
        let id = sandbox.id.clone();
        options.call.headers.clear();
        match sandboxes.wait_until_running(sandbox, options).await {
            Err(mut e) => {
                if owned {
                    let _ = sandboxes.delete(&id, CallOptions::cleanup()).await;
                } else {
                    e.sandbox_id = Some(self.0.redact(&id));
                }
                Err(e)
            }
            ok => ok,
        }
    }
}
