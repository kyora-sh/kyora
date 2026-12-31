//! What the Python and Node packages call beyond the published API. Behind the `bindings` feature;
//! it may change in any release.

pub use crate::{
    error::{Break, Reason},
    http::{Cleanups, Counted, Limits},
    transfer::Destination,
};

use crate::{
    ByteStream, CallOptions, CancellationToken, Client, ClientOptions, Error, ExecEvent,
    ExecOptions, Input, POLL_TIMEOUT, Result, STREAM_TIMEOUT, Truncated, Upload, UploadOptions,
    exec::Start,
    http::{BodyKind, Cleanup, ResponseMode, operation, read, sealed},
    sandbox::{Audience, CREATE, Model, Place, Wait, look},
    transfer::AfterCancel,
};
use bytes::Bytes;
use futures::{
    Stream, StreamExt, TryStreamExt,
    future::BoxFuture,
    stream::{self, BoxStream},
};
use http::Extensions;
use reqwest::{StatusCode, header::HeaderMap};
use serde::Deserialize;
use serde_json::{Value, error::Category, value::RawValue};
use std::{
    collections::VecDeque,
    error::Error as _,
    fmt,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

const JSON: &str = "application/json";

/// The caller's own code failed. That ends the call and nothing is tried again. The caller keeps
/// what was raised.
#[derive(Clone, Copy, Debug)]
pub struct Failed;

/// why the caller's own HTTP client gave no answer, or only a part of it
#[derive(Clone, Debug)]
pub enum Broken {
    /// the connection was lost, in that client's words
    Lost(String),
    Failed(Failed),
}

impl fmt::Display for Broken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Lost(detail) => f.write_str(detail),
            Self::Failed(_) => f.write_str("a callback failed"),
        }
    }
}

impl std::error::Error for Broken {}

/// The caller's own data for a request or an upload. When it fails, the call ends as `Failed`.
pub fn given_stream(
    data: impl Stream<Item = Result<Bytes, Broken>> + Send + 'static,
) -> ByteStream {
    Box::pin(data.map_err(|_| Error::failed()))
}

/// an answer of the caller's own HTTP client
pub struct Fetched {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: BoxStream<'static, Result<Bytes, Broken>>,
    /// `Bindings::answer` hands them on with the response
    pub extensions: Extensions,
}

/// sends one request: retries, deadlines and redirects are not its concern
pub type Fetch =
    Arc<dyn Fn(reqwest::Request) -> BoxFuture<'static, Result<Fetched, Broken>> + Send + Sync>;

#[derive(Default)]
pub struct Setup {
    /// proxies and certificates
    pub http: reqwest::ClientBuilder,
    /// Sends the HEAD requests and those for an object instead of `http`, and decodes nothing. A client
    /// that decodes answers takes the length and the encoding out of their headers, and a HEAD is asked
    /// for just these. An object comes as it was stored, because a decoder can stop after the first part
    /// of one that was put together.
    pub heads: Option<reqwest::ClientBuilder>,
    /// sends the requests instead of `http`
    pub fetch: Option<Fetch>,
    pub limits: Limits,
}

/// an answer as the server sent it
pub struct Reply {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Bytes,
}

