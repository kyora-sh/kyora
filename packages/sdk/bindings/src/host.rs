use crate::{Output, Problem, Reading, process::Local};
use bytes::Bytes;
use futures::{Stream, StreamExt, stream};
use http::{Extensions, HeaderMap};
use http_body_util::BodyExt;
use kyora::bindings::{Broken, Cleanups, Event, Failed, Fetch, Fetched, Stdio};
use std::{
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    runtime::Handle,
    sync::{oneshot, watch},
};
use tokio_util::sync::{CancellationToken, DropGuard};

macro_rules! hidden {
    ($($name:ident),+) => {$(
        impl std::fmt::Debug for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.debug_struct(stringify!($name)).finish_non_exhaustive()
            }
        }
    )+};
}
pub(crate) use hidden;

/// The other language's side of a call. `post` is called on any thread and in order, and may
/// neither wait nor fail: a message that nobody can take any more is dropped.
pub trait Host: Send + Sync + 'static {
    fn post(&self, message: Message);
}

pub enum Message {
    /// One that is dropped without an answer has failed.
    Ask { id: u64, ask: Ask, reply: Reply },
    /// Nobody waits for this answer any more: the callback is to be cancelled, and its reply to be
    /// dropped when it has ended.
    Withdrawn(u64),
    /// Comes once. An output that is not taken is dropped, which cleans up after it.
    Ended(Result<Output, Problem>),
    /// what `settled` was asked for
    Settled,
}

pub enum Ask {
    /// answered with `Done`
    Report(Event),
    /// answered with `Done` when the batch has nothing more
    Output(Batch),
    /// the next chunk of a source, answered with `Chunk`
    Pull(u64),
    /// Comes once for each source, after its last `Pull` has ended. Answered with `Done`.
    Close(u64),
    /// a request for the caller's own HTTP client, answered with `Fetched` or `Lost`
    Fetch(Request),
}

/// The chunks of a command's output that came together. The host takes one after the other and is
/// done with one when it asks for the next.
pub struct Batch(Local<Arc<kyora::bindings::Batch>>);

impl Batch {
    pub(crate) fn new(batch: Arc<kyora::bindings::Batch>) -> Self {
        Self(Local::new(batch))
    }
    /// Nothing at the end, and nothing any more once the call was cancelled or has ended.
    pub fn next(&self) -> Option<(Stdio, Bytes)> {
        let (stdio, data) = self.0.get()?.next()?;
        Some((stdio, data.into()))
    }
}

pub enum Answer {
    Done,
    /// no chunk: the end
    Chunk(Option<Bytes>),
    /// `source` is a number of the host's own choice
    Fetched {
        status: u16,
        headers: HeaderMap,
        source: u64,
    },
    /// the caller's code failed, and the host keeps what was raised
    Failed,
    /// the caller's client lost the connection, in its words
    Lost(String),
}

enum Answered {
    Done,
    Chunk(Option<Bytes>),
    Fetched(u16, HeaderMap, Source),
    Failed,
    Lost(String),
}

pub struct Reply(Local<Asked>);

struct Asked {
    answer: oneshot::Sender<Answered>,
    line: Line,
    _ended: DropGuard,
}

impl Reply {
    /// from any thread
    pub fn answer(mut self, answer: Answer) {
        let Some(asked) = self.0.take() else { return };
        let answered = match answer {
            Answer::Done => Answered::Done,
            Answer::Chunk(chunk) => Answered::Chunk(chunk),
            Answer::Fetched {
                status,
                headers,
                source,
            } => Answered::Fetched(status, headers, Source::new(source, &asked.line)),
            Answer::Failed => Answered::Failed,
            Answer::Lost(words) => Answered::Lost(words),
        };
        let _ = asked.answer.send(answered);
    }
}

pub enum Payload {
    Nothing,
    Bytes(Bytes),
    Stream(Reading),
}

pub struct Request {
    pub method: String,
    pub url: String,
    pub headers: HeaderMap,
    pub body: Payload,
}

