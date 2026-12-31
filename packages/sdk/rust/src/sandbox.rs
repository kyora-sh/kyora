use crate::{
    CallOptions, Client, Error, Input, Result, RetryOptions,
    error::Reason,
    http::{Cleanup, ResponseMode, decode, read},
    wire::*,
};
use bytes::Bytes;
use futures::stream::BoxStream;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, time::Duration};
use tokio::time::Instant;

pub(crate) const CREATE: &str = "createSandbox";

#[derive(Clone, Copy, Debug)]
pub struct Sandboxes<'a>(&'a Client);
#[derive(Clone, Copy, Debug)]
pub struct Snapshots<'a>(&'a Client);
impl Client {
    pub fn sandboxes(&self) -> Sandboxes<'_> {
        Sandboxes(self)
    }
    pub fn snapshots(&self) -> Snapshots<'_> {
        Snapshots(self)
    }
}

#[non_exhaustive]
#[derive(Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Placement {
    Queued(Box<QueueTicket>),
    Placed(Box<Sandbox>),
}

#[non_exhaustive]
#[derive(Debug)]
pub enum Progress<'a> {
    Replayed(Option<bool>),
    Queued(&'a QueueTicket),
    Sandbox(&'a Sandbox),
    Snapshot(&'a Snapshot),
}

/// what the flows below look at in a sandbox, a snapshot or a ticket
pub(crate) trait Model: Sized + Send + Sync {
    fn read(op: &'static str, status: u16, body: &Bytes) -> Result<Self>;
    fn id(&self) -> &str;
    fn status(&self) -> &str;
    /// the error of a wait that this model ends
    fn ended(&self, error: Error) -> Error {
        error
    }
}

macro_rules! models {
    ($($name:ident $id:ident),+) => {$(
        impl Model for $name {
            fn read(op: &'static str, status: u16, body: &Bytes) -> Result<Self> {
                decode(op, status, body)
            }
            fn id(&self) -> &str {
                &self.$id
            }
            fn status(&self) -> &str {
                &self.status
            }
        }
    )+};
}
models!(Sandbox id, Snapshot id, QueueTicket ticket);

/// a create's answer: a ticket to wait with, or the sandbox
pub(crate) enum Place<T, S> {
    Queued(T),
    Placed(S),
}

/// What reads the answers of a create or a wait and hears of its progress. The flow waits for each
/// report; one that fails ends it as an error does.
pub(crate) trait Audience: Send {
    type Ticket: Model;
    type Sandbox: Model;
    type Snapshot: Model;
    fn place(
        op: &'static str,
        status: u16,
        body: &Bytes,
    ) -> Result<Place<Self::Ticket, Self::Sandbox>>;
    fn replayed(&mut self, value: Option<bool>) -> impl Future<Output = Result<()>> + Send;
    fn queued(&mut self, ticket: &Self::Ticket) -> impl Future<Output = Result<()>> + Send;
    fn sandbox(&mut self, sandbox: &Self::Sandbox) -> impl Future<Output = Result<()>> + Send;
    fn snapshot(&mut self, snapshot: &Self::Snapshot) -> impl Future<Output = Result<()>> + Send;
}

/// the SDK's own types, and a callback that cannot fail
struct Typed<'a>(Option<ProgressCallback<'a>>);

impl Typed<'_> {
    fn report(&mut self, progress: Progress<'_>) -> Result<()> {
        if let Some(callback) = &mut self.0 {
            callback(progress)
        }
        Ok(())
    }
}

impl Audience for Typed<'_> {
    type Ticket = QueueTicket;
    type Sandbox = Sandbox;
    type Snapshot = Snapshot;
    fn place(op: &'static str, status: u16, body: &Bytes) -> Result<Place<QueueTicket, Sandbox>> {
        let (place, valid) = match decode(op, status, body)? {
            Placement::Queued(t) => {
                let valid = status == 202 && t.status == "queued" && !t.ticket.trim().is_empty();
                (Place::Queued(*t), valid)
            }
            Placement::Placed(s) => {
                let valid =
                    (status != 202 || op == CREATE) && s.status != "queued" && !s.id.is_empty();
                (Place::Placed(*s), valid)
            }
        };
        if !valid {
            return Err(Error::bad(op, status));
        }
        Ok(place)
    }
    async fn replayed(&mut self, value: Option<bool>) -> Result<()> {
        self.report(Progress::Replayed(value))
    }
    async fn queued(&mut self, ticket: &QueueTicket) -> Result<()> {
        self.report(Progress::Queued(ticket))
    }
    async fn sandbox(&mut self, sandbox: &Sandbox) -> Result<()> {
        self.report(Progress::Sandbox(sandbox))
    }
    async fn snapshot(&mut self, snapshot: &Snapshot) -> Result<()> {
        self.report(Progress::Snapshot(snapshot))
    }
}

