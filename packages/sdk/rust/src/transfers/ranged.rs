use super::{Transfers, again};
use crate::{
    ByteStream, CallOptions, Client, Error, Input, Result, RetryOptions,
    http::{BodyKind, Operation, ResponseMode, response_stream},
};
use bytes::{Buf, Bytes, BytesMut};
use futures::{Stream, StreamExt, future::BoxFuture};
use reqwest::{
    Response, Url,
    header::{
        ACCEPT_RANGES, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_LOCATION, CONTENT_RANGE, ETAG,
        HeaderMap, HeaderName,
    },
};
use std::{collections::VecDeque, fmt, io, sync::Arc};
use tokio::{runtime::Handle, sync::watch, task::JoinHandle};

/// bytes per ranged request
const WINDOW: usize = 16 * 1024 * 1024;
/// windows in flight or waiting their turn, the one being handed on included
const WINDOWS: usize = 4;
const SLICE: usize = 1024 * 1024;

const RANGE: &str = "downloadRange";
static DOWNLOAD_RANGE: Operation = Operation {
    id: RANGE,
    method: "GET",
    path: "",
    keyed: false,
    input: BodyKind::None,
    content_types: &[],
    output: BodyKind::Binary,
};

/// asked only for a download that offers byte ranges: whether to use them
pub type UseRanges<'h> = Arc<dyn Fn() -> BoxFuture<'h, Result<bool>> + Send + Sync + 'h>;

#[derive(Clone, Default)]
pub struct DownloadOptions<'h> {
    /// ask for a zstd archive
    pub zstd: bool,
    /// unset: always
    pub use_ranges: Option<UseRanges<'h>>,
    pub call: CallOptions,
}

#[non_exhaustive]
pub struct Download {
    pub headers: HeaderMap,
    /// fetched as parallel byte ranges
    pub ranged: bool,
    pub body: ByteStream,
}
redacted_debug!(DownloadOptions<'_>, Download, Reader);

impl Transfers<'_> {
    /// The archive of the paths, in order. A large one the server offers in byte ranges comes as
    /// 16 MiB ranges, four at a time; anything else as the one response it is.
    pub async fn download(
        &self,
        sandbox: &str,
        paths: &[String],
        options: DownloadOptions<'_>,
    ) -> Result<Download> {
        let id = "pullFiles";
        let input = Input::id(sandbox)
            .query("path", paths.to_vec())
            .query("compress", options.zstd.then_some("zstd"));
        let call = options.call.bounded(None);
        let response = (self.0)
            .request(
                id,
                input,
                &call,
                ResponseMode::Standard,
                |r, _| async move { Ok(r) },
            )
            .await?;
        let headers = response.headers().clone();
        let offered = ranged_size(&headers, WINDOW).zip(self.0.location(&response));
        let first = response_stream(id, response, call.clone(), self.0.joins());
        let ranges = match (offered, options.use_ranges) {
            (Some(offered), Some(ask)) => call.guard(id, ask()).await?.then_some(offered),
            (offered, _) => offered,
        };
        let Some((size, url)) = ranges else {
            return Ok(Download {
                headers,
                ranged: false,
                body: first,
            });
        };
        let object = Object {
            client: self.0.clone(),
            url,
            etag: text(&headers, ETAG).map(str::to_owned),
            size,
            call: call.clone(),
        };
        let body = Box::pin(ranged(first, Arc::new(object), WINDOW, WINDOWS));
        Ok(Download {
            headers,
            ranged: true,
            body: guarded(id, body, call),
        })
    }
}

impl Client {
    /// where the response says its object is, when that is under the API: the token goes nowhere else
    fn location(&self, response: &Response) -> Option<Url> {
        let location = text(response.headers(), CONTENT_LOCATION)?;
        let mut url = response.url().join(location).ok()?;
        url.set_fragment(None);
        url.as_str()
            .strip_prefix(&self.config.base_url)?
            .starts_with('/')
            .then_some(url)
    }
}

