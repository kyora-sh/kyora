use crate::{Error, Result, error::Reason, wire::*};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use bytes::{Bytes, BytesMut};
use futures::{Stream, StreamExt, TryStreamExt};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use reqwest::{
    Response, Url,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, USER_AGENT},
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    convert::Infallible,
    fmt::{self, Write},
    pin::Pin,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    task::{Poll, ready},
    time::Duration,
};
use tokio::{
    sync::{Semaphore, mpsc},
    time::{Instant, sleep, sleep_until},
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum BodyKind {
    None,
    Json,
    Binary,
    Ndjson,
}

#[derive(Clone, Copy)]
pub(crate) enum ResponseMode {
    Standard,
    Accept404,
    Exec {
        until: Instant,
        recover: bool,
    },
    #[cfg(feature = "terminal")]
    Upgrade,
}

impl ResponseMode {
    fn accepts(self, status: reqwest::StatusCode) -> bool {
        status.is_success()
            || match self {
                Self::Accept404 => status.as_u16() == 404,
                #[cfg(feature = "terminal")]
                Self::Upgrade => status.as_u16() == 101,
                _ => false,
            }
    }
}

pub(crate) struct Operation {
    pub id: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub keyed: bool,
    pub input: BodyKind,
    pub content_types: &'static [&'static str],
    pub output: BodyKind,
}

pub(crate) fn operation(id: &str) -> Result<&'static Operation> {
    let all = OPERATIONS.iter();
    #[cfg(feature = "cli")]
    let all = all.chain(crate::cli::OPERATIONS);
    let mut all = all;
    all.find(|op| op.id == id)
        .ok_or_else(|| Error::caller("unknown operation"))
}

pub type ByteStream = Pin<Box<dyn Stream<Item = Result<Bytes>> + Send>>;
pub type Headers = BTreeMap<String, String>;

#[non_exhaustive]
pub enum Body {
    Json(Value),
    Bytes(Bytes),
    Stream(ByteStream),
}

fn input_error() -> Error {
    Error::caller("failed to read input stream").because(Reason::Input)
}

/// what ends a call whose input stream failed with this
#[cfg_attr(not(feature = "bindings"), allow(unused_variables))]
fn input_failure(error: &Error) -> fn() -> Error {
    #[cfg(feature = "bindings")]
    if matches!(error.reason(), Some(Reason::Failed)) {
        return Error::failed;
    }
    input_error
}

pub(crate) fn byte_stream<E>(
    stream: impl Stream<Item = Result<Bytes, E>> + Send + 'static,
) -> ByteStream {
    Box::pin(stream.map_err(|_| input_error()))
}

impl Body {
    pub fn stream<E>(source: impl Stream<Item = Result<Bytes, E>> + Send + 'static) -> Self {
        Self::Stream(byte_stream(source))
    }
}

redacted_debug!(Body, Answer, Input, ClientOptions, CallOptions);

#[derive(Default)]
pub struct Input {
    pub path: BTreeMap<String, Value>,
    pub query: BTreeMap<String, Value>,
    pub headers: Headers,
    pub content_type: Option<String>,
    pub body: Option<Body>,
}

impl Input {
    pub fn path(mut self, name: &str, value: impl Into<Value>) -> Self {
        self.path.insert(name.into(), value.into());
        self
    }
    pub fn query(mut self, name: &str, value: impl Into<Value>) -> Self {
        self.query.insert(name.into(), value.into());
        self
    }
    pub fn json(mut self, value: impl Serialize) -> Result<Self> {
        self.body = Some(Body::Json(
            serde_json::to_value(value).map_err(|_| Error::caller("invalid request body"))?,
        ));
        Ok(self)
    }
    pub fn bytes(mut self, bytes: Bytes, content_type: &str) -> Self {
        self.content_type = Some(content_type.into());
        self.body = Some(Body::Bytes(bytes));
        self
    }
    pub(crate) fn id(id: &str) -> Self {
        Self::default().path("id", id)
    }
}

#[non_exhaustive]
pub enum Answer {
    Json(Value),
    Stream {
        status: u16,
        headers: HeaderMap,
        body: ByteStream,
    },
}

#[derive(Clone, Copy, Debug)]
pub struct Retry {
    pub max_attempts: u32,
    pub base_delay: Duration,
    pub max_delay: Duration,
    pub max_retry_after: Duration,
}
impl Default for Retry {
    fn default() -> Self {
        Self {
            max_attempts: 4,
            base_delay: Duration::from_millis(250),
            max_delay: Duration::from_secs(5),
            max_retry_after: Duration::from_secs(30),
        }
    }
}
#[derive(Clone, Copy, Debug, Default)]
pub struct RetryOptions {
    pub max_attempts: Option<u32>,
    pub base_delay: Option<Duration>,
    pub max_delay: Option<Duration>,
    pub max_retry_after: Option<Duration>,
}
impl RetryOptions {
    pub const DISABLED: Self = Self {
        max_attempts: Some(1),
        base_delay: None,
        max_delay: None,
        max_retry_after: None,
    };
    pub fn apply(self, base: Retry) -> Retry {
        Retry {
            max_attempts: self.max_attempts.unwrap_or(base.max_attempts),
            base_delay: self.base_delay.unwrap_or(base.base_delay),
            max_delay: self.max_delay.unwrap_or(base.max_delay),
            max_retry_after: self.max_retry_after.unwrap_or(base.max_retry_after),
        }
    }
}

#[derive(Clone)]
pub struct ClientOptions {
    pub base_url: String,
    pub token: Option<String>,
    pub region: Option<String>,
    pub user_agent: String,
    pub timeout: Duration,
    pub retry: Option<Retry>,
}
impl Default for ClientOptions {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_BASE_URL.into(),
            token: std::env::var("KYORA_TOKEN").ok().filter(|s| !s.is_empty()),
            region: None,
            user_agent: format!("kyora-sdk-rust (api {SPEC_VERSION})"),
            timeout: Duration::from_secs(30),
            retry: Some(Retry::default()),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct CancellationToken(tokio_util::sync::CancellationToken);

impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn cancel(&self) {
        self.0.cancel()
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.is_cancelled()
    }
    pub async fn cancelled(&self) {
        self.0.cancelled().await
    }
}