#[derive(Debug, Default)]
pub struct TicketOptions {
    pub wait: Option<u64>,
    pub call: CallOptions,
}

redacted_debug!(WaitOptions<'_>);

pub type ProgressCallback<'a> = Box<dyn FnMut(Progress<'_>) + Send + 'a>;

#[derive(Default)]
pub struct WaitOptions<'a> {
    pub call: CallOptions,
    pub interval: Option<Duration>,
    pub idempotency_key: Option<String>,
    pub wait: Option<bool>,
    pub on_progress: Option<ProgressCallback<'a>>,
}

/// `WaitOptions` for any audience
pub(crate) struct Wait<A> {
    pub call: CallOptions,
    pub interval: Option<Duration>,
    pub key: Option<String>,
    pub wait: Option<bool>,
    pub audience: A,
}

impl<'a> From<WaitOptions<'a>> for Wait<Typed<'a>> {
    fn from(options: WaitOptions<'a>) -> Self {
        Self {
            call: options.call,
            interval: options.interval,
            key: options.idempotency_key,
            wait: options.wait,
            audience: Typed(options.on_progress),
        }
    }
}

impl<A> Wait<A> {
    async fn pause(&mut self, op: &'static str) -> Result<()> {
        let delay = self.interval.unwrap_or(Duration::from_secs(1));
        if delay >= self.call.remaining() {
            return Err(Error::timeout(op));
        }
        self.interval = Some(delay.saturating_mul(2).min(Duration::from_secs(5)));
        self.call.pause(op, delay).await
    }
}

pub(crate) async fn look<M: Model>(
    client: &Client,
    op: &'static str,
    input: Input,
    options: CallOptions,
) -> Result<M> {
    let call = options.bounded(Some(client.config.timeout));
    client
        .request(
            op,
            input,
            &call,
            ResponseMode::Standard,
            |r, _| async move {
                let status = r.status().as_u16();
                M::read(op, status, &read(op, r).await?)
            },
        )
        .await
}

#[derive(Clone, Debug, Default)]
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

#[non_exhaustive]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListPage<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

pub(crate) fn follow<'a, T, F, Fut>(
    op: &'static str,
    mut cursor: Option<String>,
    mut fetch: F,
) -> BoxStream<'a, Result<T>>
where
    T: Send + 'a,
    F: FnMut(Option<String>) -> Fut + Send + 'a,
    Fut: Future<Output = Result<ListPage<T>>> + Send + 'a,
{
    Box::pin(async_stream::try_stream! {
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
    })
}

