//! What the Python and Node packages call beyond the published API. Behind the `bindings` feature;
//! it may change in any release.

pub use crate::{error::Reason, http::Limits};

use crate::{
    CallOptions, Client, ClientOptions, Error, Input, Result, STREAM_TIMEOUT,
    http::{BodyKind, ResponseMode, operation, read},
};
use bytes::Bytes;
use futures::{
    StreamExt, TryStreamExt,
    future::BoxFuture,
    stream::{self, BoxStream},
};
use reqwest::{StatusCode, header::HeaderMap};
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

redacted_debug!(Fetched, Setup, Reply);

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
}

impl Error {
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
