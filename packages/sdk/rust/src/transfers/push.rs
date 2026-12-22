use super::{
    Transfers, again,
    feed::{Feed, Packer},
    spool::Pool,
};
use crate::{
    CallOptions, Client, Error, Headers, Input, Result, RetryOptions,
    http::{Body, Cleanup, ResponseMode, decode, read},
    wire::{CreateUploadRequest, PushFilesResponse},
};
use bytes::Bytes;
use futures::{
    Stream, StreamExt, TryStreamExt,
    future::{BoxFuture, join_all, try_join_all},
    stream::FuturesUnordered,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fmt, io,
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{OnceCell, RwLock, mpsc},
    time::Instant,
};

/// tries an upload gets when something on the way cuts it off
const ATTEMPTS: u32 = 3;
const START_TIMEOUT: Duration = Duration::from_secs(30);
/// how long a push waits for its uploads to be aborted; the rest goes on behind it
const ABORT_GRACE: Duration = Duration::from_secs(5);
/// what the parts in flight may add up to, and how many they are at most by default
const IN_FLIGHT_BYTES: usize = 256 * 1024 * 1024;
const IN_FLIGHT: usize = 8;

/// 8 parts, fewer where they would pass 256 MiB together, never under 2
pub fn parts_in_flight(part_size: usize) -> usize {
    (IN_FLIGHT_BYTES / part_size.max(1)).clamp(2, IN_FLIGHT)
}

/// One archive of a push. The closure writes all of it to the [`Feed`]; it runs on a blocking
/// thread, and again from the start when the archive has to be sent again.
#[derive(Clone)]
pub struct Archive {
    pub content_type: String,
    packer: Packer,
}
redacted_debug!(Archive, Feed);

impl Archive {
    pub fn new(
        content_type: impl Into<String>,
        packer: impl Fn(&mut Feed) -> io::Result<()> + Send + Sync + 'static,
    ) -> Self {
        Self {
            content_type: content_type.into(),
            packer: Arc::new(packer),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Route {
    /// kyora cloud: each archive a multipart upload
    #[default]
    Parts,
    /// a single kyora-vmd: each archive one streamed request
    Direct,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Step {
    Start,
    Part(usize),
    Complete,
    Direct,
}

/// an upload the server opened
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct Started {
    pub upload_id: String,
    pub part_size: usize,
    /// absent: Linux
    pub os: Option<String>,
}

#[derive(Clone, Copy, Debug)]
#[non_exhaustive]
pub struct PartProgress {
    /// the part that just finished
    pub n: usize,
    /// bytes in finished parts
    pub bytes: u64,
    /// parts cut so far, finished or not
    pub cut: usize,
}

#[derive(Clone, Copy, Debug)]
#[non_exhaustive]
pub struct Sent {
    pub parts: usize,
    pub bytes: u64,
}

/// sends the request, each time it is called
pub type Attempt<'a> = &'a (dyn Fn() -> BoxFuture<'a, Result<Value>> + Send + Sync);

/// What the caller sees and decides during a push. Shards count from 0.
pub trait Hooks: Send + Sync {
    /// Sends one request; the default does so once. Parts are retried around this.
    fn attempt<'a>(&'a self, step: Step, send: Attempt<'a>) -> BoxFuture<'a, Result<Value>> {
        let _ = step;
        send()
    }
    /// an error stops the push before anything is packed
    fn started(&self, upload: &Started) -> Result<()> {
        let _ = upload;
        Ok(())
    }
    fn part(&self, shard: usize, progress: PartProgress) {
        let _ = (shard, progress);
    }
    /// a shard's parts are all up; the sandbox unpacks it next
    fn sent(&self, shard: usize, sent: Sent) {
        let _ = (shard, sent);
    }
    /// what was cut off goes up again: this shard, or every one of a direct push
    fn restart(&self, shard: Option<usize>, error: &Error) {
        let _ = (shard, error);
    }
    /// parts stay in memory from now on, because of this
    fn disk_unusable(&self, cause: &io::Error) {
        let _ = cause;
    }
}
impl Hooks for () {}

#[derive(Clone)]
pub struct PushOptions<'h> {
    pub route: Route,
    /// all shards together, 1 to 32; by part size when unset
    pub parts_in_flight: Option<usize>,
    /// where parts wait for the network; the system's temporary directory when unset
    pub temp_dir: Option<PathBuf>,
    pub hooks: Arc<dyn Hooks + 'h>,
    pub call: CallOptions,
}
impl Default for PushOptions<'_> {
    fn default() -> Self {
        Self {
            route: Route::default(),
            parts_in_flight: None,
            temp_dir: None,
            hooks: Arc::new(()),
            call: CallOptions::default(),
        }
    }
}
impl fmt::Debug for PushOptions<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PushOptions").finish_non_exhaustive()
    }
}

#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct Pushed {
    /// the server's answer; over several shards summed, with the slowest unpack's time. What the
    /// server left out is 0.
    pub reply: PushFilesResponse,
    /// the same as JSON; a single shard's answer is as it came
    pub raw: Value,
    /// bytes on the wire
    pub sent: u64,
    /// the parts of a multipart push
    pub parts: Option<usize>,
}