/// what the calls of a session have in common in one process
pub(crate) struct Scope {
    pub(crate) handle: Handle,
    /// all that its ended calls have left behind
    pub(crate) cleanups: Cleanups,
    /// its calls and streams that have not ended
    pub(crate) running: Cleanups,
    /// the session is closed
    pub(crate) closed: CancellationToken,
    /// how long the end of a cancelled callback, or the close of a source, is waited for
    pub(crate) patience: Duration,
}

impl Scope {
    /// the end of a call or stream that was cut, by its session or for this reason
    pub(crate) fn cut(&self, reason: &str) -> Problem {
        Problem::cancelled(match self.closed.is_cancelled() {
            true => "closed",
            false => reason,
        })
    }
}

/// what a call says to its host
#[derive(Clone)]
pub(crate) struct Line(Arc<Inner>);

struct Inner {
    host: Arc<dyn Host>,
    cleanups: Cleanups,
    scope: Arc<Scope>,
    next: AtomicU64,
    /// the sources that are not closed yet
    open: watch::Sender<usize>,
}

impl Line {
    pub(crate) fn new(host: Arc<dyn Host>, scope: &Arc<Scope>) -> Self {
        Self(Arc::new(Inner {
            host,
            cleanups: scope.cleanups.under(),
            scope: scope.clone(),
            next: AtomicU64::new(0),
            open: watch::Sender::new(0),
        }))
    }
    pub(crate) fn host(&self) -> &Arc<dyn Host> {
        &self.0.host
    }
    pub(crate) fn scope(&self) -> &Scope {
        &self.0.scope
    }
    pub(crate) fn cleanups(&self) -> &Cleanups {
        &self.0.cleanups
    }
    /// posts `Settled` once nothing runs in the background for this call
    pub(crate) fn settled(&self, host: Arc<dyn Host>) {
        let cleanups = self.0.cleanups.clone();
        self.scope().handle.spawn(async move {
            cleanups.idle().await;
            host.post(Message::Settled);
        });
    }
    /// Goes on in the background and counts from now on, but only for so long: a callback that does
    /// not end holds up nobody, and what comes after it still comes.
    fn owe(&self, cleanup: impl Future<Output = ()> + Send + 'static) {
        let (counted, patience) = (self.0.cleanups.count(), self.scope().patience);
        self.scope().handle.spawn(async move {
            let mut cleanup = std::pin::pin!(cleanup);
            let late = tokio::time::timeout(patience, &mut cleanup).await.is_err();
            drop(counted);
            if late {
                cleanup.await;
            }
        });
    }

    /// What reads a source may be dropped by a task of its own, so its close can be asked for only
    /// after the call or the stream has ended: it is owed from here.
    pub(crate) fn owe_sources(&self) {
        let mut open = self.0.open.subscribe();
        if *open.borrow_and_update() > 0 {
            self.owe(async move {
                let _ = open.wait_for(|open| *open == 0).await;
            });
        }
    }

    async fn ask(&self, ask: Ask, ended: CancellationToken) -> Answered {
        let id = self.0.next.fetch_add(1, Ordering::Relaxed);
        let (answer, answered) = oneshot::channel();
        let mut waiting = Waiting {
            id,
            line: self,
            ended: Some(ended.clone()),
        };
        self.0.host.post(Message::Ask {
            id,
            ask,
            reply: Reply(Local::new(Asked {
                answer,
                line: self.clone(),
                _ended: ended.drop_guard(),
            })),
        });
        let answered = answered.await;
        waiting.ended = None;
        answered.unwrap_or(Answered::Failed)
    }

    pub(crate) async fn done(&self, ask: Ask) -> Result<(), Failed> {
        match self.ask(ask, CancellationToken::new()).await {
            Answered::Done => Ok(()),
            _ => Err(Failed),
        }
    }

    pub(crate) fn fetch(&self) -> Fetch {
        let line = self.clone();
        Arc::new(move |request| {
            let line = line.clone();
            Box::pin(async move {
                let ask = Ask::Fetch(Request::new(request, &line));
                match line.ask(ask, CancellationToken::new()).await {
                    Answered::Fetched(status, headers, source) => {
                        let unread = Unread::new(source);
                        let mut extensions = Extensions::new();
                        extensions.insert(unread.clone());
                        Ok(Fetched {
                            status,
                            headers,
                            body: unread.chunks().boxed(),
                            extensions,
                        })
                    }
                    Answered::Lost(words) => Err(Broken::Lost(words)),
                    _ => Err(Broken::Failed(Failed)),
                }
            })
        })
    }
}