pub enum Command {
    /// a request as the caller wrote it, resumable and with this key in it
    Run {
        body: Bytes,
        key: String,
        /// the bytes of its stdin, which give the first line more time
        stdin: usize,
    },
    /// a command that was started before, by its id
    Attach(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stdio {
    Stdout,
    Stderr,
}

/// The chunks of output that came together. The host takes one after the other and is done with one
/// when it asks for the next.
pub struct Batch {
    left: Mutex<Left>,
    cancel: CancellationToken,
}

#[derive(Default)]
struct Left {
    waiting: VecDeque<(Stdio, Vec<u8>)>,
    held: Option<(Stdio, usize)>,
}

impl Batch {
    /// Nothing at the end, and nothing any more once the call was cancelled or has ended.
    pub fn next(&self) -> Option<(Stdio, Vec<u8>)> {
        let mut left = self.lock();
        left.held = None;
        if self.cancel.is_cancelled() {
            return None;
        }
        let chunk = left.waiting.pop_front()?;
        left.held = Some((chunk.0, chunk.1.len()));
        Some(chunk)
    }
    fn lock(&self) -> MutexGuard<'_, Left> {
        self.left.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn size((stdio, data): &(Stdio, Vec<u8>)) -> (Stdio, usize) {
    (*stdio, data.len())
}

/// when it ends or is dropped, the host gets no more chunks
struct Handed(Arc<Batch>);
impl Handed {
    fn end(self) -> Left {
        std::mem::take(&mut *self.0.lock())
    }
}
impl Drop for Handed {
    fn drop(&mut self) {
        self.0.lock().waiting.clear();
    }
}

/// Gets output as it comes, and is done when it has taken all chunks. Nothing more is read before; one
/// that is dropped was cancelled or is past the deadline.
pub type Write<'a> =
    Box<dyn FnMut(Arc<Batch>) -> BoxFuture<'static, Result<(), Failed>> + Send + 'a>;

pub struct Output<'a> {
    pub write: Write<'a>,
    /// an error's offsets leave out the chunk that the host was not done with
    pub queued: bool,
}

pub struct Exited {
    /// the exit frame as the server sent it
    pub exit: Value,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: Truncated,
    pub exec_id: Option<String>,
    pub key: Option<String>,
}

/// A sandbox, a snapshot or a ticket as the server sent it. Only the id is asked for: what else it
/// has or lacks is for the caller to judge.
#[derive(Clone, PartialEq, Eq)]
pub struct Seen {
    /// of a ticket, the ticket
    pub id: String,
    pub status: String,
    pub body: Bytes,
}

/// a sandbox to wait for: by its id, or as it was last seen
pub enum Subject {
    Id(String),
    Seen(Seen),
}

/// what a create or a wait reports, in the order it happens
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// whether the server says that an earlier request under this key made the sandbox
    Replayed(Option<bool>),
    Queued(Seen),
    Sandbox(Seen),
    Snapshot(Seen),
}

/// Gets each event. The call goes on once it is done; one that is dropped was cancelled or is past
/// the deadline.
pub type Report<'a> = Box<dyn FnMut(Event) -> BoxFuture<'static, Result<(), Failed>> + Send + 'a>;

#[derive(Default)]
pub struct Waiting<'a> {
    pub call: CallOptions,
    pub interval: Option<Duration>,
    pub idempotency_key: Option<String>,
    /// false: a restore or a snapshot is not waited for
    pub wait: Option<bool>,
    pub report: Option<Report<'a>>,
}

impl<'a> From<Waiting<'a>> for Wait<Raw<'a>> {
    fn from(waiting: Waiting<'a>) -> Self {
        Self {
            call: waiting.call,
            interval: waiting.interval,
            key: waiting.idempotency_key,
            wait: waiting.wait,
            audience: Raw(waiting.report),
        }
    }
}

/// A sandbox its caller has not taken yet. One that this call made is deleted when it is dropped
/// without `keep`, also outside of the runtime.
pub struct Owed {
    sandbox: Seen,
    removal: Option<Cleanup>,
}

impl Owed {
    fn new(client: &Client, (sandbox, owned): (Seen, bool)) -> Self {
        Self {
            removal: owned.then(|| client.sandboxes().removal(&sandbox.id)),
            sandbox,
        }
    }
    pub fn sandbox(&self) -> &Seen {
        &self.sandbox
    }
    /// the caller has it now
    pub fn keep(self) -> Seen {
        if let Some(removal) = self.removal {
            removal.disarm();
        }
        self.sandbox
    }
}

redacted_debug!(
    Fetched,
    Setup,
    Reply,
    Command,
    Output<'_>,
    Exited,
    Seen,
    Subject,
    Waiting<'_>,
    Owed
);

