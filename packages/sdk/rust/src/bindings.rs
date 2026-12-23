//! What the Python and Node packages call beyond the published API. Behind the `bindings` feature;
//! it may change in any release.

pub use crate::{error::Reason, http::Limits};

use crate::{
    CallOptions, Client, ClientOptions, Error, ExecEvent, ExecOptions, Input, Result,
    STREAM_TIMEOUT, Truncated,
    exec::Start,
    http::{BodyKind, ResponseMode, operation, read},
};
use bytes::Bytes;
use futures::{StreamExt, TryStreamExt, future::BoxFuture, stream::BoxStream};
use reqwest::{StatusCode, header::HeaderMap};
use serde_json::Value;
use std::{error::Error as _, fmt, sync::Arc};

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

/// an answer of the caller's own HTTP client
pub struct Fetched {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: BoxStream<'static, Result<Bytes, Broken>>,
}

/// sends one request: retries, deadlines and redirects are not its concern
pub type Fetch =
    Arc<dyn Fn(reqwest::Request) -> BoxFuture<'static, Result<Fetched, Broken>> + Send + Sync>;

#[derive(Default)]
pub struct Setup {
    /// proxies and certificates
    pub http: reqwest::ClientBuilder,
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

/// Gets each chunk of output. Nothing more is read before it is done; one that is dropped was
/// cancelled or is past the deadline.
pub type Write<'a> =
    Box<dyn FnMut(Stdio, Vec<u8>) -> BoxFuture<'static, Result<(), Failed>> + Send + 'a>;

pub struct Output<'a> {
    pub write: Write<'a>,
    /// an error's offsets leave out the chunk that `write` was not done with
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

redacted_debug!(Fetched, Setup, Reply, Command, Output<'_>, Exited);

#[derive(Clone, Copy, Debug)]
pub struct Bindings<'a>(&'a Client);

impl Client {
    pub fn with_setup(config: ClientOptions, setup: Setup) -> Result<Self> {
        let mut client = Self::build(config, setup.http)?;
        client.fetch = setup.fetch;
        client.limits = setup.limits;
        Ok(client)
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
            .request(op.id, input, &call, mode, |response, _| async move {
                Ok(Reply {
                    status: response.status().as_u16(),
                    headers: response.headers().clone(),
                    body: read(op.id, response).await?,
                })
            })
            .await
    }
    /// a delete, false when nothing was there
    pub async fn deleted(self, id: &str, input: Input, options: CallOptions) -> Result<bool> {
        self.0.deleted(id, input, options).await
    }
    /// waits for the cleanups that ended calls left behind, each up to its own limit
    pub async fn settled(self) {
        self.0.running.none().await;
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
        let mut untaken = None;
        while let Some(event) = events.next().await {
            let (stdio, data) = match event {
                Ok(ExecEvent::Stdout(data)) => (Stdio::Stdout, data),
                Ok(ExecEvent::Stderr(data)) => (Stdio::Stderr, data),
                Ok(ExecEvent::Finished(result)) => {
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
                    if let (Some((stdio, size)), Some(detached)) = (untaken, &mut error.detached) {
                        match stdio {
                            Stdio::Stdout => detached.offsets.stdout -= size,
                            Stdio::Stderr => detached.offsets.stderr -= size,
                        }
                    }
                    return Err(error);
                }
            };
            let Some(output) = &mut output else { continue };
            let size = data.len() as u64;
            let write = (output.write)(stdio, data);
            let write = async { write.await.map_err(|Failed| Error::failed()) };
            match call.race("execCommand", write).await {
                Ok(()) => {}
                Err(error) if error.reason() == Some(&Reason::Failed) => return Err(error),
                // the next event is the same cancel or deadline, with its cleanup and the offsets
                Err(_) => untaken = output.queued.then_some((stdio, size)),
            }
        }
        Err(Error::bad("execCommand", 0))
    }
}

impl Error {
    /// what the message is made of, for callers that word it themselves
    pub fn reason(&self) -> Option<&Reason> {
        self.notes.as_ref()?.reason.as_ref()
    }
}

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
    // a body that is always ready must not keep the call from its deadline and its cancel
    let body = answer.body.map_err(redacted).and_then(|chunk| async move {
        tokio::task::consume_budget().await;
        Ok(chunk)
    });
    let body = reqwest::Body::wrap_stream(body);
    let mut response = http::Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = answer.headers;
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

pub(crate) fn failed(error: &reqwest::Error) -> bool {
    matches!(broken(error), Broken::Failed(_))
}