/// a question whose answer is waited for
struct Waiting<'a> {
    id: u64,
    line: &'a Line,
    ended: Option<CancellationToken>,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        if let Some(ended) = self.ended.take() {
            self.line.0.host.post(Message::Withdrawn(self.id));
            self.line.owe(async move { ended.cancelled().await });
        }
    }
}

impl Request {
    fn new(mut request: reqwest::Request, line: &Line) -> Self {
        let body = match request.body_mut().take() {
            None => Payload::Nothing,
            Some(body) => match body.as_bytes() {
                Some(bytes) => Payload::Bytes(Bytes::copy_from_slice(bytes)),
                None => {
                    let chunks = body.into_data_stream();
                    let lost = |_| Problem::internal("the body of the request broke off");
                    Payload::Stream(Reading::new(chunks.map(move |c| c.map_err(lost)), line))
                }
            },
        };
        Self {
            method: request.method().to_string(),
            url: request.url().to_string(),
            headers: std::mem::take(request.headers_mut()),
            body,
        }
    }
}

/// Chunks that the host has: an upload's data, or the answer of the caller's client. The host is
/// asked to close it when it is dropped.
pub(crate) struct Source {
    id: u64,
    line: Line,
    pulled: CancellationToken,
    /// the host reads and closes it on its own
    returned: bool,
}

impl Source {
    pub(crate) fn new(id: u64, line: &Line) -> Self {
        line.0.open.send_modify(|open| *open += 1);
        let pulled = CancellationToken::new();
        pulled.cancel();
        Self {
            id,
            line: line.clone(),
            pulled,
            returned: false,
        }
    }

    /// the host is not asked for it any more
    pub(crate) fn give_back(mut self) -> u64 {
        self.returned = true;
        self.id
    }

    async fn pull(&mut self) -> Option<Result<Bytes, Broken>> {
        self.pulled = CancellationToken::new();
        let ask = self.line.ask(Ask::Pull(self.id), self.pulled.clone());
        match ask.await {
            Answered::Chunk(chunk) => chunk.map(Ok),
            Answered::Lost(words) => Some(Err(Broken::Lost(words))),
            _ => Some(Err(Broken::Failed(Failed))),
        }
    }

    pub(crate) fn chunks(self) -> impl Stream<Item = Result<Bytes, Broken>> + Send + 'static {
        stream::unfold(Some(self), |source| async {
            let mut source = source?;
            let chunk = source.pull().await?;
            let left = chunk.is_ok().then_some(source);
            Some((chunk, left))
        })
    }
}

impl Drop for Source {
    fn drop(&mut self) {
        let closed = Closed(self.line.clone());
        if self.returned {
            return;
        }
        let (id, line, pulled) = (self.id, self.line.clone(), self.pulled.clone());
        self.line.owe(async move {
            let _closed = closed;
            // a generator that still runs cannot be closed
            pulled.cancelled().await;
            let _ = line.done(Ask::Close(id)).await;
        });
    }
}

/// The body of an answer until somebody begins to read it: this crate, or the host that gets it back.
#[derive(Clone)]
pub(crate) struct Unread(Arc<Mutex<Option<Source>>>);

impl Unread {
    fn new(source: Source) -> Self {
        Self(Arc::new(Mutex::new(Some(source))))
    }
    pub(crate) fn take(&self) -> Option<Source> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
    fn chunks(self) -> impl Stream<Item = Result<Bytes, Broken>> + Send + 'static {
        stream::iter([self]).flat_map(|unread| match unread.take() {
            Some(source) => source.chunks().left_stream(),
            None => stream::empty().right_stream(),
        })
    }
}

struct Closed(Line);
impl Drop for Closed {
    fn drop(&mut self) {
        self.0.0.open.send_modify(|open| *open -= 1);
    }
}

hidden!(Message, Ask, Batch, Answer, Reply, Request, Payload);
