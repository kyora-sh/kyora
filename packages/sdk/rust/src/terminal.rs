//! A sandbox's terminals, for the kyora CLI. Behind the `terminal` feature; it may change in any
//! release.

use crate::{
    CallOptions, Client, Error, Input, Result, http::ResponseMode,
    wire::CreateTerminalSessionRequest,
};
use bytes::{BufMut, Bytes, BytesMut};
use futures::{
    FutureExt, SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use reqwest::{Response, StatusCode, Upgraded, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fmt, time::Duration};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        self, Message,
        error::ProtocolError,
        handshake::{client::generate_key, derive_accept_key},
        protocol::{CloseFrame, Role, frame::coding::CloseCode},
    },
};

const OPEN: &str = "openTerminal";
const DATA: u8 = 0;
const CONTROL: u8 = 1;
/// the most terminal bytes one frame carries up
const MAX_DATA: usize = 32 * 1024;
const CLOSE_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug)]
pub struct Terminals<'a>(&'a Client);
impl Client {
    pub fn terminals(&self) -> Terminals<'_> {
        Terminals(self)
    }
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalInfo {
    pub name: String,
    pub windows: u64,
    /// clients attached right now
    pub attached: u64,
    pub created_at: Option<f64>,
    /// when it last printed something, in milliseconds
    pub activity_at: Option<f64>,
    /// something runs in it
    pub busy: bool,
    pub running: Option<Vec<String>>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct TerminalCreated {
    pub name: String,
    pub created: bool,
    pub window: Option<String>,
}

#[derive(Debug, Default)]
pub struct TerminalOptions {
    pub name: String,
    pub cols: u16,
    pub rows: u16,
    /// keys reach the session; false watches it
    pub control: bool,
    pub term: String,
    /// the timeout is for the connection to open, not for what follows
    pub call: CallOptions,
}

impl Terminals<'_> {
    /// `passive` leaves a sleeping sandbox asleep
    pub async fn list(
        &self,
        sandbox: &str,
        passive: bool,
        call: CallOptions,
    ) -> Result<Vec<TerminalInfo>> {
        #[derive(Deserialize)]
        struct List {
            #[serde(default)]
            sessions: Vec<TerminalInfo>,
        }
        let input = Input::id(sandbox).query("passive", passive.then_some("1"));
        let list: List = self.0.json("listTerminalSessions", input, call).await?;
        Ok(list.sessions)
    }

    /// the session, made if it is not there, and with a command a new window in it running that
    pub async fn create(
        &self,
        sandbox: &str,
        request: CreateTerminalSessionRequest,
        call: CallOptions,
    ) -> Result<TerminalCreated> {
        let input = Input::id(sandbox).json(request)?;
        self.0.json("createTerminalSession", input, call).await
    }

    /// ends the session and everything running in it
    pub async fn kill(&self, sandbox: &str, name: &str, call: CallOptions) -> Result<()> {
        let input = Input::id(sandbox).path("name", name);
        self.0.void("deleteTerminalSession", input, call).await
    }

    /// Attaches to the session. A server that refuses says why in the error, as for any call.
    pub async fn open(&self, sandbox: &str, options: TerminalOptions) -> Result<Terminal> {
        let key = generate_key();
        let mut input = Input::id(sandbox)
            .query("name", options.name)
            .query("cols", options.cols)
            .query("rows", options.rows)
            .query("control", if options.control { "1" } else { "0" })
            .query("term", options.term);
        for (name, value) in [
            ("connection", "Upgrade"),
            ("upgrade", "websocket"),
            ("sec-websocket-version", "13"),
            ("sec-websocket-key", &key),
        ] {
            input.headers.insert(name.into(), value.into());
        }
        let accept = derive_accept_key(key.as_bytes());
        let call = options.call.bounded(Some(self.0.config.timeout));
        let accept = accept.as_str();
        let upgraded = self
            .0
            .request(OPEN, input, &call, ResponseMode::Upgrade, |response, _| {
                upgrade(response, accept)
            })
            .await?;
        let socket = WebSocketStream::from_raw_socket(upgraded, Role::Client, None).await;
        let (sink, stream) = socket.split();
        Ok(Terminal {
            sender: TerminalSender(sink),
            receiver: TerminalReceiver(Some(stream)),
        })
    }
}

async fn upgrade(response: Response, accept: &str) -> Result<Upgraded> {
    let status = response.status();
    let accepted = response
        .headers()
        .get(header::SEC_WEBSOCKET_ACCEPT)
        .is_some_and(|value| value == accept);
    if status != StatusCode::SWITCHING_PROTOCOLS || !accepted {
        return Err(Error::bad(OPEN, status.as_u16()));
    }
    let upgraded = response.upgrade().await;
    upgraded.map_err(|error| Error::interrupted(OPEN, &error, true))
}

fn broken(error: tungstenite::Error) -> Error {
    Error {
        message: format!("{OPEN}: {error}"),
        ..Error::network(OPEN)
    }
}

/// An open terminal. Dropping both halves cuts the connection; the session keeps running.
#[derive(Debug)]
#[non_exhaustive]
pub struct Terminal {
    pub sender: TerminalSender,
    pub receiver: TerminalReceiver,
}

pub struct TerminalSender(SplitSink<WebSocketStream<Upgraded>, Message>);
/// empty once the server has closed the terminal
pub struct TerminalReceiver(Option<SplitStream<WebSocketStream<Upgraded>>>);
redacted_debug!(TerminalSender, TerminalReceiver);