#[non_exhaustive]
#[derive(Debug, Deserialize)]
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
        options: WaitOptions<'_>,
    ) -> Result<Sandbox> {
        if options.wait.is_some() || options.interval.is_some() {
            return Err(Error::caller(
                "sandbox creation takes wait in the spec and has no poll interval",
            ));
        }
        let (body, seconds) = self.body(spec)?;
        let placed = self.place(body, seconds, &mut options.into()).await;
        placed.map(|(sandbox, _)| sandbox)
    }

    /// a create's body, and the seconds it may wait in line
    fn body(&self, mut spec: CreateSandboxRequest) -> Result<(Input, Option<i64>)> {
        if spec.region.is_none() {
            spec.region.clone_from(&self.0.config.region)
        }
        let seconds = spec.wait;
        Ok((Input::default().json(spec)?, seconds))
    }

    pub(crate) fn removal(&self, id: &str) -> Cleanup {
        let client = self.0.clone();
        let id = id.to_owned();
        let options = CallOptions {
            timeout: Some(client.limits.sandbox_delete),
            ..Default::default()
        };
        Cleanup::new(async move { client.sandboxes().delete(&id, options).await.map(drop) })
            .counted(self.0)
    }

    /// The error of a call that has its sandbox already: one it made itself is deleted, one that may
    /// still run is named.
    async fn taken_back(
        &self,
        mut error: Error,
        id: &str,
        cleanup: Option<Cleanup>,
        deadline: Option<Instant>,
    ) -> Error {
        let deleted = match cleanup {
            // the caller's own failure comes out at once, before anybody knows how the delete ends
            #[cfg(feature = "bindings")]
            Some(_) if error.reason() == Some(&Reason::Failed) => false,
            Some(cleanup) => cleanup.finish(true, deadline).await,
            None => false,
        };
        if !deleted {
            error.sandbox_id = Some(self.0.redact(id));
        }
        error
    }

    /// a sandbox, and whether this call made it
    pub(crate) async fn place<A: Audience>(
        &self,
        body: Input,
        seconds: Option<i64>,
        wait: &mut Wait<A>,
    ) -> Result<(A::Sandbox, bool)> {
        let key = wait.call.key(wait.key.as_deref(), &body.headers)?;
        if let Some(key) = &key {
            wait.call
                .headers
                .insert("idempotency-key".into(), key.clone());
        }
        let seconds = seconds
            .filter(|s| *s > 0)
            .map_or(crate::CREATE_TIMEOUT.as_secs(), |s| {
                s as u64 + crate::QUEUE_GRACE.as_secs()
            });
        let call = wait
            .call
            .clone()
            .bounded(Some(Duration::from_secs(seconds)));
        let (place, replayed) = self
            .0
            .request(
                CREATE,
                body,
                &call,
                ResponseMode::Standard,
                |r, _| async move {
                    let replayed = r
                        .headers()
                        .get("idempotent-replayed")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.trim().to_ascii_lowercase().parse().ok());
                    let status = r.status().as_u16();
                    let place = A::place(CREATE, status, &read(CREATE, r).await?)?;
                    Ok((place, replayed))
                },
            )
            .await?;
        let owned = key.is_none() || replayed == Some(false);
        let deadline = call.deadline;
        let ticket = match place {
            Place::Queued(ticket) => ticket,
            Place::Placed(sandbox) => {
                let cleanup = owned.then(|| self.removal(sandbox.id()));
                let told = wait.audience.replayed(replayed);
                if let Err(error) = call.race(CREATE, told).await {
                    let id = sandbox.id();
                    return Err(self.taken_back(error, id, cleanup, deadline).await);
                }
                if let Some(cleanup) = cleanup {
                    cleanup.disarm();
                }
                return Ok((sandbox, owned));
            }
        };
        let cleanup = owned.then(|| {
            let client = self.0.clone();
            let ticket = ticket.id().to_owned();
            let options = CallOptions {
                timeout: Some(client.limits.cleanup),
                ..Default::default()
            };
            Cleanup::new(async move { client.sandboxes().cancel_ticket(&ticket, options).await })
                .counted(self.0)
        });
        let result = async {
            let told = wait.audience.replayed(replayed);
            call.race(CREATE, told).await?;
            self.wait_in_line(ticket, call, &mut wait.audience).await
        }
        .await;
        if let Some(cleanup) = cleanup {
            cleanup.finish(result.is_err(), deadline).await;
        }
        result.map(|sandbox| (sandbox, owned))
    }

    async fn wait_in_line<A: Audience>(
        &self,
        first: A::Ticket,
        mut call: CallOptions,
        audience: &mut A,
    ) -> Result<A::Sandbox> {
        call.race(CREATE, audience.queued(&first)).await?;
        let cap = self.0.retry_after_cap(&call);
        call.retry = Some(RetryOptions::DISABLED);
        call.headers.clear();
        let mut failures = 0;
        loop {
            let left = call.remaining();
            if left <= Duration::from_secs(1) {
                return Err(Error::timeout(CREATE));
            }
            let wait = left.as_secs().saturating_sub(1).clamp(1, 25);
            let mut poll = call.clone();
            poll.timeout = Some(Duration::from_secs(wait + 30));
            let options = TicketOptions {
                wait: Some(wait),
                call: poll,
            };
            match self.poll::<A>(first.id(), options).await {
                Ok(Place::Placed(sandbox)) => return Ok(sandbox),
                Ok(Place::Queued(ticket)) => {
                    call.race(CREATE, audience.queued(&ticket)).await?;
                    failures = 0;
                }
                Err(e)
                    if failures < 8
                        && e.retryable
                        && (matches!(e.status, 502 | 504)
                            || matches!(e.code.as_str(), "network_error" | "do_reset")
                            || e.code.starts_with("http_")) =>
                {
                    failures += 1;
                    let delay = Duration::from_millis(
                        e.retry_after_ms.unwrap_or((250 << failures).min(5000)),
                    );
                    if e.retry_after_ms.is_some() && (delay >= call.remaining() || delay > cap) {
                        return Err(e);
                    }
                    let paused = call.pause("getQueueTicket", delay).await;
                    paused.map_err(|e| e.because(Reason::InLine))?;
                }
                Err(e) => return Err(e),
            }
        }
    }
    async fn poll<A: Audience>(
        &self,
        ticket: &str,
        options: TicketOptions,
    ) -> Result<Place<A::Ticket, A::Sandbox>> {
        const OP: &str = "getQueueTicket";
        let input = Input::default()
            .path("ticket", ticket)
            .query("wait", options.wait);
        let call = options.call.bounded(Some(self.0.config.timeout));
        self.0
            .request(
                OP,
                input,
                &call,
                ResponseMode::Standard,
                |r, _| async move {
                    let status = r.status().as_u16();
                    A::place(OP, status, &read(OP, r).await?)
                },
            )
            .await
    }
    pub async fn ticket(&self, ticket: &str, options: TicketOptions) -> Result<Placement> {
        Ok(match self.poll::<Typed<'_>>(ticket, options).await? {
            Place::Queued(ticket) => Placement::Queued(Box::new(ticket)),
            Place::Placed(sandbox) => Placement::Placed(Box::new(sandbox)),
        })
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
    pub fn iterate(self, mut options: ListOptions) -> BoxStream<'a, Result<Sandbox>> {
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
        if options.idempotency_key.is_some() || options.wait.is_some() {
            return Err(Error::caller(
                "wait_until_running does not take a key or wait flag",
            ));
        }
        let model = match sandbox.into() {
            SandboxRef::Id(id) => self.get(&id, options.call.clone()).await?,
            SandboxRef::Model(model) => *model,
        };
        self.running(model, options.into()).await
    }

    pub(crate) async fn running<A: Audience>(
        &self,
        mut model: A::Sandbox,
        mut wait: Wait<A>,
    ) -> Result<A::Sandbox> {
        const OP: &str = "getSandbox";
        let id = model.id().to_owned();
        loop {
            let told = wait.audience.sandbox(&model);
            wait.call.race(OP, told).await?;
            match model.status() {
                "running" => return Ok(model),
                "failed" | "lost" | "destroyed" => {
                    let error = Error::new(OP, "sandbox_ended", 0, "sandbox ended");
                    return Err(model.ended(error));
                }
                _ => wait.pause(OP).await?,
            }
            model = look(self.0, OP, Input::id(&id), wait.call.clone()).await?;
        }
    }
}