#[derive(Default, Deserialize)]
#[serde(default)]
struct Peek {
    id: Value,
    status: Value,
    ticket: Value,
}

impl Peek {
    fn new(op: &'static str, status: u16, body: &Bytes) -> Result<Self> {
        let json: &[u8] = if body.is_empty() { b"null" } else { body };
        serde_json::from_slice(json).map_err(|error| match error.classify() {
            Category::Data => unexpected(op, status, body),
            _ => Error::bad(op, status).because(Reason::Unreadable),
        })
    }
    fn seen(&self, op: &'static str, status: u16, id: &Value, body: &Bytes) -> Result<Seen> {
        let id = id.as_str().filter(|id| !id.trim().is_empty());
        Ok(Seen {
            id: id.ok_or_else(|| unexpected(op, status, body))?.into(),
            status: self.status.as_str().unwrap_or_default().into(),
            body: body.clone(),
        })
    }
}

fn unexpected(op: &'static str, status: u16, body: &Bytes) -> Error {
    Error::bad(op, status).because(Reason::Unexpected(body.clone()))
}

impl Model for Seen {
    fn read(op: &'static str, status: u16, body: &Bytes) -> Result<Self> {
        let peek = Peek::new(op, status, body)?;
        peek.seen(op, status, &peek.id, body)
    }
    fn id(&self) -> &str {
        &self.id
    }
    fn status(&self) -> &str {
        &self.status
    }
    fn ended(&self, error: Error) -> Error {
        error.because(Reason::Ended(self.clone()))
    }
}

/// the answers as they came, and a report that is awaited and can fail
pub(crate) struct Raw<'a>(Option<Report<'a>>);

impl Raw<'_> {
    async fn tell(&mut self, event: Event) -> Result<()> {
        let Some(report) = &mut self.0 else {
            return Ok(());
        };
        report(event).await.map_err(|Failed| Error::failed())
    }
}

impl Audience for Raw<'_> {
    type Ticket = Seen;
    type Sandbox = Seen;
    type Snapshot = Seen;
    /// a create may answer 202 with a sandbox that starts, a poll's 202 is always a ticket
    fn place(op: &'static str, status: u16, body: &Bytes) -> Result<Place<Seen, Seen>> {
        let peek = Peek::new(op, status, body)?;
        if status == 202 && peek.status == "queued" {
            let ticket = peek.seen(op, status, &peek.ticket, body)?;
            return Ok(Place::Queued(ticket));
        }
        if status == 202 && op != CREATE {
            return Err(unexpected(op, status, body));
        }
        peek.seen(op, status, &peek.id, body).map(Place::Placed)
    }
    async fn replayed(&mut self, value: Option<bool>) -> Result<()> {
        self.tell(Event::Replayed(value)).await
    }
    async fn queued(&mut self, ticket: &Seen) -> Result<()> {
        self.tell(Event::Queued(ticket.clone())).await
    }
    async fn sandbox(&mut self, sandbox: &Seen) -> Result<()> {
        self.tell(Event::Sandbox(sandbox.clone())).await
    }
    async fn snapshot(&mut self, snapshot: &Seen) -> Result<()> {
        self.tell(Event::Snapshot(snapshot.clone())).await
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Bindings<'a>(&'a Client);