impl TerminalSender {
    async fn frame(&mut self, kind: u8, payload: &[u8]) -> Result<()> {
        let mut frame = BytesMut::with_capacity(payload.len() + 1);
        frame.put_u8(kind);
        frame.extend_from_slice(payload);
        let message = Message::Binary(frame.freeze());
        self.0.send(message).await.map_err(broken)
    }
    async fn control(&mut self, event: Value) -> Result<()> {
        self.frame(CONTROL, event.to_string().as_bytes()).await
    }

    /// Keys, or whatever else goes to the session. Await it to its end: dropped, it may have sent
    /// only the start.
    pub async fn data(&mut self, data: &[u8]) -> Result<()> {
        for chunk in data.chunks(MAX_DATA) {
            self.frame(DATA, chunk).await?;
        }
        Ok(())
    }
    /// The first message of an attach: the session's output starts after it.
    pub async fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        self.control(json!({"type": "resize", "cols": cols, "rows": rows}))
            .await
    }
    /// how many bytes of output were taken in since the attach; the server stops ahead of them
    pub async fn ack(&mut self, bytes: u64) -> Result<()> {
        self.control(json!({"type": "ack", "bytes": bytes})).await
    }
    pub async fn ping(&mut self) -> Result<()> {
        self.control(json!({"type": "ping"})).await
    }
    /// Lets go of the session, which keeps running. A connection too full to take that is as good
    /// as closed: dropping it cuts it. The protocol has room for 123 bytes of `reason`.
    pub async fn close(&mut self, reason: &str) -> Result<()> {
        let frame = CloseFrame {
            code: CloseCode::Normal,
            reason: reason.into(),
        };
        let send = self.0.send(Message::Close(Some(frame)));
        match tokio::time::timeout(CLOSE_GRACE, send).await {
            Ok(Err(tungstenite::Error::Protocol(ProtocolError::SendAfterClosing))) => Ok(()),
            Ok(Err(error)) if !ended(&error) => Err(broken(error)),
            _ => Ok(()),
        }
    }
}

fn ended(error: &tungstenite::Error) -> bool {
    matches!(
        error,
        tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed
    )
}

#[derive(Clone, PartialEq)]
#[non_exhaustive]
pub enum TerminalEvent {
    Data(Bytes),
    Control(TerminalControl),
    /// the last event
    Closed {
        code: Option<u16>,
        reason: String,
    },
}

/// A line of the terminal's control channel. Only the sandbox's machine marks its own, so only
/// those say it is there: a relay in between may send pings too.
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct TerminalControl {
    pub kind: TerminalControlKind,
    pub from_machine: bool,
    pub fields: Value,
}

#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub enum TerminalControlKind {
    Opened,
    /// the machine numbers its pings upwards
    Ping {
        seq: Option<u64>,
    },
    Exit {
        reason: Option<String>,
    },
    Other(String),
}

impl fmt::Debug for TerminalEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Data(data) => write!(f, "Data({} bytes)", data.len()),
            Self::Control(control) => control.fmt(f),
            Self::Closed { code, reason } => write!(f, "Closed({code:?}, {reason:?})"),
        }
    }
}

fn control(payload: &[u8]) -> Option<TerminalControl> {
    let fields: Value = serde_json::from_slice(payload).ok()?;
    let kind = match fields["type"].as_str()? {
        "opened" => TerminalControlKind::Opened,
        "ping" => TerminalControlKind::Ping {
            seq: fields["seq"].as_u64(),
        },
        "exit" => TerminalControlKind::Exit {
            reason: fields["reason"].as_str().map(str::to_owned),
        },
        other => TerminalControlKind::Other(other.into()),
    };
    Some(TerminalControl {
        kind,
        from_machine: fields["from"] == "machine",
        fields,
    })
}

impl TerminalReceiver {
    /// The next event, `None` once the connection has ended. An error is a connection that was cut
    /// off. A call that is dropped loses nothing.
    pub async fn next(&mut self) -> Result<Option<TerminalEvent>> {
        while let Some(stream) = &mut self.0
            && let Some(message) = stream.next().await
        {
            let message = match message {
                Ok(message) => message,
                Err(error) if ended(&error) => return Ok(None),
                Err(error) => return Err(broken(error)),
            };
            match message {
                Message::Binary(mut frame) if !frame.is_empty() => {
                    match (frame.split_to(1)[0], frame) {
                        (DATA, data) => return Ok(Some(TerminalEvent::Data(data))),
                        (CONTROL, line) => {
                            if let Some(control) = control(&line) {
                                return Ok(Some(TerminalEvent::Control(control)));
                            }
                        }
                        _ => {}
                    }
                }
                Message::Text(_) => {
                    return Err(Error {
                        message: format!("{OPEN}: the server sent text on a terminal"),
                        ..Error::bad(OPEN, 101)
                    });
                }
                Message::Close(frame) => {
                    // sends the answer to the close
                    let _ = stream.next().now_or_never();
                    self.0 = None;
                    let (code, reason) = frame.map_or_else(Default::default, |frame| {
                        (Some(frame.code.into()), frame.reason.to_string())
                    });
                    return Ok(Some(TerminalEvent::Closed { code, reason }));
                }
                _ => {}
            }
        }
        Ok(None)
    }
}