#[derive(Debug, Default)]
pub struct UsageOptions {
    pub month: Option<String>,
    pub call: CallOptions,
}

#[derive(Clone, Default)]
pub struct CallOptions {
    pub timeout: Option<Duration>,
    pub deadline: Option<Instant>,
    pub cancel: CancellationToken,
    pub retry: Option<RetryOptions>,
    pub headers: Headers,
}

impl CallOptions {
    pub(crate) fn bounded(mut self, fallback: Option<Duration>) -> Self {
        if let Some(end) = self
            .timeout
            .take()
            .or(fallback)
            .and_then(|d| Instant::now().checked_add(d))
        {
            self.deadline = Some(self.deadline.map_or(end, |d| d.min(end)));
        }
        self
    }
    pub(crate) fn remaining(&self) -> Duration {
        self.deadline.map_or(Duration::MAX, |d| {
            d.saturating_duration_since(Instant::now())
        })
    }
    pub(crate) async fn guard<T>(
        &self,
        op: &'static str,
        f: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        if self.cancel.is_cancelled() {
            return Err(Error::cancelled());
        }
        if self.remaining().is_zero() {
            return Err(Error::timeout(op));
        }
        self.race(op, f).await
    }
    /// a result that is ready is never dropped for a cancel or the deadline: what it names needs its cleanup.
    /// the timer is unconstrained so that a call which uses up its turns still ends at the deadline
    pub(crate) async fn race<T>(
        &self,
        op: &'static str,
        f: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        let timer = tokio::task::unconstrained(async {
            if let Some(d) = self.deadline {
                sleep_until(d).await
            } else {
                std::future::pending::<()>().await
            }
        });
        tokio::select! {
            biased;
            result = f => result,
            _ = self.cancel.cancelled() => Err(Error::cancelled()),
            _ = timer => Err(Error::timeout(op)),
        }
    }
    /// a pause names nothing, so a cancel or the deadline at its end wins
    pub(crate) async fn pause(&self, op: &'static str, d: Duration) -> Result<()> {
        self.guard(op, async {
            sleep(d).await;
            Ok(())
        })
        .await?;
        self.guard(op, async { Ok(()) }).await
    }
    /// for the polls after a create: the client's retry settings, none of the create's headers
    pub(crate) fn polls(mut self) -> Self {
        self.retry = None;
        self.headers.clear();
        self
    }
    pub(crate) fn key(&self, explicit: Option<&str>, input: &Headers) -> Result<Option<String>> {
        let key = header_key(input)?.or(header_key(&self.headers)?);
        let explicit = explicit.filter(|s| !s.is_empty());
        if key.zip(explicit).is_some_and(|(a, b)| a != b) {
            return Err(Error::caller("conflicting idempotency keys"));
        }
        Ok(key.or(explicit).map(str::to_owned))
    }
}

fn header_key(headers: &Headers) -> Result<Option<&str>> {
    let mut key = None;
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("idempotency-key") && !value.is_empty() {
            if key.is_some_and(|k| k != value) {
                return Err(Error::caller("conflicting idempotency keys"));
            }
            key = Some(value.as_str());
        }
    }
    Ok(key)
}

/// what `Cleanups` has running, numbered as it comes
#[cfg(feature = "bindings")]
#[derive(Default)]
struct Numbers {
    next: u64,
    running: std::collections::BTreeSet<u64>,
    above: Option<Cleanups>,
    held: Option<Counted>,
}

/// Counts the cleanups that go on after their call has ended. A count made `under` another one is
/// one number there for as long as anything runs in it.
#[cfg(feature = "bindings")]
#[derive(Clone, Default)]
pub struct Cleanups(tokio::sync::watch::Sender<Numbers>);

#[cfg(feature = "bindings")]
impl Cleanups {
    pub fn under(&self) -> Self {
        Self(tokio::sync::watch::Sender::new(Numbers {
            above: Some(self.clone()),
            ..Default::default()
        }))
    }
    /// counts until the answer is dropped
    pub fn count(&self) -> Counted {
        let mut number = 0;
        self.0.send_modify(|all| {
            number = all.next;
            all.next += 1;
            if all.running.is_empty() {
                all.held = all.above.as_ref().map(Self::count);
            }
            all.running.insert(number);
        });
        Counted(self.clone(), number)
    }
    /// waits for those that run now, not for the ones that come meanwhile
    pub async fn settled(&self) {
        let mut numbers = self.0.subscribe();
        let end = numbers.borrow().next;
        let settled = |all: &Numbers| all.running.first().is_none_or(|first| *first >= end);
        let _ = numbers.wait_for(settled).await;
    }
    /// waits until nothing runs
    pub async fn idle(&self) {
        let _ = self
            .0
            .subscribe()
            .wait_for(|all| all.running.is_empty())
            .await;
    }
}

#[cfg(feature = "bindings")]
pub struct Counted(Cleanups, u64);
#[cfg(feature = "bindings")]
impl Drop for Counted {
    fn drop(&mut self) {
        self.0.0.send_modify(|all| {
            all.running.remove(&self.1);
            if all.running.is_empty() {
                all.held = None;
            }
        });
    }
}
#[cfg(feature = "bindings")]
redacted_debug!(Cleanups, Counted);

/// a try that counts as sent when it is dropped, also because its time was over
#[cfg(feature = "bindings")]
struct Sending<'a>(&'a AtomicBool);

#[cfg(feature = "bindings")]
impl Sending<'_> {
    /// there was no connection; whether an earlier try was sent
    fn failed(self) -> bool {
        let sent = self.0.load(Ordering::Relaxed);
        std::mem::forget(self);
        sent
    }
}