impl Client {
    pub fn with_setup(config: ClientOptions, setup: Setup) -> Result<Self> {
        let mut client = Self::build(config, sealed(setup.http)?)?;
        client.heads = setup.heads.map(sealed).transpose()?;
        client.fetch = setup.fetch;
        client.limits = setup.limits;
        Ok(client)
    }
    /// a client of its own, with its own cleanups, over the connections of this one
    pub fn beside(&self, config: ClientOptions, limits: Limits) -> Result<Self> {
        let mut client = Self::build(config, self.http.clone())?;
        client.heads = self.heads.clone();
        client.limits = limits;
        Ok(client)
    }
    /// the same client for one call, which sends and counts its cleanups on its own
    pub fn branch(&self, fetch: Option<Fetch>, cleanups: Cleanups) -> Self {
        let mut client = self.clone();
        client.fetch = fetch;
        client.running = cleanups;
        client.sent = client.sent.map(|_| Default::default());
        client
    }
    /// The caller has another way to send a call. One ends at once and as `Reason::Fallback` when there
    /// is no TLS with the server, as long as nothing of it can have been sent. An object with any
    /// encoding is a `Reason::Encoded`, not data, and so is another answer that is not decoded here.
    pub fn with_fallback(mut self) -> Self {
        self.sent = Some(Default::default());
        self
    }
    pub fn bindings(&self) -> Bindings<'_> {
        Bindings(self)
    }
}

