use crate::{
    ByteStream, CallOptions, Client, Error, Input, Result, STREAM_TIMEOUT, TRANSFER_TIMEOUT,
    error::Reason,
    http::{Cleanup, byte_stream},
    storage::object,
    wire::CreateUploadRequest,
};
use bytes::{Bytes, BytesMut};
use futures::{Stream, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

const BINARY: &str = "application/octet-stream";

#[derive(Debug, Default)]
pub struct UploadOptions {
    pub dest: Option<String>,
    pub content_type: Option<String>,
    pub call: CallOptions,
}
#[non_exhaustive]
pub enum Upload {
    Bytes(Bytes),
    Stream(ByteStream),
}
redacted_debug!(Upload);

impl Upload {
    pub fn stream<E>(source: impl Stream<Item = Result<Bytes, E>> + Send + 'static) -> Self {
        Self::Stream(byte_stream(source))
    }
}
impl From<Bytes> for Upload {
    fn from(data: Bytes) -> Self {
        Self::Bytes(data)
    }
}
impl From<Vec<u8>> for Upload {
    fn from(data: Vec<u8>) -> Self {
        Self::Bytes(data.into())
    }
}
impl From<String> for Upload {
    fn from(data: String) -> Self {
        Self::Bytes(data.into())
    }
}
impl From<&str> for Upload {
    fn from(data: &str) -> Self {
        Self::Bytes(Bytes::copy_from_slice(data.as_bytes()))
    }
}

struct Source {
    held: Bytes,
    stream: Option<ByteStream>,
}
impl Source {
    fn new(data: Upload) -> Self {
        match data {
            Upload::Bytes(held) => Self { held, stream: None },
            Upload::Stream(stream) => Self {
                held: Bytes::new(),
                stream: Some(stream),
            },
        }
    }
    async fn part(&mut self, limit: usize) -> Result<Bytes> {
        if self.held.len() >= limit || self.stream.is_none() {
            return Ok(self.held.split_to(limit.min(self.held.len())));
        }
        let mut bytes = BytesMut::new();
        while bytes.len() < limit {
            let take = (limit - bytes.len()).min(self.held.len());
            bytes.extend_from_slice(&self.held.split_to(take));
            if bytes.len() == limit {
                break;
            }
            let Some(stream) = &mut self.stream else {
                break;
            };
            match stream.next().await {
                Some(chunk) => {
                    self.held = chunk?;
                    tokio::task::consume_budget().await;
                }
                None => {
                    self.stream = None;
                    break;
                }
            }
        }
        Ok(bytes.freeze())
    }
    fn prepend(&mut self, bytes: Bytes) {
        let held = std::mem::replace(&mut self.held, bytes);
        if !held.is_empty() {
            let tail = futures::stream::once(async move { Ok(held) });
            self.stream = Some(match self.stream.take() {
                Some(s) => Box::pin(tail.chain(s)),
                None => Box::pin(tail),
            });
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Destination<'a> {
    /// a sandbox, by its id
    Files(&'a str),
    /// a bucket and a key in it
    Object(&'a str, &'a str),
}

/// what a cancel does while a failed upload waits for the abort of its parts
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum AfterCancel {
    Wait,
    /// the call ends, and the abort goes on without it
    #[cfg(feature = "bindings")]
    Leave,
}

struct Multipart {
    id: String,
    size: i64,
    max: i64,
    status: u16,
}

impl Destination<'_> {
    fn input(self) -> Input {
        match self {
            Self::Files(id) => Input::id(id),
            Self::Object(name, key) => object(name, key),
        }
    }
    fn session(self, id: &str) -> Input {
        match self {
            Self::Files(_) => self.input().path("upload", id),
            Self::Object(..) => self.input().query("uploadId", id),
        }
    }

    pub(crate) async fn upload<T: DeserializeOwned>(
        self,
        client: &Client,
        data: Upload,
        options: UploadOptions,
        after_cancel: AfterCancel,
    ) -> Result<T> {
        let mut source = Source::new(data);
        let mut call = options.call.bounded(STREAM_TIMEOUT);
        let (put, start, default_type) = match self {
            Self::Files(_) => ("pushFiles", "createUpload", "application/x-tar"),
            Self::Object(..) => ("putObject", "multipartObject", BINARY),
        };
        let content_type = options.content_type.as_deref().unwrap_or(default_type);
        let single = client.limits.single_upload;
        let first = call.guard(put, source.part(single.saturating_add(1))).await;
        let first = first.map_err(|e| e.because(Reason::Source))?;
        call.timeout = Some(TRANSFER_TIMEOUT);
        if first.len() <= single {
            let mut input = self.input().bytes(first, content_type);
            if matches!(self, Self::Files(_)) {
                input = input.query("dest", options.dest);
            }
            return client.json(put, input, call).await;
        }
        source.prepend(first);
        let mut input = self.input();
        match self {
            Self::Files(_) => {
                input = input.json(CreateUploadRequest {
                    dest: options.dest,
                    content_type: Some(content_type.into()),
                })?
            }
            Self::Object(..) => {
                input = input.query("uploads", "");
                if let Some(content_type) = options.content_type {
                    input.headers.insert("content-type".into(), content_type);
                }
            }
        }
        let (status, answer) = client.json_status(start, input, call.clone()).await?;
        let id = answer["uploadId"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| Error::bad(start, status).because(Reason::NoUploadId))?;
        let part_size = answer["maxPartBytes"].as_i64().unwrap_or_default();
        let (size, max) = match self {
            Self::Files(_) => (
                answer["partSize"]
                    .as_i64()
                    .unwrap_or_default()
                    .min(part_size),
                i64::MAX,
            ),
            Self::Object(..) => (
                part_size.min(single as i64),
                answer["maxParts"].as_i64().unwrap_or_default(),
            ),
        };
        let session = Multipart {
            id: id.into(),
            size,
            max,
            status,
        };
        let mut cleanup = CallOptions {
            timeout: Some(client.limits.cleanup),
            retry: Some(crate::RetryOptions::DISABLED),
            ..Default::default()
        };
        let abort = match self {
            Self::Files(_) => "abortUpload",
            Self::Object(..) => {
                cleanup.headers = call.headers.clone();
                "deleteObject"
            }
        };
        let input = self.session(id);
        let owner = client.clone();
        let guard = Cleanup::new(async move { owner.void(abort, input, cleanup).await });
        let guard = guard.counted(client);
        let result = self.send_parts(client, &mut source, &session, &call).await;
        let undone = guard.finish(result.is_err(), call.deadline);
        if after_cancel == AfterCancel::Wait {
            undone.await;
        } else {
            tokio::select! {
                biased;
                _ = undone => {}
                () = call.cancel.cancelled() => {}
            }
        }
        result
    }

    async fn send_parts<T: DeserializeOwned>(
        self,
        client: &Client,
        source: &mut Source,
        session: &Multipart,
        call: &CallOptions,
    ) -> Result<T> {
        let (open, put, number, complete) = match self {
            Self::Files(_) => ("createUpload", "uploadPart", "n", "completeUpload"),
            Self::Object(..) => (
                "multipartObject",
                "putObject",
                "partNumber",
                "multipartObject",
            ),
        };
        let refuse = |reason| Err(Error::bad(open, session.status).because(reason));
        if session.max < 1 {
            return refuse(Reason::PartCount);
        }
        if !(65536..=268435456).contains(&session.size) {
            return refuse(Reason::PartSize(session.size));
        }
        let mut parts: Vec<Value> = Vec::new();
        for n in 1_i64.. {
            let part = call.guard(put, source.part(session.size as usize)).await;
            let part = part.map_err(|e| e.because(Reason::Source))?;
            if part.is_empty() {
                break;
            }
            if n > session.max {
                return Err(
                    Error::invalid(put, "too many parts").because(Reason::TooManyParts {
                        max: session.max,
                        size: session.size,
                    }),
                );
            }
            let input = self.session(&session.id).bytes(part, BINARY);
            let input = match self {
                Self::Files(_) => input.path(number, n),
                Self::Object(..) => input.query(number, n),
            };
            let (status, receipt) = client.json_status(put, input, call.clone()).await?;
            let invalid = || Error::bad(put, status).because(Reason::Receipt);
            let etag = receipt["etag"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(invalid)?;
            if receipt[number] != n {
                return Err(invalid());
            }
            parts.push(json!({(number):n,"etag":etag}));
        }
        let input = self.session(&session.id).json(json!({"parts":parts}))?;
        client.json(complete, input, call.clone()).await
    }
}