/// uploads that were started and neither completed nor given up
#[derive(Default)]
struct Open {
    ids: Mutex<BTreeSet<String>>,
    /// set with `ids` locked, once the cleanup took them
    over: AtomicBool,
    /// read by every start under way
    starting: Arc<RwLock<()>>,
}
impl Open {
    fn ids(&self) -> MutexGuard<'_, BTreeSet<String>> {
        self.ids.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// a start adds its upload before it is over, so the starts are looked at first
    fn any(&self) -> bool {
        self.starting.try_write().is_err() || !self.ids().is_empty()
    }
    fn take(&self) -> BTreeSet<String> {
        let mut ids = self.ids();
        self.over.store(true, Ordering::Relaxed);
        std::mem::take(&mut *ids)
    }
    /// false when the cleanup has begun without this one
    fn add(&self, id: &str) -> bool {
        let mut ids = self.ids();
        let over = self.over.load(Ordering::Relaxed);
        if !over {
            ids.insert(id.into());
        }
        !over
    }
}

struct Push<'a> {
    transfers: Transfers<'a>,
    sandbox: &'a str,
    dest: &'a str,
    archives: &'a [Archive],
    /// what the last try of each archive wrote
    written: Vec<Mutex<Arc<AtomicU64>>>,
    options: &'a PushOptions<'a>,
    call: CallOptions,
    pool: OnceCell<Arc<Pool>>,
    disk_reported: std::sync::Once,
    open: Arc<Open>,
}

enum Failure {
    /// a start or a complete that may work as a new upload
    Restart(Error),
    Final(Error),
}

impl Transfers<'_> {
    /// Uploads the archives side by side and unpacks each into `dest`. The first to fail for good
    /// stops the others, and every upload that did not complete is aborted, also when this future
    /// is dropped or cancelled.
    pub async fn push(
        &self,
        sandbox: &str,
        dest: &str,
        archives: &[Archive],
        options: PushOptions<'_>,
    ) -> Result<Pushed> {
        if archives.is_empty() {
            return Err(Error::caller("nothing to push"));
        }
        if !matches!(options.parts_in_flight, None | Some(1..=32)) {
            return Err(Error::caller("parts in flight must be 1 to 32"));
        }
        let mut call = options.call.clone().bounded(None);
        call.retry = Some(RetryOptions::DISABLED);
        let push = Push {
            transfers: *self,
            sandbox,
            dest,
            archives,
            written: archives.iter().map(|_| Mutex::default()).collect(),
            options: &options,
            call: call.clone(),
            pool: OnceCell::new(),
            disk_reported: std::sync::Once::new(),
            open: Arc::default(),
        };
        let cleanup = push.cleanup();
        let result = call
            .guard("pushFiles", async {
                match options.route {
                    Route::Parts => push.in_parts().await,
                    Route::Direct => push.direct().await,
                }
            })
            .await;
        let grace = Instant::now() + ABORT_GRACE;
        let end = call.deadline.map_or(grace, |deadline| deadline.min(grace));
        let left = result.is_err() || push.open.any();
        cleanup.finish(left, Some(end)).await;
        let (replies, parts) = result?;
        let (reply, raw) = combine(replies);
        Ok(Pushed {
            reply,
            raw,
            sent: push.sent(),
            parts,
        })
    }
}