impl Bindings<'_> {
    /// one operation, its answer read whole and not looked into
    pub async fn reply(self, id: &str, input: Input, options: CallOptions) -> Result<Reply> {
        let op = operation(id)?;
        let streamed =
            op.method != "HEAD" && matches!(op.output, BodyKind::Binary | BodyKind::Ndjson);
        let call = options.bounded(if streamed {
            STREAM_TIMEOUT
        } else {
            Some(self.0.config.timeout)
        });
        let mode = ResponseMode::Standard;
        self.0
            .request(op.id, input, &call, mode, |response, attempt| async move {
                self.0.decoded(op.id, &response, attempt)?;
                Ok(Reply {
                    status: response.status().as_u16(),
                    headers: response.headers().clone(),
                    body: read(op.id, response).await?,
                })
            })
            .await
    }
    /// The answer to one operation, its body not begun. Whoever reads that sees to the deadline.
    pub async fn answer(
        self,
        id: &str,
        input: Input,
        options: CallOptions,
    ) -> Result<reqwest::Response> {
        Ok(self.0.answer(operation(id)?.id, input, options).await?.0)
    }
    /// a text of the caller's own HTTP client without the token
    pub fn redacted(self, text: &str) -> String {
        self.0.redact(text)
    }
    /// a delete, false when nothing was there
    pub async fn deleted(self, id: &str, input: Input, options: CallOptions) -> Result<bool> {
        self.0.deleted(id, input, options).await
    }
    /// Uploads, and hands the last answer out as it came. A cancel ends the call at once, and the
    /// abort of an upload in parts goes on without it. One that comes during the abort leaves the
    /// error as it is.
    pub async fn upload(
        self,
        to: Destination<'_>,
        data: Upload,
        options: UploadOptions,
    ) -> Result<Bytes> {
        let answer: Box<RawValue> = to.upload(self.0, data, options, AfterCancel::Leave).await?;
        Ok(Bytes::copy_from_slice(answer.get().as_bytes()))
    }
    /// `seconds` is the wait in the body, which gives the call more time
    pub async fn create(
        self,
        body: Bytes,
        seconds: Option<i64>,
        waiting: Waiting<'_>,
    ) -> Result<Owed> {
        let body = Input::default().bytes(body, JSON);
        let sandboxes = self.0.sandboxes();
        let placed = sandboxes.place(body, seconds, &mut waiting.into()).await;
        self.shown(placed).map(|placed| Owed::new(self.0, placed))
    }
    /// a create whose body names a snapshot, and the wait until its sandbox runs
    pub async fn restore(
        self,
        body: Bytes,
        seconds: Option<i64>,
        waiting: Waiting<'_>,
    ) -> Result<Owed> {
        let body = Input::default().bytes(body, JSON);
        let snapshots = self.0.snapshots();
        let restored = snapshots.restored(body, seconds, waiting.into()).await;
        self.shown(restored).map(|placed| Owed::new(self.0, placed))
    }
    pub async fn snapshot(self, sandbox: &str, body: Bytes, waiting: Waiting<'_>) -> Result<Seen> {
        let body = Input::id(sandbox).bytes(body, JSON);
        self.shown(self.0.snapshots().taken(body, waiting.into()).await)
    }
    /// waits until a sandbox runs
    pub async fn wait(self, sandbox: Subject, mut waiting: Waiting<'_>) -> Result<Seen> {
        waiting.call = waiting.call.bounded(Some(POLL_TIMEOUT));
        let sandbox = match sandbox {
            Subject::Seen(seen) => seen,
            Subject::Id(id) => {
                let call = waiting.call.clone();
                self.shown(look(self.0, "getSandbox", Input::id(&id), call).await)?
            }
        };
        let sandboxes = self.0.sandboxes();
        self.shown(sandboxes.running(sandbox, waiting.into()).await)
    }
    /// no token in the answers that an error keeps
    fn shown<T>(self, result: Result<T>) -> Result<T> {
        result.map_err(|mut error| {
            if let Some(Reason::Unexpected(body) | Reason::Ended(Seen { body, .. })) =
                &mut error.notes().reason
            {
                *body = self.0.redacted_body(body);
            }
            error
        })
    }
    /// Waits for the cleanups that ended calls have left behind by now, each up to its own limit.
    /// Those that other calls leave behind meanwhile are not waited for.
    pub async fn settled(self) {
        self.0.running.settled().await;
    }
    /// Runs or attaches to a command. An output that fails ends the call and leaves the command
    /// running.
    pub async fn exec(
        self,
        sandbox: &str,
        command: Command,
        mut options: ExecOptions,
        mut output: Option<Output<'_>>,
    ) -> Result<Exited> {
        options.call = options.call.bounded(STREAM_TIMEOUT);
        let call = options.call.clone();
        let (start, id) = match command {
            Command::Run { body, key, stdin } => (Some(Start::Raw { body, key, stdin }), None),
            Command::Attach(id) => (None, Some(id)),
        };
        let mut events = self.0.exec().drive(sandbox, start, id, options, true);
        let mut waiting = VecDeque::new();
        let mut untaken = Vec::new();
        while let Some(event) = events.next().await {
            let (chunk, more) = match event {
                Ok((ExecEvent::Stdout(data), more)) => ((Stdio::Stdout, data), more),
                Ok((ExecEvent::Stderr(data), more)) => ((Stdio::Stderr, data), more),
                Ok((ExecEvent::Finished(result), _)) => {
                    return Ok(Exited {
                        exit: result.exit,
                        stdout: result.stdout,
                        stderr: result.stderr,
                        truncated: result.truncated,
                        exec_id: result.exec_id,
                        key: result.key,
                    });
                }
                Err(mut error) => {
                    untaken.extend(waiting.iter().map(size));
                    if let Some(detached) = &mut error.detached {
                        for (stdio, size) in untaken {
                            match stdio {
                                Stdio::Stdout => detached.offsets.stdout -= size as u64,
                                Stdio::Stderr => detached.offsets.stderr -= size as u64,
                            }
                        }
                    }
                    return Err(error);
                }
            };
            let Some(output) = &mut output else { continue };
            waiting.push_back(chunk);
            if more {
                continue;
            }
            let batch = Arc::new(Batch {
                left: Mutex::new(Left {
                    waiting: std::mem::take(&mut waiting),
                    held: None,
                }),
                cancel: call.cancel.clone(),
            });
            let handed = Handed(batch.clone());
            let write = (output.write)(batch);
            let write = async { write.await.map_err(|Failed| Error::failed()) };
            let written = match call.race("execCommand", write).await {
                Err(error) if error.reason() == Some(&Reason::Failed) => {
                    // a cancel that came with it still stops the command, as the stream's end does
                    while call.cancel.is_cancelled() && events.next().await.is_some() {}
                    return Err(error);
                }
                written => written.is_ok(),
            };
            // after a cancel or the deadline the next event is the same, with its cleanup and the offsets
            let left = handed.end();
            let held = left.held.filter(|_| !written && output.queued);
            untaken = left.waiting.iter().map(size).chain(held).collect();
        }
        Err(Error::bad("execCommand", 0))
    }
}