fn text(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

/// the size of an object that is offered in byte ranges and is more than one window
fn ranged_size(headers: &HeaderMap, window: usize) -> Option<usize> {
    let bytes = |unit: &str| unit.trim().eq_ignore_ascii_case("bytes");
    if !text(headers, ACCEPT_RANGES)?.split(',').any(bytes)
        || headers.contains_key(CONTENT_ENCODING)
    {
        return None;
    }
    let size = text(headers, CONTENT_LENGTH)?.parse().ok()?;
    (size > window).then_some(size)
}

fn parse_range(value: &str) -> Option<(usize, usize, Option<usize>)> {
    let (range, size) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let size = match size {
        "*" => None,
        size => Some(size.parse().ok()?),
    };
    Some((start.parse().ok()?, end.parse().ok()?, size))
}

fn cut_short(op: &'static str, detail: impl fmt::Display) -> Error {
    Error {
        message: format!("{op}: {detail}"),
        ..Error::network(op)
    }
}

struct Object {
    client: Client,
    url: Url,
    etag: Option<String>,
    size: usize,
    call: CallOptions,
}

/// whether the ranges work: a failed window outweighs one that came
#[derive(Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Open,
    Proved,
    Failed,
}

impl Object {
    async fn window(
        &self,
        start: usize,
        len: usize,
        verdict: &watch::Sender<Verdict>,
    ) -> Result<Bytes> {
        let mut attempt = 0;
        loop {
            let error = match self.fetch(start, len, verdict).await {
                Ok(bytes) => return Ok(bytes),
                Err(error) => error,
            };
            let Some(wait) = again(&error, attempt) else {
                return Err(error);
            };
            self.call.pause(RANGE, wait).await?;
            attempt += 1;
        }
    }

    async fn fetch(
        &self,
        start: usize,
        len: usize,
        verdict: &watch::Sender<Verdict>,
    ) -> Result<Bytes> {
        let end = start + len - 1;
        let mut input = Input::default();
        let range = format!("bytes={start}-{end}");
        input.headers.insert("range".into(), range);
        if let Some(etag) = &self.etag {
            input.headers.insert("if-match".into(), etag.clone());
        }
        let call = CallOptions {
            retry: Some(RetryOptions::DISABLED),
            ..self.call.clone()
        };
        let mode = ResponseMode::Standard;
        let url = self.url.clone();
        let result = self
            .client
            .perform(&DOWNLOAD_RANGE, url, input, &call, mode, |response, _| {
                self.read(response, start, len, verdict)
            })
            .await;
        result.map_err(|error| {
            let what = format!("bytes {start}-{end}");
            if error.operation.is_none() || error.detail().starts_with(&what) {
                return error;
            }
            let message = format!("{RANGE}: {what}: {}", error.detail());
            Error { message, ..error }
        })
    }

    async fn read(
        &self,
        mut response: Response,
        start: usize,
        len: usize,
        verdict: &watch::Sender<Verdict>,
    ) -> Result<Bytes> {
        let status = response.status().as_u16();
        let what = format!("{RANGE}: bytes {start}-{}", start + len - 1);
        let refused = |detail: String| Error {
            message: format!("{what}: {detail}"),
            ..Error::bad(RANGE, status)
        };
        let range = text(response.headers(), CONTENT_RANGE);
        let exact = range.and_then(parse_range).is_some_and(|(from, to, size)| {
            from == start && to == start + len - 1 && size.is_none_or(|size| size == self.size)
        });
        if status != 206 || !exact {
            let range = self
                .client
                .redact(range.unwrap_or("without a content-range"));
            return Err(refused(format!("the server answered {status} {range}")));
        }
        verdict.send_if_modified(|verdict| {
            let open = *verdict == Verdict::Open;
            if open {
                *verdict = Verdict::Proved;
            }
            open
        });
        let mut data = BytesMut::with_capacity(len);
        while let Some(chunk) = response.chunk().await.map_err(|cause| {
            let error = Error::interrupted(RANGE, &cause, true);
            let message = format!("{what} broke off: {}", error.detail());
            Error { message, ..error }
        })? {
            if data.len() + chunk.len() > len {
                return Err(refused("more bytes came than were asked for".into()));
            }
            data.extend_from_slice(&chunk);
        }
        if data.len() < len {
            return Err(Error {
                message: format!("{what} ended after {} of {len} bytes", data.len()),
                ..Error::network(RANGE)
            });
        }
        Ok(data.freeze())
    }
}