fn combine(replies: Vec<Value>) -> (PushFilesResponse, Value) {
    let mut all = PushFilesResponse::default();
    let mut slowest = json!(0);
    for reply in &replies {
        all.bytes += reply["bytes"].as_i64().unwrap_or(0);
        all.entries += reply["entries"].as_i64().unwrap_or(0);
        let took = &reply["durationMs"];
        if took.as_f64().is_some_and(|ms| ms > all.duration_ms) {
            all.duration_ms = took.as_f64().unwrap_or(0.0);
            slowest = took.clone();
        }
    }
    let raw = match <[Value; 1]>::try_from(replies) {
        Ok([reply]) => reply,
        Err(_) => json!({"bytes": all.bytes, "entries": all.entries, "durationMs": slowest}),
    };
    (all, raw)
}

fn object(op: &'static str, reply: Value) -> Result<Value> {
    match reply.is_object() {
        true => Ok(reply),
        false => Err(Error::bad(op, 200)),
    }
}

/// an answer that starts or stores nothing, treated as a gateway's
fn unusable(op: &'static str, detail: &str) -> Error {
    Error {
        message: format!("{op}: {detail}"),
        ..Error::bad(op, 502)
    }
}

async fn abort(client: &Client, sandbox: &str, id: &str, options: CallOptions) -> Result<()> {
    let input = Input::id(sandbox).path("upload", id);
    client.void("abortUpload", input, options).await
}