impl Error {
    /// whether the call has cancelled its command
    pub fn stopped(&self) -> bool {
        self.notes.as_ref().is_some_and(|notes| notes.stopped)
    }
    /// what the message is made of, for callers that word it themselves
    pub fn reason(&self) -> Option<&Reason> {
        self.notes.as_ref()?.reason.as_ref()
    }
}

/// how many chunks of a body are read before a pause, so that one that is always ready can't keep the call
/// from its deadline and its cancel. it is no pause of tokio's budget, which all calls in a task share: when
/// they are cancelled together, that would lose answers that are already there
const READY_CHUNKS: u8 = 128;

pub(crate) async fn fetch(
    client: &Client,
    fetch: &Fetch,
    op: &'static str,
    request: reqwest::Request,
) -> Result<reqwest::Response> {
    let owner = client.clone();
    let redacted = move |broken: Broken| match broken {
        Broken::Lost(detail) => Broken::Lost(owner.redact(&detail)),
        failed => failed,
    };
    let answer = match fetch(request).await {
        Ok(answer) => answer,
        Err(broken) => return Err(Error::broken(op, redacted(broken), false)),
    };
    let status = StatusCode::from_u16(answer.status)
        .map_err(|_| Error::bad(op, answer.status).because(Reason::Unreadable))?;
    let chunks = answer.body.map_err(redacted);
    let body = stream::unfold((chunks, 0_u8), |(mut chunks, taken)| async move {
        if taken == READY_CHUNKS {
            tokio::task::yield_now().await;
        }
        let chunk = chunks.next().await?;
        Some((chunk, (chunks, taken % READY_CHUNKS + 1)))
    });
    let body = reqwest::Body::wrap_stream(body);
    let mut response = http::Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = answer.headers;
    *response.extensions_mut() = answer.extensions;
    Ok(response.into())
}

/// What broke, in the caller's words or in those of the last cause. The error itself would name the
/// url.
pub(crate) fn broken(error: &reqwest::Error) -> Broken {
    let mut detail = String::new();
    let mut next = error.source();
    while let Some(cause) = next {
        if let Some(broken) = cause.downcast_ref::<Broken>() {
            return broken.clone();
        }
        detail = cause.to_string();
        next = cause.source();
    }
    Broken::Lost(detail)
}

/// what the server did wrong, if its encoding is broken, it ended the answer too early or that is no HTTP
pub(crate) fn fault(error: &reqwest::Error) -> Option<&'static str> {
    use std::io::{Error, ErrorKind::*};
    let mut causes = std::iter::successors(error.source(), |cause| (*cause).source());
    // only the decoder's errors have none of hyper's around them
    if causes.next()?.is::<Error>() {
        return Some("encoding");
    }
    causes
        .filter_map(|cause| cause.downcast_ref::<Error>())
        .any(|error| matches!(error.kind(), UnexpectedEof | InvalidData | InvalidInput))
        .then_some("protocol")
}

/// how rustls says that it doesn't trust a certificate, or has no version and no cipher in common with
/// the server: its own words, or the server's alert
const NO_TLS: [&str; 5] = [
    "invalid peer certificate",
    "peer is incompatible",
    "received fatal alert: HandshakeFailure",
    "received fatal alert: InsufficientSecurity",
    "received fatal alert: ProtocolVersion",
];

/// why there is no connection, when another TLS client could have one
pub(crate) fn no_tls(error: &reqwest::Error) -> Option<String> {
    match broken(error) {
        Broken::Lost(detail)
            if error.is_connect() && NO_TLS.iter().any(|words| detail.starts_with(words)) =>
        {
            Some(detail)
        }
        _ => None,
    }
}

pub(crate) fn failed(error: &reqwest::Error) -> bool {
    matches!(broken(error), Broken::Failed(_))
}
