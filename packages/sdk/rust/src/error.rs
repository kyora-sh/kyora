use crate::{Client, Offsets, wire::ERROR_CODES};
use serde::Serialize;
use serde_json::Value;
use std::{fmt, time::SystemTime};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum Class {
    Transient,
    Limit,
    Conflict,
    NotFound,
    Auth,
    Invalid,
    Unavailable,
}

#[non_exhaustive]
pub(crate) enum Retryable {
    Always(bool),
    Statuses(&'static [u16]),
}

pub(crate) struct ErrorCode {
    pub code: &'static str,
    #[allow(dead_code)]
    pub statuses: &'static [u16],
    pub class: Class,
    pub retryable: Retryable,
}

fn classify(code: &str, status: u16) -> (Class, bool) {
    use Class::*;
    if let Some(entry) = ERROR_CODES.iter().find(|e| e.code == code) {
        return (
            entry.class,
            match entry.retryable {
                Retryable::Always(flag) => flag,
                Retryable::Statuses(statuses) => statuses.contains(&status),
            },
        );
    }
    match status {
        0 if code == "exec_error" => (Unavailable, false),
        0 if code == "caller_error" => (Invalid, false),
        401 | 403 => (Auth, false),
        402 | 413 => (Limit, false),
        404 | 410 => (NotFound, false),
        409 => (Conflict, false),
        0 | 429 | 502..=504 => (Transient, true),
        500..=599 => (Unavailable, false),
        _ => (Invalid, false),
    }
}

/// why the stream of a command broke
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(not(feature = "bindings"), allow(dead_code))]
pub enum Break {
    /// nothing came for this long
    Silent(std::time::Duration),
    /// it ended without an exit
    Ended,
    /// the server let go of it, and maybe said why
    LetGo(Option<String>),
    /// a line that cannot be read
    Garbled,
    /// the connection was lost
    Lost(String),
    /// it was not opened at all: that error's operation, message and reason
    Refused(Option<&'static str>, String, Option<Box<Reason>>),
}

/// what a message is made of
#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(not(feature = "bindings"), allow(dead_code))]
pub enum Reason {
    /// the caller's own code failed
    Failed,
    /// the caller's input stream failed
    Input,
    /// the body the server refused with: as it came, unless it shows the token
    Refused(bytes::Bytes),
    /// no answer came
    Unreachable(String),
    /// there is no TLS with the server, so nothing was sent
    #[cfg(feature = "bindings")]
    Fallback(String),
    /// the answer broke off
    BrokeOff(String),
    /// the same through a fault of the server, "encoding" or "protocol"
    #[cfg(feature = "bindings")]
    Garbled(String, &'static str),
    /// the body of a refusal took too long
    RefusalTimeout,
    Redirect,
    /// a path parameter that is missing or empty
    Missing(String),
    /// a path parameter with a "." or ".." segment
    Dots(String),
    /// an answer that is not JSON, or not what was asked for
    Unreadable,
    /// an answer whose encoding is none that is decoded here, by the name the server gives it, for a
    /// caller with a fallback, and how many requests the call had made by then
    Encoded(String, u32),
    /// JSON, but no sandbox, snapshot or ticket: what came
    Unexpected(bytes::Bytes),
    /// a sandbox or snapshot that ended while a call waited for it, as it was last seen
    #[cfg(feature = "bindings")]
    Ended(crate::bindings::Seen),
    /// an archive that cannot be read, `UnexpectedEof` when its end is missing
    Archive(std::io::ErrorKind),
    /// the call ended between two polls of its ticket
    InLine,
    /// the command's own error, in the server's words
    Exec(Option<String>),
    /// a stream that broke before the server named its command, which cannot be attached to
    NeverNamed(Break),
    /// a stream that was not attached again within this window
    NotAttached(Break, std::time::Duration),
    /// a refusal whose wait is longer than the call may take, with its own reason
    TooLong(Option<Box<Reason>>),
    /// the call ended while an upload waited for its source
    Source,
    NoUploadId,
    PartCount,
    PartSize(i64),
    TooManyParts {
        max: i64,
        size: i64,
    },
    /// a part's receipt has no etag, or names another part
    Receipt,
}

/// what an error keeps for one feature only, boxed so that every error stays small
#[cfg(any(feature = "bindings", feature = "cli"))]
#[derive(Debug, Default)]
pub(crate) struct Notes {
    #[cfg(feature = "bindings")]
    pub(crate) reason: Option<Reason>,
    /// the call has cancelled its command
    #[cfg(feature = "bindings")]
    pub(crate) stopped: bool,
    #[cfg(feature = "cli")]
    pub(crate) cause: Option<crate::cause::Cause>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Detached {
    pub exec_id: Option<String>,
    pub key: Option<String>,
    pub offsets: Offsets,
}

#[derive(Debug, Serialize)]
#[non_exhaustive]
#[serde(rename_all = "camelCase")]
pub struct Error {
    pub code: String,
    pub class: Class,
    pub status: u16,
    pub retryable: bool,
    pub retry_after_ms: Option<u64>,
    pub operation: Option<&'static str>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox_id: Option<String>,
    #[serde(flatten)]
    pub detached: Option<Box<Detached>>,
    #[serde(skip)]
    pub(crate) refused: bool,
    #[serde(skip)]
    pub(crate) incomplete_body: bool,
    #[cfg(any(feature = "bindings", feature = "cli"))]
    #[serde(skip)]
    pub(crate) notes: Option<Box<Notes>>,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl Error {
    pub(crate) fn new(op: &'static str, code: &str, status: u16, detail: &str) -> Self {
        let (class, retryable) = classify(code, status);
        Self {
            code: code.into(),
            status,
            class,
            retryable,
            message: if op.is_empty() {
                detail.into()
            } else {
                format!("{op}: {detail}")
            },
            operation: (!op.is_empty()).then_some(op),
            sandbox_id: None,
            detached: None,
            retry_after_ms: None,
            refused: false,
            incomplete_body: false,
            #[cfg(any(feature = "bindings", feature = "cli"))]
            notes: None,
        }
    }

    #[cfg(any(feature = "bindings", feature = "cli"))]
    pub(crate) fn notes(&mut self) -> &mut Notes {
        self.notes.get_or_insert_default()
    }

    /// what a lost stream says about this error
    pub(crate) fn refused_stream(&self) -> Break {
        #[cfg(feature = "bindings")]
        let reason = self.reason().cloned().map(Box::new);
        #[cfg(not(feature = "bindings"))]
        let reason = None;
        Break::Refused(self.operation, self.message.clone(), reason)
    }

    /// keeps its reason inside of the new one
    #[cfg_attr(not(feature = "bindings"), allow(unused_mut))]
    pub(crate) fn too_long(mut self) -> Self {
        #[cfg(feature = "bindings")]
        {
            let reason = self.notes().reason.take().map(Box::new);
            self.notes().reason = Some(Reason::TooLong(reason));
        }
        self
    }

    /// keeps the first reason
    #[cfg_attr(not(feature = "bindings"), allow(unused_mut, unused_variables))]
    pub(crate) fn because(mut self, reason: Reason) -> Self {
        #[cfg(feature = "bindings")]
        self.notes().reason.get_or_insert(reason);
        self
    }

    /// a refusal whose words nobody has decoded
    #[cfg(feature = "bindings")]
    pub(crate) fn unread(mut self, encoding: String, attempt: u32) -> Self {
        self.notes().reason = Some(Reason::Encoded(encoding, attempt));
        self
    }

    /// of a call that has cancelled its command
    #[cfg_attr(not(feature = "bindings"), allow(unused_mut))]
    pub(crate) fn stopping(mut self) -> Self {
        #[cfg(feature = "bindings")]
        {
            self.notes().stopped = true;
        }
        self
    }

    /// the message without the operation in front of it
    #[cfg(any(feature = "cli", feature = "transfer"))]
    pub fn detail(&self) -> &str {
        self.operation
            .and_then(|op| self.message.strip_prefix(op)?.strip_prefix(": "))
            .unwrap_or(&self.message)
    }

    /// a failure on this side, which no retry goes on after
    #[cfg(any(feature = "cli", feature = "transfer"))]
    pub fn other(message: impl Into<String>) -> Self {
        Self::caller(&message.into())
    }
    /// cut off on the way or by a gateway, not refused: sending it all again may work
    #[cfg(feature = "transfer")]
    pub(crate) fn cut_off(&self) -> bool {
        !self.refused && (self.unanswered() || matches!(self.status, 502..=504))
    }
    #[cfg(feature = "transfer")]
    pub(crate) fn unanswered(&self) -> bool {
        self.status == 0
            && !self.incomplete_body
            && matches!(self.code.as_str(), "network_error" | "timeout")
    }

    pub(crate) fn caller(message: &str) -> Self {
        Self::new("", "caller_error", 0, message)
    }
    pub(crate) fn invalid(op: &'static str, detail: &str) -> Self {
        Self {
            class: Class::Invalid,
            retryable: false,
            ..Self::new(op, "invalid_request", 0, detail)
        }
    }
    pub(crate) fn bad(op: &'static str, status: u16) -> Self {
        Self {
            class: Class::Unavailable,
            retryable: false,
            ..Self::new(op, "bad_response", status, "invalid response")
        }
    }
    pub(crate) fn timeout(op: &'static str) -> Self {
        Self::new(op, "timeout", 0, "the deadline passed")
    }
    pub(crate) fn cancelled() -> Self {
        Self {
            class: Class::Invalid,
            ..Self::new("", "cancelled", 0, "call cancelled")
        }
    }
    #[cfg(feature = "bindings")]
    pub(crate) fn failed() -> Self {
        Self {
            class: Class::Invalid,
            retryable: false,
            ..Self::new("", "callback_failed", 0, "a callback failed")
        }
        .because(Reason::Failed)
    }
    #[cfg(feature = "bindings")]
    pub(crate) fn broken(op: &'static str, what: crate::bindings::Broken, answered: bool) -> Self {
        use crate::bindings::Broken;
        match what {
            Broken::Failed(_) => Self::failed(),
            Broken::Lost(detail) if answered => Self::network(op).because(Reason::BrokeOff(detail)),
            Broken::Lost(detail) => Self::network(op).because(Reason::Unreachable(detail)),
        }
    }
    #[cfg(feature = "bindings")]
    pub(crate) fn fallback(op: &'static str, detail: String) -> Self {
        Self {
            retryable: false,
            refused: true,
            ..Self::network(op)
        }
        .because(Reason::Fallback(detail))
    }
    pub(crate) fn network(op: &'static str) -> Self {
        Self::new(op, "network_error", 0, "request or response interrupted")
    }
    /// a `network_error` that keeps what broke, when that is asked for
    pub(crate) fn interrupted(op: &'static str, error: &reqwest::Error, answered: bool) -> Self {
        #[cfg(feature = "bindings")]
        let err = match (
            crate::bindings::broken(error),
            crate::bindings::fault(error),
        ) {
            (crate::bindings::Broken::Lost(detail), Some(fault)) if answered => {
                Self::network(op).because(Reason::Garbled(detail, fault))
            }
            (broken, _) => Self::broken(op, broken, answered),
        };
        #[cfg(not(feature = "bindings"))]
        let err = Self::network(op);
        #[cfg(feature = "cli")]
        let err = err.caused(crate::cause::Cause::transport(error, answered));
        let _ = (error, answered);
        err
    }

    pub(crate) fn response(
        client: &Client,
        op: &'static str,
        status: u16,
        header: Option<&str>,
        bytes: &[u8],
    ) -> Self {
        let fields = serde_json::from_slice::<Value>(bytes).unwrap_or_default();
        let fallback = format!("http_{status}");
        let code = fields["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(&fallback);
        let text = String::from_utf8_lossy(bytes);
        let text = text.trim();
        let detail = fields["message"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| client.redact(s))
            .unwrap_or_else(|| {
                if text.is_empty() || text.starts_with('<') {
                    format!("HTTP {status}")
                } else {
                    client.redact(text).chars().take(200).collect()
                }
            });
        let mut err = Self::new(op, code, status, &detail);
        err.code = client.redact(code);
        if let Some(flag) = fields["retryable"].as_bool() {
            err.retryable = flag;
            err.refused = !flag;
            if !flag && err.class == Class::Transient {
                err.class = Class::Limit;
            }
        }
        err.retry_after_ms = fields["retryAfterMs"]
            .as_f64()
            .filter(|n| *n >= 0.0)
            .map(|ms| ms.round() as u64)
            .or_else(|| retry_after(header?.trim()));
        #[cfg(feature = "bindings")]
        {
            err = err.because(Reason::Refused(client.redacted_body(bytes)));
        }
        #[cfg(feature = "cli")]
        if !fields.is_null() {
            err = err.caused(crate::cause::Cause::body(client, fields));
        }
        err
    }
}

fn retry_after(value: &str) -> Option<u64> {
    if let Ok(seconds) = value.parse::<f64>() {
        return (seconds.is_finite() && seconds >= 0.0).then(|| (seconds * 1000.0).round() as u64);
    }
    let time = httpdate::parse_http_date(value).ok()?;
    Some(
        time.duration_since(SystemTime::now())
            .unwrap_or_default()
            .as_millis() as u64,
    )
}