#[cfg(feature = "bindings")]
impl Drop for Sending<'_> {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// What a call owes when it ends early. One that is dropped outside of any runtime goes on in the one
/// it was made in.
pub(crate) struct Cleanup {
    action: Option<futures::future::BoxFuture<'static, Result<()>>>,
    runtime: Option<tokio::runtime::Handle>,
    #[cfg(feature = "bindings")]
    running: Cleanups,
}

impl Cleanup {
    pub(crate) fn new(action: impl Future<Output = Result<()>> + Send + 'static) -> Self {
        Self {
            action: Some(Box::pin(action)),
            runtime: tokio::runtime::Handle::try_current().ok(),
            #[cfg(feature = "bindings")]
            running: Cleanups::default(),
        }
    }

    /// `settled` of this client waits for it
    #[cfg_attr(not(feature = "bindings"), allow(unused_mut, unused_variables))]
    pub(crate) fn counted(mut self, client: &Client) -> Self {
        #[cfg(feature = "bindings")]
        self.running.clone_from(&client.running);
        self
    }

    /// nothing is owed any more
    pub(crate) fn disarm(mut self) {
        self.action = None;
    }

    pub(crate) async fn finish(mut self, failed: bool, deadline: Option<Instant>) -> bool {
        let confirmed = match (failed, &mut self.action, deadline) {
            (true, Some(action), Some(end)) => {
                if end <= Instant::now() {
                    return false;
                }
                tokio::select! {
                    biased;
                    _ = sleep_until(end) => return false,
                    result = action => result.is_ok(),
                }
            }
            (true, Some(action), None) => action.await.is_ok(),
            _ => false,
        };
        self.action = None;
        confirmed
    }
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        let here = tokio::runtime::Handle::try_current().ok();
        if let (Some(action), Some(runtime)) = (self.action.take(), here.or(self.runtime.take())) {
            #[cfg(feature = "bindings")]
            let action = {
                let counted = self.running.count();
                async move {
                    let _counted = counted;
                    action.await
                }
            };
            runtime.spawn(action);
        }
    }
}

/// what only the bindings set
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// the largest upload that goes up in one request
    pub single_upload: usize,
    /// how long the answer to an exec may take to begin
    pub exec_start: Duration,
    /// how long the answer to a reattach may take to begin
    pub exec_attach: Duration,
    /// the first pause before a reattach
    pub exec_delay: Duration,
    /// how long a refusal's body may take when the call has no deadline
    pub error_body: Duration,
    /// how long cancelling a ticket, an upload or a command may take
    pub cleanup: Duration,
    /// how long deleting a sandbox nobody got may take
    pub sandbox_delete: Duration,
    /// what an error shows instead of the token
    pub redacted: &'static str,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            single_upload: 64 * 1024 * 1024,
            exec_start: crate::EXEC_START_TIMEOUT,
            exec_attach: crate::EXEC_ATTACH_TIMEOUT,
            exec_delay: Duration::from_millis(250),
            error_body: Duration::from_secs(30),
            cleanup: Duration::from_secs(5),
            sandbox_delete: Duration::from_secs(5),
            redacted: "[redacted]",
        }
    }
}

#[derive(Clone)]
pub struct Client {
    pub(crate) http: reqwest::Client,
    #[cfg(feature = "bindings")]
    pub(crate) heads: Option<reqwest::Client>,
    pub(crate) config: ClientOptions,
    pub(crate) limits: Limits,
    #[cfg(feature = "bindings")]
    pub(crate) fetch: Option<crate::bindings::Fetch>,
    #[cfg(feature = "bindings")]
    pub(crate) running: Cleanups,
    /// whether a request may have come to the server, for a caller that has another way to send
    #[cfg(feature = "bindings")]
    pub(crate) sent: Option<Arc<AtomicBool>>,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client").finish_non_exhaustive()
    }
}

/// not `now_v7`: a fork's child could inherit its lock while it is held
pub(crate) fn fresh_key() -> String {
    let now = uuid::Timestamp::now(uuid::NoContext);
    format!("sdk-{}", uuid::Uuid::new_v7(now))
}

const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~')
    .remove(b'!')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')')
    .remove(b'*');

fn url(base: &str, op: &Operation, input: &Input) -> Result<Url> {
    let invalid = || Error::invalid(op.id, "invalid path parameter");
    let missing = |name: &str| invalid().because(Reason::Missing(name.into()));
    let mut path = op.path.to_owned();
    for tail in op.path.split('{').skip(1) {
        let (name, _) = tail.split_once('}').ok_or_else(invalid)?;
        let value = match input.path.get(name) {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => return Err(missing(name)),
        };
        let encode = |s: &str| {
            if matches!(s, "." | "..") {
                return Err(invalid().because(Reason::Dots(name.into())));
            }
            Ok(utf8_percent_encode(s, SEGMENT).to_string())
        };
        let encoded = if name == "objectKey" {
            value
                .split('/')
                .map(encode)
                .collect::<Result<Vec<_>>>()?
                .join("/")
        } else {
            encode(&value)?
        };
        path = path.replace(&format!("{{{name}}}"), &encoded);
    }
    let mut url =
        Url::parse(&format!("{base}{path}")).map_err(|_| Error::caller("invalid base URL"))?;
    for (name, value) in &input.query {
        let values = value
            .as_array()
            .map_or_else(|| std::slice::from_ref(value), Vec::as_slice);
        for item in values {
            if !item.is_null() {
                url.query_pairs_mut().append_pair(
                    name,
                    &item
                        .as_str()
                        .map_or_else(|| item.to_string(), str::to_owned),
                );
            }
        }
    }
    Ok(url)
}

pub(crate) fn decode<T: DeserializeOwned>(
    op: &'static str,
    status: u16,
    bytes: &[u8],
) -> Result<T> {
    serde_json::from_slice(if bytes.is_empty() { b"null" } else { bytes })
        .map_err(|_| Error::bad(op, status).because(Reason::Unreadable))
}

pub(crate) async fn read(op: &'static str, response: Response) -> Result<Bytes> {
    response
        .bytes()
        .await
        .map_err(|e| Error::interrupted(op, &e, true))
}