impl<'a> Snapshots<'a> {
    pub async fn create(
        &self,
        sandbox: &str,
        request: CreateSnapshotRequest,
        options: WaitOptions<'_>,
    ) -> Result<Snapshot> {
        if options.idempotency_key.is_some() {
            return Err(Error::caller(
                "snapshot creation does not take an idempotency key",
            ));
        }
        let body = Input::id(sandbox).json(request)?;
        self.taken(body, options.into()).await
    }

    pub(crate) async fn taken<A: Audience>(
        &self,
        body: Input,
        mut wait: Wait<A>,
    ) -> Result<A::Snapshot> {
        const OP: &str = "getSnapshot";
        wait.call = wait.call.bounded(Some(crate::POLL_TIMEOUT));
        let mut create = wait.call.clone();
        create.timeout = Some(crate::CREATE_TIMEOUT);
        let mut snapshot: A::Snapshot = look(self.0, "createSnapshot", body, create).await?;
        if wait.wait == Some(false) {
            return Ok(snapshot);
        }
        wait.call = wait.call.polls();
        let id = snapshot.id().to_owned();
        loop {
            let told = wait.audience.snapshot(&snapshot);
            wait.call.race(OP, told).await?;
            match snapshot.status() {
                "ready" => return Ok(snapshot),
                "failed" => {
                    let error = Error::new(OP, "snapshot_failed", 0, "snapshot failed");
                    return Err(snapshot.ended(error));
                }
                "deleted" => {
                    let error = Error::new(OP, "not_found", 404, "snapshot deleted");
                    return Err(snapshot.ended(error));
                }
                _ => wait.pause(OP).await?,
            }
            snapshot = look(self.0, OP, Input::id(&id), wait.call.clone()).await?;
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
    pub fn iterate(self, mut options: ListOptions) -> BoxStream<'a, Result<Snapshot>> {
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
        options: WaitOptions<'_>,
    ) -> Result<Sandbox> {
        if spec.image.is_some() || spec.from_snapshot.is_some() {
            return Err(Error::caller(
                "restore takes a snapshot instead of an image",
            ));
        }
        spec.from_snapshot = Some(snapshot.into());
        let (body, seconds) = self.0.sandboxes().body(spec)?;
        let restored = self.restored(body, seconds, options.into()).await;
        restored.map(|(sandbox, _)| sandbox)
    }

    /// a sandbox, and whether this call made it
    pub(crate) async fn restored<A: Audience>(
        &self,
        body: Input,
        seconds: Option<i64>,
        mut wait: Wait<A>,
    ) -> Result<(A::Sandbox, bool)> {
        wait.call = wait.call.bounded(Some(crate::POLL_TIMEOUT));
        let sandboxes = self.0.sandboxes();
        let (sandbox, owned) = sandboxes.place(body, seconds, &mut wait).await?;
        if wait.wait == Some(false) {
            return Ok((sandbox, owned));
        }
        let cleanup = owned.then(|| sandboxes.removal(sandbox.id()));
        let id = sandbox.id().to_owned();
        let deadline = wait.call.deadline;
        wait.call = wait.call.polls().bounded(Some(crate::POLL_TIMEOUT));
        match sandboxes.running(sandbox, wait).await {
            Ok(sandbox) => {
                if let Some(cleanup) = cleanup {
                    cleanup.disarm();
                }
                Ok((sandbox, owned))
            }
            Err(error) => Err(sandboxes.taken_back(error, &id, cleanup, deadline).await),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CancellationToken, ClientOptions};
    use serde_json::{Value, json};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        sync::mpsc,
    };

    /// fails at the report of this name, or never ends it and says that it was reached
    struct Stops {
        at: &'static str,
        stuck: Option<CancellationToken>,
    }

    impl Stops {
        async fn report(&self, name: &str) -> Result<()> {
            if self.at != name {
                return Ok(());
            }
            let Some(reached) = &self.stuck else {
                return Err(Error::caller("stop"));
            };
            reached.cancel();
            std::future::pending().await
        }
    }

    impl Audience for Stops {
        type Ticket = QueueTicket;
        type Sandbox = Sandbox;
        type Snapshot = Snapshot;
        fn place(
            op: &'static str,
            status: u16,
            body: &Bytes,
        ) -> Result<Place<QueueTicket, Sandbox>> {
            Typed::place(op, status, body)
        }
        async fn replayed(&mut self, _: Option<bool>) -> Result<()> {
            self.report("replayed").await
        }
        async fn queued(&mut self, _: &QueueTicket) -> Result<()> {
            self.report("queued").await
        }
        async fn sandbox(&mut self, _: &Sandbox) -> Result<()> {
            self.report("sandbox").await
        }
        async fn snapshot(&mut self, _: &Snapshot) -> Result<()> {
            self.report("snapshot").await
        }
    }

    /// a client whose first request gets this answer and every other one `{}`, and what it asks
    async fn serve(
        status: u16,
        body: Value,
        others: u16,
    ) -> (Client, mpsc::UnboundedReceiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client::new(ClientOptions {
            base_url: format!("http://{}", listener.local_addr().unwrap()),
            ..Default::default()
        });
        let (seen, targets) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut answer = (status, body.to_string());
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = vec![0; 8192];
                let size = socket.read(&mut head).await.unwrap();
                let head = String::from_utf8_lossy(&head[..size]).into_owned();
                let (status, body) = std::mem::replace(&mut answer, (others, "{}".into()));
                let size = body.len();
                let reply = format!(
                    "HTTP/1.1 {status} X\r\ncontent-length: {size}\r\nconnection: close\r\n\r\n{body}"
                );
                let target = head.split(" HTTP/").next().unwrap_or_default();
                seen.send(target.to_owned()).unwrap();
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (client.unwrap(), targets)
    }

    fn sandbox() -> Value {
        let sandbox = Sandbox {
            id: "s".into(),
            status: "starting".into(),
            ..Default::default()
        };
        json!(sandbox)
    }

    fn ticket() -> Value {
        let ticket = QueueTicket {
            ticket: "t".into(),
            status: "queued".into(),
            ..Default::default()
        };
        json!(ticket)
    }

    fn wait(at: &'static str, key: Option<&str>) -> Wait<Stops> {
        Wait {
            call: CallOptions::default(),
            interval: None,
            key: key.map(str::to_owned),
            wait: None,
            audience: Stops { at, stuck: None },
        }
    }

    /// an answer that names something, a report that hears of it, and the request that takes it back
    fn owned() -> [(u16, Value, &'static str, &'static str); 4] {
        [
            (201, sandbox(), "replayed", "DELETE /v1/sandboxes/s"),
            (201, sandbox(), "sandbox", "DELETE /v1/sandboxes/s"),
            (202, ticket(), "replayed", "DELETE /v1/queue/t"),
            (202, ticket(), "queued", "DELETE /v1/queue/t"),
        ]
    }

    async fn asked(targets: &mut mpsc::UnboundedReceiver<String>, expected: [&str; 2]) {
        for expected in expected {
            let target = tokio::time::timeout(Duration::from_secs(5), targets.recv());
            assert_eq!(target.await.unwrap().unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn a_report_that_fails_takes_back_what_the_call_owns() {
        for (status, body, at, cleanup) in owned() {
            let (client, mut targets) = serve(status, body, 200).await;
            let snapshots = client.snapshots();
            let restored = snapshots.restored(Input::default(), None, wait(at, None));
            let error = restored.await.err().unwrap();
            assert_eq!(error.message, "stop");
            asked(&mut targets, ["POST /v1/sandboxes", cleanup]).await;
        }
    }

    #[tokio::test]
    async fn a_report_that_never_ends_holds_up_neither_a_cancel_nor_a_drop() {
        for (status, body, at, cleanup) in owned() {
            for dropped in [true, false] {
                let (client, mut targets) = serve(status, body.clone(), 200).await;
                let mut wait = wait(at, None);
                let reached = if dropped {
                    CancellationToken::new()
                } else {
                    wait.call.cancel.clone()
                };
                wait.audience.stuck = Some(reached.clone());
                let snapshots = client.snapshots();
                let mut restored = Box::pin(snapshots.restored(Input::default(), None, wait));
                if dropped {
                    tokio::select! {
                        _ = &mut restored => panic!("the report ended"),
                        _ = reached.cancelled() => drop(restored),
                    }
                } else {
                    let ended = tokio::time::timeout(Duration::from_secs(5), restored);
                    let error = ended.await.unwrap().err().unwrap();
                    assert_eq!(error.code, "cancelled");
                }
                asked(&mut targets, ["POST /v1/sandboxes", cleanup]).await;
            }
        }
    }

    #[tokio::test]
    async fn a_report_that_fails_names_a_sandbox_that_may_still_run() {
        for at in ["replayed", "sandbox"] {
            // somebody else's, or not deleted
            for (key, header, deletes, named, requests) in [
                (Some("k"), None, 200, Some("s"), 1),
                (None, Some("k"), 200, Some("s"), 1),
                (None, None, 403, Some("s"), 2),
                (None, None, 200, None, 2),
            ] {
                let (client, mut targets) = serve(201, sandbox(), deletes).await;
                let snapshots = client.snapshots();
                let mut body = Input::default();
                if let Some(key) = header {
                    body.headers.insert("Idempotency-Key".into(), key.into());
                }
                let restored = snapshots.restored(body, None, wait(at, key));
                let error = restored.await.err().unwrap();
                assert_eq!(error.message, "stop");
                assert_eq!(error.sandbox_id.as_deref(), named, "{at} {deletes}");
                let asked = std::iter::from_fn(|| targets.try_recv().ok());
                assert_eq!(asked.count(), requests, "{at} {deletes}");
            }
        }
    }
}