/// A window that did not come has failed, also when its task ended with the runtime.
struct Outcome {
    verdict: Arc<watch::Sender<Verdict>>,
    came: bool,
}
impl Outcome {
    async fn of(mut self, object: Arc<Object>, start: usize, len: usize) -> Result<Bytes> {
        let result = object.window(start, len, &self.verdict).await;
        self.came = result.is_ok();
        result
    }
}
impl Drop for Outcome {
    fn drop(&mut self) {
        if !self.came {
            self.verdict.send_replace(Verdict::Failed);
        }
    }
}

struct Window(JoinHandle<Result<Bytes>>);
impl Drop for Window {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// The object as one ordered stream. The first window comes from `first`, while the next ones are
/// fetched beside it. `first` is dropped only once a range proved itself and none failed; else it
/// is read to its end, as it would have been without ranges.
fn ranged(
    mut first: ByteStream,
    object: Arc<Object>,
    window: usize,
    windows: usize,
) -> impl Stream<Item = Result<Bytes>> + Send {
    let op = "pullFiles";
    let size = object.size;
    let (verdict, mut decided) = watch::channel(Verdict::Open);
    let verdict = Arc::new(verdict);
    let mut next = window;
    let mut fetch = move || {
        let start = next;
        next = size.min(start.saturating_add(window));
        (start < size).then(|| {
            let (object, verdict) = (object.clone(), verdict.clone());
            let len = next - start;
            let came = false;
            Window(tokio::spawn(
                Outcome { verdict, came }.of(object, start, len),
            ))
        })
    };
    let mut ahead: VecDeque<Window> = (1..windows).map_while(|_| fetch()).collect();
    async_stream::try_stream! {
        let mut at = 0;
        let mut ranges = true;
        while at < size {
            let Some(chunk) = first.next().await else {
                Err(cut_short(op, format!("the download ended after {at} of {size} bytes")))?;
                break;
            };
            let mut chunk = chunk?;
            if at + chunk.len() > size {
                Err(cut_short(op, format!("the download is longer than the {size} bytes it announced")))?;
            }
            if ranges && at + chunk.len() >= window {
                let head = chunk.split_to(window - at);
                at = window;
                yield head;
                let _ = decided.wait_for(|verdict| *verdict != Verdict::Open).await;
                if *decided.borrow() == Verdict::Proved {
                    break;
                }
                ranges = false;
                ahead.clear();
            }
            if chunk.has_remaining() {
                at += chunk.len();
                yield chunk;
            }
        }
        drop(first);
        while let Some(mut window) = ahead.pop_front() {
            ahead.extend(fetch());
            let done = (&mut window.0).await;
            let mut data = done.map_err(|_| Error::network(RANGE))??;
            while data.has_remaining() {
                yield data.split_to(SLICE.min(data.len()));
            }
        }
    }
}

/// ends with the call, also when more is already here
fn guarded(op: &'static str, mut body: ByteStream, call: CallOptions) -> ByteStream {
    Box::pin(async_stream::try_stream! {
        while let Some(chunk) = call.guard(op, async { Ok(body.next().await) }).await? {
            yield chunk?;
        }
    })
}

/// A body as blocking reads, for an extractor on a blocking thread. A read error holds the
/// [`Error`] that ended the body.
pub struct Reader {
    body: ByteStream,
    chunk: Bytes,
    runtime: Handle,
}

impl Reader {
    /// Call it where the runtime is and read from it on a blocking thread. Something must keep a
    /// current-thread runtime going meanwhile, such as a `block_on` that waits for the reading.
    pub fn new(body: ByteStream) -> Self {
        Self {
            body,
            chunk: Bytes::new(),
            runtime: Handle::current(),
        }
    }
}

impl io::Read for Reader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.chunk.is_empty() && !out.is_empty() {
            match self.runtime.block_on(self.body.next()) {
                Some(chunk) => self.chunk = chunk.map_err(io::Error::other)?,
                None => return Ok(0),
            }
        }
        let taken = out.len().min(self.chunk.len());
        self.chunk.copy_to_slice(&mut out[..taken]);
        Ok(taken)
    }
}