impl Push<'_> {
    /// a new one per try: the packer of the last may still be on its way out
    fn counter(&self, shard: usize) -> Arc<AtomicU64> {
        let fresh = Arc::<AtomicU64>::default();
        *self.written[shard]
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = fresh.clone();
        fresh
    }
    fn sent(&self) -> u64 {
        let count = |n: &Mutex<Arc<AtomicU64>>| {
            let n = n.lock().unwrap_or_else(PoisonError::into_inner);
            n.load(Ordering::Relaxed)
        };
        self.written.iter().map(count).sum()
    }

    fn detached_options(call: &CallOptions) -> CallOptions {
        CallOptions {
            timeout: Some(START_TIMEOUT),
            headers: call.headers.clone(),
            retry: call.retry,
            ..CallOptions::default()
        }
    }

    fn cleanup(&self) -> Cleanup {
        let client = self.transfers.0.clone();
        let sandbox = self.sandbox.to_owned();
        let options = Self::detached_options(&self.call);
        let open = self.open.clone();
        Cleanup::new(async move {
            let ids = open.take();
            let aborts = ids
                .iter()
                .map(|id| abort(&client, &sandbox, id, options.clone()));
            let (_, _started) = tokio::join!(join_all(aborts), open.starting.write());
            Ok(())
        })
    }

    async fn request(
        &self,
        op: &'static str,
        input: Input,
        timeout: Option<Duration>,
    ) -> Result<Value> {
        let call = self.call.clone().bounded(timeout);
        self.transfers
            .0
            .request(
                op,
                input,
                &call,
                ResponseMode::Standard,
                |r, _| async move {
                    let status = r.status().as_u16();
                    decode(op, status, &read(op, r).await?)
                },
            )
            .await
    }

    async fn in_parts(&self) -> Result<(Vec<Value>, Option<usize>)> {
        let shards = (0..self.archives.len()).map(|shard| self.shard(shard));
        let (replies, parts): (Vec<_>, Vec<_>) = try_join_all(shards).await?.into_iter().unzip();
        Ok((replies, Some(parts.iter().sum())))
    }

    /// Parts retry on their own. A start or a complete that was cut off is not repeated as such,
    /// since the server takes neither twice: the archive is packed and sent as a new upload.
    async fn shard(&self, shard: usize) -> Result<(Value, usize)> {
        let mut attempt = 1;
        loop {
            let mut opened = None;
            let error = match self.upload(shard, &mut opened).await {
                Ok(done) => return Ok(done),
                Err(Failure::Restart(e)) if attempt < ATTEMPTS && e.cut_off() => e,
                Err(Failure::Restart(e) | Failure::Final(e)) => return Err(e),
            };
            if let Some(id) = opened {
                let options = Self::detached_options(&self.call);
                let aborted = abort(self.transfers.0, self.sandbox, &id, options).await;
                if aborted.is_ok() {
                    self.open.ids().remove(&id);
                }
            }
            self.options.hooks.restart(Some(shard), &error);
            self.pause("createUpload", attempt).await?;
            attempt += 1;
        }
    }

    async fn pause(&self, op: &'static str, attempt: u32) -> Result<()> {
        self.call
            .pause(op, Duration::from_secs(1 << (attempt - 1)))
            .await
    }

    async fn upload(
        &self,
        shard: usize,
        opened: &mut Option<String>,
    ) -> Result<(Value, usize), Failure> {
        let hooks = &*self.options.hooks;
        let start = || -> BoxFuture<'_, _> { Box::pin(self.start(shard)) };
        let reply = hooks.attempt(Step::Start, &start).await;
        let reply = reply.map_err(Failure::Restart)?;
        *opened = upload_id(&reply).map(str::to_owned);
        let started = read_start(&reply).map_err(Failure::Restart)?;
        let id = started.upload_id.as_str();
        hooks.started(&started).map_err(Failure::Final)?;

        let parts = (self.send_parts(shard, &started).await).map_err(Failure::Final)?;
        let body = json!({ "parts": parts });
        let complete = || -> BoxFuture<'_, _> {
            let input = Input::id(self.sandbox).path("upload", id).json(&body);
            Box::pin(async move { self.request("completeUpload", input?, None).await })
        };
        let reply = hooks.attempt(Step::Complete, &complete).await;
        let reply = reply.map_err(Failure::Restart)?;
        self.open.ids().remove(id);
        let reply = object("completeUpload", reply).map_err(Failure::Final)?;
        Ok((reply, parts.len()))
    }

    /// Goes on when the caller gives up, since the answer names an upload to abort. One that comes
    /// after the cleanup began is aborted here, so that no start waits for another.
    async fn start(&self, shard: usize) -> Result<Value> {
        const OP: &str = "createUpload";
        let input = Input::id(self.sandbox).json(CreateUploadRequest {
            dest: Some(self.dest.into()),
            content_type: Some(self.archives[shard].content_type.clone()),
        })?;
        let client = self.transfers.0.clone();
        let options = Self::detached_options(&self.call);
        let open = self.open.clone();
        let sandbox = self.sandbox.to_owned();
        let starting = open.starting.clone().read_owned().await;
        let start = tokio::spawn(async move {
            let _starting = starting;
            let reply: Value = client.json(OP, input, options.clone()).await?;
            if let Some(id) = upload_id(&reply)
                && !open.add(id)
            {
                let _ = abort(&client, &sandbox, id, options).await;
            }
            Ok(reply)
        });
        start.await.unwrap_or_else(|_| Err(Error::network(OP)))
    }

    async fn send_parts(&self, shard: usize, upload: &Started) -> Result<Vec<Value>> {
        let hooks = &*self.options.hooks;
        let pool = self.pool.get_or_init(|| async {
            let size =
                (self.options.parts_in_flight).unwrap_or_else(|| parts_in_flight(upload.part_size));
            let dir = self.options.temp_dir.clone();
            Pool::new(size, dir.unwrap_or_else(std::env::temp_dir))
        });
        let pool = pool.await;
        let mut feed = Feed::parts(
            self.archives[shard].packer.clone(),
            self.counter(shard),
            pool.clone(),
            upload.part_size,
        );
        let mut running = FuturesUnordered::new();
        let mut etags = Vec::new();
        let mut packing = true;
        let mut cut = 0;
        let mut bytes = 0;
        loop {
            tokio::select! {
                part = feed.recv(), if packing => match part {
                    Some(part) => {
                        let part = part.map_err(|e| Error::other(e.to_string()))?;
                        if let Some(cause) = pool.disk_failure() {
                            self.disk_reported.call_once(|| hooks.disk_unusable(cause));
                        }
                        cut += 1;
                        let n = cut;
                        running.push(async move {
                            let etag = self.send_part(&upload.upload_id, n, &part).await?;
                            Result::Ok((n, etag, part.len() as u64))
                        });
                    }
                    None => packing = false,
                },
                Some(done) = running.next() => {
                    let (n, etag, size) = done?;
                    bytes += size;
                    etags.push((n, etag));
                    hooks.part(shard, PartProgress { n, bytes, cut });
                }
                else => break,
            }
        }
        hooks.sent(shard, Sent { parts: cut, bytes });
        etags.sort_by_key(|(n, _)| *n);
        Ok(etags
            .into_iter()
            .map(|(n, etag)| json!({ "n": n, "etag": etag }))
            .collect())
    }

    async fn send_part(&self, upload: &str, n: usize, part: &super::spool::Part) -> Result<Value> {
        let put = || -> BoxFuture<'_, _> { Box::pin(self.put_part(upload, n, part)) };
        let mut attempt = 0;
        loop {
            let error = match self.options.hooks.attempt(Step::Part(n), &put).await {
                Ok(etag) => return Ok(etag),
                Err(error) => error,
            };
            let Some(wait) = again(&error, attempt) else {
                return Err(error);
            };
            self.call.pause("uploadPart", wait).await?;
            attempt += 1;
        }
    }

    /// the part's length goes first: storage takes no body of unknown length
    async fn put_part(&self, upload: &str, n: usize, part: &super::spool::Part) -> Result<Value> {
        let op = "uploadPart";
        let mut input = Input::id(self.sandbox).path("upload", upload).path("n", n);
        input.headers = Headers::from([("content-length".into(), part.len().to_string())]);
        let (body, mut failure) = watched(part.stream());
        input.body = Some(body);
        let etag = self
            .transfers
            .0
            .request(
                op,
                input,
                &self.call,
                ResponseMode::Standard,
                |r, _| async move {
                    let header = r.headers().get("etag").and_then(|v| v.to_str().ok());
                    let header = header.map(str::to_owned);
                    let body = read(op, r).await;
                    let named = (body.as_ref().ok())
                        .and_then(|body| serde_json::from_slice::<Value>(body).ok())
                        .and_then(|body| body["etag"].as_str().map(str::to_owned));
                    let etag = named.filter(|s| !s.is_empty()).or(header);
                    let etag = etag.filter(|s| !s.is_empty()).map(Value::String);
                    etag.ok_or_else(|| match body {
                        Ok(_) => unusable(op, "the reply carried no etag"),
                        Err(error) => error,
                    })
                },
            )
            .await;
        etag.map_err(|error| failure.try_recv().unwrap_or(error))
    }

    async fn direct(&self) -> Result<(Vec<Value>, Option<usize>)> {
        let mut attempt = 1;
        loop {
            let shards = (0..self.archives.len()).map(|shard| async move {
                let put = || -> BoxFuture<'_, _> { Box::pin(self.put_archive(shard)) };
                self.options.hooks.attempt(Step::Direct, &put).await
            });
            match try_join_all(shards).await {
                Ok(replies) => {
                    let replies = replies.into_iter().map(|reply| object("pushFiles", reply));
                    return Ok((replies.collect::<Result<_>>()?, None));
                }
                Err(error) if attempt < ATTEMPTS && error.cut_off() => {
                    self.options.hooks.restart(None, &error);
                    self.pause("pushFiles", attempt).await?;
                    attempt += 1;
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn put_archive(&self, shard: usize) -> Result<Value> {
        let archive = &self.archives[shard];
        let feed = Feed::stream(archive.packer.clone(), self.counter(shard));
        let (body, mut failure) = watched(futures::stream::unfold(feed, |mut feed| async move {
            let chunk = feed.recv().await?;
            Some((chunk.map_err(|cause| Error::other(cause.to_string())), feed))
        }));
        let mut input = Input::id(self.sandbox).query("dest", self.dest);
        input.content_type = Some(archive.content_type.clone());
        input.body = Some(body);
        let reply = self.request("pushFiles", input, None).await;
        reply.map_err(|error| failure.try_recv().unwrap_or(error))
    }
}

/// a body, and the error to report instead when it was the body that failed
fn watched(
    source: impl Stream<Item = Result<Bytes>> + Send + 'static,
) -> (Body, mpsc::Receiver<Error>) {
    let (failed, failure) = mpsc::channel(1);
    let body = source.map_err(move |error| {
        let _ = failed.try_send(error);
        io::ErrorKind::InvalidData
    });
    (Body::stream(body), failure)
}

fn upload_id(reply: &Value) -> Option<&str> {
    reply["uploadId"].as_str().filter(|id| !id.is_empty())
}

fn read_start(reply: &Value) -> Result<Started> {
    let op = "createUpload";
    let id = upload_id(reply)
        .ok_or_else(|| unusable(op, "the server started no upload (no uploadId)"))?;
    let size = reply["partSize"].as_u64();
    let size = size.filter(|size| (64 * 1024..=256 * 1024 * 1024).contains(size));
    Ok(Started {
        upload_id: id.into(),
        part_size: size.ok_or_else(|| {
            let asked = &reply["partSize"];
            unusable(op, &format!("the server asked for {asked}-byte parts"))
        })? as usize,
        os: reply["os"].as_str().map(str::to_owned),
    })
}