/// a piece of this size goes on as it is
const LARGE_PIECE: usize = 64 * 1024;
const JOINED_PIECES: usize = 256 * 1024;
/// what a smaller piece counts as while it waits, because it keeps the whole buffer it was read into
const SMALL_PIECE: usize = 2 * 1024;

/// Joins small pieces that are there at the same moment, as those of a decoder are. It never waits for
/// another one, and what can't be joined comes next.
fn joined<E>(
    mut pieces: impl Stream<Item = std::result::Result<Bytes, E>> + Unpin,
) -> impl Stream<Item = std::result::Result<Bytes, E>> {
    let mut held = None;
    futures::stream::poll_fn(move |cx| {
        let first = match held.take() {
            Some(held) => held,
            None => ready!(pieces.poll_next_unpin(cx)),
        };
        let first = match first {
            Some(Ok(first)) if first.len() < LARGE_PIECE => first,
            other => return Poll::Ready(other),
        };
        let mut all = BytesMut::new();
        while let Poll::Ready(next) = pieces.poll_next_unpin(cx) {
            let size = first.len().max(all.len());
            match next {
                Some(Ok(next))
                    if next.len() < LARGE_PIECE && size + next.len() <= JOINED_PIECES =>
                {
                    if all.is_empty() {
                        all.extend_from_slice(&first);
                    }
                    all.extend_from_slice(&next);
                }
                other => {
                    held = Some(other);
                    break;
                }
            }
        }
        let piece = if all.is_empty() { first } else { all.freeze() };
        Poll::Ready(Some(Ok(piece)))
    })
}

// observe failures during a reader pause while keeping read-ahead bounded
pub(crate) fn response_stream(
    id: &'static str,
    response: Response,
    call: CallOptions,
    joins: bool,
) -> ByteStream {
    let (tx, mut rx) = mpsc::unbounded_channel::<Bytes>();
    // one piece is read ahead, or as many bytes as go to a slow reader together
    let (small, ahead) = if joins {
        (SMALL_PIECE, JOINED_PIECES)
    } else {
        (1, 1)
    };
    let size = move |chunk: &Bytes| chunk.len().clamp(small, ahead);
    let room = Arc::new(Semaphore::new(ahead));
    let given = room.clone();
    let consumer = call.clone();
    let reader = tokio::spawn(async move {
        let chunks = response.bytes_stream();
        let mut chunks = if joins {
            joined(chunks).left_stream()
        } else {
            chunks.right_stream()
        };
        let pump = async {
            while let Some(chunk) = chunks
                .try_next()
                .await
                .map_err(|e| Error::interrupted(id, &e, true))?
            {
                let Ok(taken) = room.acquire_many(size(&chunk) as u32).await else {
                    break;
                };
                // http/2 can end an answer with an empty piece, which is no data that could be late
                if chunk.is_empty() {
                    continue;
                }
                taken.forget();
                if tx.send(chunk).is_err() {
                    break;
                }
            }
            Ok(())
        };
        tokio::select! {
            _ = tx.closed() => Ok(()),
            result = call.guard(id, pump) => result,
        }
    });
    let arrived = futures::stream::poll_fn(move |cx| {
        let chunk = ready!(rx.poll_recv(cx));
        if let Some(chunk) = &chunk {
            given.add_permits(size(chunk));
        }
        Poll::Ready(chunk.map(Ok::<_, Infallible>))
    });
    let mut chunks = if joins {
        joined(arrived).left_stream()
    } else {
        arrived.right_stream()
    };
    Box::pin(async_stream::try_stream! {
        let mut reader = Some(reader);
        loop {
            if let Some(ended) = reader.take_if(|r| r.is_finished()) {
                let ended = ended.await.map_err(|_| Error::network(id))?;
                // what came before the connection broke is still handed out
                if ended.as_ref().is_err_and(|e| e.code == "network_error") {
                    while let Some(Ok(chunk)) = chunks.next().await {
                        yield chunk;
                    }
                }
                ended?;
            }
            let next = consumer.guard(id, async { Ok(chunks.next().await) }).await;
            // once everything has come only a piece can be too late, not the end
            if next.is_err()
                && reader.is_none()
                && !consumer.cancel.is_cancelled()
                && chunks.next().await.is_none()
            {
                break;
            }
            let Some(Ok(chunk)) = next? else {
                break;
            };
            yield chunk;
        }
        if let Some(reader) = reader {
            reader.await.map_err(|_| Error::network(id))??;
        }
    })
}

fn contains_encoded_token(value: &str, token: &str) -> bool {
    if value.len() < token.len() {
        return false;
    }
    let mut hex = String::with_capacity(token.len() * 2);
    for byte in token.bytes() {
        let _ = write!(hex, "{byte:02x}");
    }
    let variants = [
        STANDARD_NO_PAD.encode(token),
        URL_SAFE_NO_PAD.encode(token),
        hex,
    ];
    let mut text = Cow::Borrowed(value);
    for depth in 0..=2 {
        if variants.iter().any(|s| text.contains(s.as_str())) || (depth > 0 && text.contains(token))
        {
            return true;
        }
        if depth == 2 || !text.contains(['%', '\\']) {
            break;
        }
        let escaped = text
            .replace("\\u00", "%")
            .replace("\\x", "%")
            .replace("\\/", "/")
            .replace("\\\"", "\"")
            .replace("\\'", "'")
            .replace("\\\\", "\\");
        let decoded = percent_decode_str(&escaped).decode_utf8_lossy();
        if decoded == text {
            break;
        }
        text = Cow::Owned(decoded.into_owned());
    }
    false
}

/// the client's own settings for redirects and retries come last, so no builder changes them
pub(crate) fn sealed(http: reqwest::ClientBuilder) -> Result<reqwest::Client> {
    http.redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| Error::caller("cannot initialize HTTP client"))
}

impl Client {
    pub fn accepts_binary(id: &str) -> Result<bool> {
        Ok(operation(id)?.input == BodyKind::Binary)
    }

    /// answers come as they were sent, also in an app that has reqwest's decoders on for something else
    pub fn new(config: ClientOptions) -> Result<Self> {
        let http = reqwest::Client::builder();
        let http = http.no_gzip().no_deflate().no_brotli().no_zstd();
        Self::build(config, sealed(http)?)
    }
    pub(crate) fn build(mut config: ClientOptions, http: reqwest::Client) -> Result<Self> {
        if config
            .token
            .as_ref()
            .is_some_and(|s| s.is_empty() || !s.bytes().all(|b| b.is_ascii_graphic()))
        {
            return Err(Error::caller("token must contain only visible ASCII"));
        }
        config.base_url = config.base_url.trim_end_matches('/').into();
        let base = Url::parse(&config.base_url).map_err(|_| Error::caller("invalid base URL"))?;
        if !matches!(base.scheme(), "http" | "https")
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            return Err(Error::caller("invalid base URL"));
        }
        Ok(Self {
            http,
            config,
            limits: Limits::default(),
            #[cfg(feature = "bindings")]
            heads: None,
            #[cfg(feature = "bindings")]
            fetch: None,
            #[cfg(feature = "bindings")]
            running: Cleanups::default(),
            #[cfg(feature = "bindings")]
            sent: None,
        })
    }
    pub(crate) fn redact(&self, value: &str) -> String {
        let word = self.limits.redacted;
        match &self.config.token {
            Some(t) if contains_encoded_token(value, t) => word.into(),
            Some(t) => value.replace(t, word),
            None => value.into(),
        }
    }
    /// A body without the token stays byte for byte what came. One that has it as it is keeps the
    /// rest, one that has it encoded is not shown.
    #[cfg(feature = "bindings")]
    pub(crate) fn redacted_body(&self, body: &[u8]) -> Bytes {
        let Some(token) = &self.config.token else {
            return Bytes::copy_from_slice(body);
        };
        let word = self.limits.redacted;
        let text = String::from_utf8_lossy(body);
        let clean = text.replace(token, word);
        if contains_encoded_token(&clean, token) {
            word.into()
        } else if clean == text {
            Bytes::copy_from_slice(body)
        } else {
            clean.into()
        }
    }
    pub(crate) fn retry_after_cap(&self, call: &CallOptions) -> Duration {
        call.retry
            .unwrap_or_default()
            .apply(self.config.retry.unwrap_or_default())
            .max_retry_after
    }
    /// The encoding of an answer that nobody has decoded, for a caller that has another way to ask for
    /// it. What was decoded here has lost the header.
    #[cfg(feature = "bindings")]
    fn encoding(&self, response: &Response) -> Option<String> {
        // a HEAD has no body either
        let empty = response.content_length() == Some(0);
        if self.sent.is_none() || empty {
            return None;
        }
        let names = response.headers().get_all("content-encoding").iter();
        let names = names.map(|name| String::from_utf8_lossy(name.as_bytes()));
        let names: Vec<_> = names
            .filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case("identity"))
            .collect();
        (!names.is_empty()).then(|| self.redact(&names.join(", ")))
    }

    /// Refuses an answer whose bytes would pass for the data although they are still encoded.
    #[cfg(feature = "bindings")]
    pub(crate) fn decoded(
        &self,
        op: &'static str,
        response: &Response,
        attempt: u32,
    ) -> Result<()> {
        self.encoding(response).map_or(Ok(()), |name| {
            Err(Error::bad(op, response.status().as_u16()).because(Reason::Encoded(name, attempt)))
        })
    }
    /// the one place that sends
    async fn execute(&self, op: &'static str, request: reqwest::Request) -> Result<Response> {
        #[cfg(feature = "bindings")]
        if let Some(fetch) = &self.fetch {
            return crate::bindings::fetch(self, fetch, op, request).await;
        }
        let http = &self.http;
        #[cfg(feature = "bindings")]
        let http = match &self.heads {
            Some(heads) if request.method() == reqwest::Method::HEAD || op == "getObject" => heads,
            _ => http,
        };
        #[cfg(feature = "bindings")]
        let sending = self.sent.as_deref().map(Sending);
        let answer = http.execute(request).await;
        #[cfg(feature = "bindings")]
        if let Err(error) = &answer
            && error.is_connect()
            && let Some(sending) = sending
            && !sending.failed()
            && let Some(detail) = crate::bindings::no_tls(error)
        {
            return Err(Error::fallback(op, detail));
        }
        answer.map_err(|e| Error::interrupted(op, &e, false))
    }
    pub(crate) async fn request<T, F, Fut>(
        &self,
        id: &str,
        input: Input,
        options: &CallOptions,
        mode: ResponseMode,
        reader: F,
    ) -> Result<T>
    where
        F: Fn(Response, u32) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        let op = operation(id)?;
        let url = url(&self.config.base_url, op, &input)?;
        self.perform(op, url, input, options, mode, reader).await
    }
    pub(crate) async fn perform<T, F, Fut>(
        &self,
        op: &'static Operation,
        url: Url,
        input: Input,
        options: &CallOptions,
        mode: ResponseMode,
        reader: F,
    ) -> Result<T>
    where
        F: Fn(Response, u32) -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        let id = op.id;
        let mut headers = HeaderMap::new();
        let header =
            |s: &str| HeaderValue::from_str(s).map_err(|_| Error::caller("invalid header value"));
        headers.insert(USER_AGENT, header(&self.config.user_agent)?);
        for (name, value) in options.headers.iter().chain(&input.headers) {
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| Error::caller("invalid header name"))?;
            headers.insert(name, header(value)?);
        }
        if let Some(token) = &self.config.token {
            let mut auth = header(&format!("Bearer {token}"))?;
            auth.set_sensitive(true);
            headers.insert(AUTHORIZATION, auth);
        }
        if op.keyed {
            let key = options.key(None, &input.headers)?.unwrap_or_else(fresh_key);
            headers.insert("idempotency-key", header(&key)?);
        }
        let method = op
            .method
            .parse()
            .map_err(|_| Error::caller("invalid method"))?;
        let mut builder = self.http.request(method, url);
        let mut keyed = op.keyed || matches!(mode, ResponseMode::Exec { .. });
        let mut input_failed = None;
        if let Some(body) = input.body {
            let content_type = input
                .content_type
                .as_deref()
                .or(op.content_types.first().copied())
                .unwrap_or("application/octet-stream");
            headers.insert(CONTENT_TYPE, header(content_type)?);
            builder = match body {
                Body::Json(value) => {
                    keyed |=
                        id == "execCommand" && value["key"].as_str().is_some_and(|k| !k.is_empty());
                    builder.json(&value)
                }
                Body::Bytes(data) => builder.body(data),
                Body::Stream(stream) => {
                    let failed = Arc::new(OnceLock::new());
                    input_failed = Some(failed.clone());
                    let stream = stream.inspect_err(move |error| {
                        let _ = failed.set(input_failure(error));
                    });
                    builder.body(reqwest::Body::wrap_stream(stream))
                }
            };
        }
        let mut request = builder
            .headers(headers)
            .build()
            .map_err(|_| Error::caller("invalid request"))?;
        let policy = self.config.retry.map_or_else(
            || RetryOptions::DISABLED.apply(Retry::default()),
            |base| options.retry.unwrap_or_default().apply(base),
        );
        let mut delay = policy.base_delay.min(policy.max_delay);
        let mut attempt = 1;
        loop {
            let next = request.try_clone();
            let refused = AtomicBool::new(false);
            let result = options
                .guard(id, async {
                    let send = self.execute(id, request);
                    let response = match mode {
                        ResponseMode::Exec { until, recover } => {
                            tokio::time::timeout_at(until, send).await.map_err(|_| {
                                if recover && !options.remaining().is_zero() {
                                    Error::network(id)
                                } else {
                                    Error::timeout(id)
                                }
                            })?
                        }
                        _ => send.await,
                    }
                    .map_err(|e| {
                        let failure = input_failed.as_ref().and_then(|failed| failed.get());
                        failure.map_or(e, |failure| failure())
                    })?;
                    let status = response.status();
                    if mode.accepts(status) {
                        return reader(response, attempt).await;
                    }
                    if status.is_redirection() {
                        let error = Error::bad(id, status.as_u16()).because(Reason::Redirect);
                        #[cfg(feature = "cli")]
                        let error = error.redirected(self, response.headers());
                        return Err(error);
                    }
                    refused.store(true, Ordering::Relaxed);
                    let after = response
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    #[cfg(feature = "bindings")]
                    let encoding = self.encoding(&response);
                    let mut end = options
                        .deadline
                        .unwrap_or_else(|| Instant::now() + self.limits.error_body);
                    if let ResponseMode::Exec { until, .. } = mode {
                        end = end.min(until);
                    }
                    let body = tokio::time::timeout_at(end, response.bytes())
                        .await
                        .map_err(|_| Error {
                            incomplete_body: true,
                            ..Error::timeout(id).because(Reason::RefusalTimeout)
                        })?;
                    #[cfg(feature = "bindings")]
                    if body.as_ref().is_err_and(crate::bindings::failed) {
                        return Err(Error::failed());
                    }
                    let words = body.as_deref().unwrap_or_default();
                    // like an error page, it says no more than its status
                    #[cfg(feature = "bindings")]
                    let words = if encoding.is_some() { b"" } else { words };
                    let mut error =
                        Error::response(self, id, status.as_u16(), after.as_deref(), words);
                    error.incomplete_body = body.is_err();
                    #[cfg(feature = "bindings")]
                    if let Some(name) = encoding {
                        error = error.unread(name, attempt);
                    }
                    Err(error)
                })
                .await;
            let mut err = match result {
                Ok(v) => return Ok(v),
                Err(e) => e,
            };
            if matches!(mode, ResponseMode::Standard)
                && err.code == "timeout"
                && refused.into_inner()
            {
                err.incomplete_body = true;
                err = err.because(Reason::RefusalTimeout);
            }
            let Some(replay) = next else { return Err(err) };
            let wait = err
                .retry_after_ms
                .map(Duration::from_millis)
                .unwrap_or(delay);
            if attempt >= policy.max_attempts
                || !err.retryable
                || (err.status == 0 && err.code == "timeout")
                || (!keyed && op.method == "POST" && err.status != 429)
                || err
                    .retry_after_ms
                    .is_some_and(|ms| Duration::from_millis(ms) > policy.max_retry_after)
                || wait >= options.remaining()
                || matches!(mode, ResponseMode::Exec {until, ..} if wait >= until.saturating_duration_since(Instant::now()))
            {
                return Err(err);
            }
            options.pause(id, wait).await?;
            request = replay;
            delay = delay.saturating_mul(2).min(policy.max_delay);
            attempt += 1;
        }
    }

    pub(crate) async fn json<T: DeserializeOwned>(
        &self,
        id: &str,
        input: Input,
        options: CallOptions,
    ) -> Result<T> {
        let id = operation(id)?.id;
        let call = options.bounded(Some(self.config.timeout));
        self.request(
            id,
            input,
            &call,
            ResponseMode::Standard,
            |r, _| async move {
                let status = r.status().as_u16();
                decode(id, status, &read(id, r).await?)
            },
        )
        .await
    }

    pub(crate) async fn json_status(
        &self,
        id: &'static str,
        input: Input,
        options: CallOptions,
    ) -> Result<(u16, Value)> {
        let call = options.bounded(None);
        self.request(
            id,
            input,
            &call,
            ResponseMode::Standard,
            |r, _| async move {
                let status = r.status().as_u16();
                Ok((status, decode(id, status, &read(id, r).await?)?))
            },
        )
        .await
    }

    pub(crate) async fn void(&self, id: &str, input: Input, options: CallOptions) -> Result<()> {
        self.json::<Value>(id, input, options).await.map(drop)
    }

    pub(crate) async fn deleted(
        &self,
        id: &str,
        input: Input,
        options: CallOptions,
    ) -> Result<bool> {
        self.request(
            id,
            input,
            &options.bounded(Some(self.config.timeout)),
            ResponseMode::Accept404,
            |r, n| async move { Ok(r.status().as_u16() != 404 || n > 1) },
        )
        .await
    }

    /// Whether small pieces of an answer are joined. Only for the bindings, where each one costs a way over
    /// several threads, and the pieces of an HTTP client of the caller's own stay as they are.
    pub(crate) fn joins(&self) -> bool {
        #[cfg(feature = "bindings")]
        let joins = self.fetch.is_none();
        #[cfg(not(feature = "bindings"))]
        let joins = false;
        joins
    }

    /// an accepted answer, its body not begun, and the options with the end that holds for that
    pub(crate) async fn answer(
        &self,
        id: &'static str,
        input: Input,
        options: CallOptions,
    ) -> Result<(Response, CallOptions)> {
        let fallback = if operation(id)?.method == "HEAD" {
            Some(self.config.timeout)
        } else {
            crate::STREAM_TIMEOUT
        };
        let call = options.bounded(fallback);
        let response = self
            .request(
                id,
                input,
                &call,
                ResponseMode::Standard,
                |r, _attempt| async move {
                    #[cfg(feature = "bindings")]
                    self.decoded(id, &r, _attempt)?;
                    Ok(r)
                },
            )
            .await?;
        Ok((response, call))
    }

    pub(crate) async fn stream(
        &self,
        id: &'static str,
        input: Input,
        options: CallOptions,
    ) -> Result<(u16, HeaderMap, ByteStream)> {
        let (response, call) = self.answer(id, input, options).await?;
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let body = response_stream(id, response, call, self.joins());
        Ok((status, headers, body))
    }

    pub async fn call(&self, id: &str, input: Input, options: CallOptions) -> Result<Answer> {
        let op = operation(id)?;
        if op.method == "HEAD" || matches!(op.output, BodyKind::Binary | BodyKind::Ndjson) {
            let (status, headers, body) = self.stream(op.id, input, options).await?;
            Ok(Answer::Stream {
                status,
                headers,
                body,
            })
        } else {
            self.json(id, input, options).await.map(Answer::Json)
        }
    }
    pub async fn health(&self, options: CallOptions) -> Result<Health> {
        self.json("getHealth", Input::default(), options).await
    }
    pub async fn regions(&self, options: CallOptions) -> Result<RegionList> {
        self.json("listRegions", Input::default(), options).await
    }
    pub async fn me(&self, options: CallOptions) -> Result<Me> {
        self.json("getMe", Input::default(), options).await
    }
    pub async fn usage(&self, options: UsageOptions) -> Result<Usage> {
        self.json(
            "getUsage",
            Input::default().query("month", options.month),
            options.call,
        )
        .await
    }
    pub async fn set_default_region(
        &self,
        region: Option<&str>,
        options: CallOptions,
    ) -> Result<Option<String>> {
        Ok(self
            .json::<SetRegionResponse>(
                "setDefaultRegion",
                Input::default().json(json!({"region":region}))?,
                options,
            )
            .await?
            .region)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[test]
    fn input_key_overrides_call_headers_without_hiding_conflicts() {
        let mut call = CallOptions::default();
        call.headers.insert("Idempotency-Key".into(), "call".into());
        let input = Headers::from([("idempotency-KEY".into(), "input".into())]);
        assert_eq!(call.key(None, &input).unwrap().as_deref(), Some("input"));
        let empty = Headers::from([("Idempotency-Key".into(), String::new())]);
        assert_eq!(call.key(None, &empty).unwrap().as_deref(), Some("call"));
        assert_eq!(
            call.key(Some("other"), &Headers::new()).unwrap_err().code,
            "caller_error"
        );
        let mut conflict = input.clone();
        conflict.insert("Idempotency-Key".into(), "other".into());
        assert_eq!(call.key(None, &conflict).unwrap_err().code, "caller_error");
        call.headers = conflict;
        assert_eq!(call.key(None, &input).unwrap_err().code, "caller_error");
    }

    #[test]
    fn small_pieces_are_joined_when_they_are_there() {
        use futures::{FutureExt, channel::mpsc::unbounded};
        let piece = |size: usize, of: u8| Ok::<_, u8>(Bytes::from(vec![of; size]));
        let (sender, pieces) = unbounded();
        let send = |piece| sender.unbounded_send(piece).unwrap();
        let mut pieces = joined(pieces);
        let mut next = || pieces.next().now_or_never();
        assert_eq!(next(), None);
        // one alone goes out at once
        send(piece(100, 1));
        assert_eq!(next(), Some(Some(piece(100, 1))));
        assert_eq!(next(), None);
        // a large one is not copied, and an error comes once, after what was there before it
        let large = Bytes::from(vec![3; LARGE_PIECE]);
        let sent = [
            piece(100, 1),
            piece(50, 2),
            Ok(large.clone()),
            piece(7, 4),
            Err(5),
        ];
        sent.into_iter().for_each(send);
        let both = [vec![1; 100], vec![2; 50]].concat();
        assert_eq!(next(), Some(Some(Ok(both.into()))));
        let came = next().unwrap().unwrap().unwrap();
        assert_eq!((came.as_ptr(), came.len()), (large.as_ptr(), large.len()));
        assert_eq!(next(), Some(Some(piece(7, 4))));
        assert_eq!(next(), Some(Some(Err(5))));
        assert_eq!(next(), None);
        for _ in 0..65 {
            send(piece(4096, 6));
        }
        sender.close_channel();
        assert_eq!(next(), Some(Some(piece(JOINED_PIECES, 6))));
        assert_eq!(next(), Some(Some(piece(4096, 6))));
        assert_eq!(next(), Some(None));
    }

    #[cfg(feature = "bindings")]
    #[tokio::test]
    async fn a_slow_reader_gets_together_what_came_meanwhile() {
        use std::sync::atomic::AtomicUsize;
        const PIECES: usize = 1000;
        // how many are read ahead: what has room, one more, and when many are there at once, those joined in it
        for (joins, at_once, size, ahead, least) in [
            (true, false, 4096, 65, JOINED_PIECES / 2),
            (true, false, 1, 129, 64),
            (true, true, 4096, 129, JOINED_PIECES),
            (false, false, 4096, 2, 4096),
        ] {
            let given = Arc::new(AtomicUsize::new(0));
            let count = given.clone();
            let pieces = futures::stream::unfold(0, move |n| {
                let count = count.clone();
                async move {
                    if !at_once {
                        tokio::task::yield_now().await;
                    }
                    count.fetch_add(1, Ordering::Relaxed);
                    let piece = Bytes::from(vec![n as u8; size]);
                    let broken = || std::io::Error::other("gone");
                    let next = if n < PIECES { Ok(piece) } else { Err(broken()) };
                    (n <= PIECES).then_some((next, n + 1))
                }
            });
            let response = http::Response::new(reqwest::Body::wrap_stream(pieces)).into();
            let mut stream = response_stream("op", response, CallOptions::default(), joins);
            for _ in 0..10 * PIECES {
                tokio::task::yield_now().await;
            }
            assert_eq!(given.load(Ordering::Relaxed), ahead);
            let first = stream.next().await.unwrap().unwrap();
            // tokio's budget for a task can keep some back
            assert!(first.len() >= least, "{}", first.len());
            let mut all = first.to_vec();
            let error = loop {
                match stream.next().await.unwrap() {
                    Ok(piece) => all.extend_from_slice(&piece),
                    Err(error) => break error,
                }
            };
            assert_eq!(error.code, "network_error");
            let sent = (0..PIECES).flat_map(|n| vec![n as u8; size]);
            assert!(all.into_iter().eq(sent));
            assert!(stream.next().await.is_none());
        }
    }

    #[cfg(feature = "bindings")]
    #[tokio::test(start_paused = true)]
    async fn a_download_that_came_in_time_ends_also_after_its_deadline() {
        let cases = [
            (vec![LARGE_PIECE], false, None),
            (vec![LARGE_PIECE, 0], false, None),
            (vec![LARGE_PIECE; 2], false, Some("timeout")),
            (vec![LARGE_PIECE], true, Some("cancelled")),
        ];
        for joins in [true, false] {
            for (sizes, cancelled, expected) in &cases {
                let piece = |size| Ok::<_, Infallible>(Bytes::from(vec![7; size]));
                let pieces = futures::stream::iter(sizes.clone().into_iter().map(piece));
                let response = http::Response::new(reqwest::Body::wrap_stream(pieces)).into();
                let call = CallOptions {
                    deadline: Some(Instant::now() + Duration::from_secs(1)),
                    ..Default::default()
                };
                let mut stream = response_stream("op", response, call.clone(), joins);
                assert_eq!(stream.next().await.unwrap().unwrap().len(), LARGE_PIECE);
                sleep(Duration::from_secs(2)).await;
                if *cancelled {
                    call.cancel.cancel();
                }
                let error = stream.next().await.map(|next| next.unwrap_err().code);
                assert_eq!(error.as_deref(), *expected, "{joins} {sizes:?}");
                assert!(stream.next().await.is_none());
            }
        }
    }

    #[test]
    fn dropping_cleanup_without_a_runtime_is_safe() {
        drop(Cleanup::new(async { panic!("no runtime") }));
    }

    #[tokio::test(start_paused = true)]
    async fn a_result_that_is_ready_with_the_cancel_or_the_deadline_is_kept() {
        for expires in [true, false] {
            let call = CallOptions {
                deadline: Some(Instant::now() + Duration::from_millis(20)),
                ..Default::default()
            };
            let mut looks = 0;
            let answer = std::future::poll_fn(|_| {
                looks += 1;
                if looks == 1 {
                    return std::task::Poll::Pending;
                }
                std::task::Poll::Ready(Ok(looks))
            });
            let mut guarded = Box::pin(call.guard("op", answer));
            assert!(futures::poll!(&mut guarded).is_pending());
            if expires {
                tokio::time::advance(Duration::from_millis(40)).await;
            } else {
                call.cancel.cancel();
            }
            assert_eq!(guarded.await.unwrap(), 2);
            let late = call.guard("op", async { Ok(()) }).await.unwrap_err();
            assert_eq!(late.code, if expires { "timeout" } else { "cancelled" });
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancel_at_the_end_of_a_pause_wins() {
        let call = CallOptions::default();
        let mut pause = Box::pin(call.pause("op", Duration::from_millis(20)));
        assert!(futures::poll!(&mut pause).is_pending());
        tokio::time::advance(Duration::from_millis(40)).await;
        call.cancel.cancel();
        assert_eq!(pause.await.unwrap_err().code, "cancelled");
    }

    #[tokio::test]
    async fn a_call_that_uses_up_its_turns_still_ends_at_a_cancel_and_at_its_deadline() {
        async fn busy() -> Result<()> {
            loop {
                tokio::task::consume_budget().await
            }
        }
        let soon = Duration::from_millis(20);
        for expires in [true, false] {
            let call = CallOptions {
                deadline: expires.then(|| Instant::now() + soon),
                ..Default::default()
            };
            if !expires {
                let cancel = call.cancel.clone();
                tokio::spawn(async move {
                    sleep(soon).await;
                    cancel.cancel();
                });
            }
            let ended = tokio::time::timeout(Duration::from_secs(10), call.guard("op", busy()));
            let code = ended.await.unwrap().unwrap_err().code;
            assert_eq!(code, if expires { "timeout" } else { "cancelled" });
        }
    }

    #[tokio::test]
    async fn drop_during_cleanup_continues_the_same_operation() {
        let (resume, wait) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        let cleanup = Cleanup::new(async move {
            wait.await.unwrap();
            done.send(()).unwrap();
            Ok(())
        });
        let mut action = Box::pin(cleanup.finish(true, None));
        assert!(futures::poll!(&mut action).is_pending());
        drop(action);
        resume.send(()).unwrap();
        finished.await.unwrap();
    }
}
