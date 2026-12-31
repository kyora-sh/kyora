use bytes::Bytes;
use kyora::{
    Error,
    bindings::{Break, Reason, Seen},
};
use serde_json::{Value, json};
use std::{io::ErrorKind, time::Duration};

/// An error as plain data. `data` has `code`, `class`, `status`, `retryable`, `retryAfterMs`,
/// `operation` and `message`, `sandboxId` for a sandbox that may still run, `execId`, `key` and
/// `offsets` for a command, `stopped` when the call has cancelled it, and `reason`: its `kind` and what
/// else the message is made of.
#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub data: Value,
    /// what the server answered: a refusal, or an answer the reason calls wrong
    pub body: Option<Bytes>,
}

impl Problem {
    /// A fault of this crate or of its host. Only the reason tells: a server has this code as well.
    pub(crate) fn internal(message: &str) -> Self {
        Self {
            data: json!({
                "code": "internal", "class": "invalid", "status": 0, "retryable": false,
                "retryAfterMs": null, "operation": null, "message": message,
                "reason": {"kind": "internal"},
            }),
            body: None,
        }
    }
    pub(crate) fn elsewhere() -> Self {
        Self::internal("this belongs to the process that was forked")
    }
    /// `kind` is what ended it, apart from a cancel of the caller: "released" or "closed"
    pub(crate) fn cancelled(kind: &str) -> Self {
        Self {
            data: json!({
                "code": "cancelled", "class": "invalid", "status": 0, "retryable": false,
                "retryAfterMs": null, "operation": null, "message": "call cancelled",
                "reason": {"kind": kind},
            }),
            body: None,
        }
    }
    /// the reason's name, empty without one
    pub fn kind(&self) -> &str {
        self.data["reason"]["kind"].as_str().unwrap_or_default()
    }
}

impl From<Error> for Problem {
    fn from(error: Error) -> Self {
        let mut body = None;
        let reason = error.reason().map(|reason| describe(reason, &mut body));
        // an error is numbers and strings, which always turn into JSON
        let mut data = serde_json::to_value(&error).unwrap_or_default();
        data["reason"] = reason.unwrap_or_default();
        if error.stopped() {
            data["stopped"] = true.into();
        }
        Self { data, body }
    }
}

fn millis(duration: Duration) -> u64 {
    duration.as_millis().try_into().unwrap_or(u64::MAX)
}

fn describe(reason: &Reason, body: &mut Option<Bytes>) -> Value {
    match reason {
        Reason::Failed => json!({"kind": "failed"}),
        Reason::Input => json!({"kind": "input"}),
        Reason::Refused(answer) => {
            *body = Some(answer.clone());
            json!({"kind": "refused"})
        }
        Reason::Unreachable(detail) => json!({"kind": "unreachable", "detail": detail}),
        Reason::Fallback(detail) => json!({"kind": "fallback", "detail": detail}),
        Reason::BrokeOff(detail) => json!({"kind": "brokeOff", "detail": detail}),
        Reason::Garbled(detail, fault) => {
            json!({"kind": "brokeOff", "detail": detail, "fault": fault})
        }
        Reason::RefusalTimeout => json!({"kind": "refusalTimeout"}),
        Reason::Redirect => json!({"kind": "redirect"}),
        Reason::Missing(name) => json!({"kind": "missing", "name": name}),
        Reason::Dots(name) => json!({"kind": "dots", "name": name}),
        Reason::Unreadable => json!({"kind": "unreadable"}),
        Reason::Encoded(name, attempt) => {
            json!({"kind": "encoded", "name": name, "attempt": attempt})
        }
        Reason::Unexpected(answer) => {
            *body = Some(answer.clone());
            json!({"kind": "unexpected"})
        }
        Reason::Ended(Seen {
            id,
            status,
            body: answer,
        }) => {
            *body = Some(answer.clone());
            json!({"kind": "ended", "id": id, "status": status})
        }
        Reason::Archive(kind) => {
            json!({"kind": "archive", "cut": *kind == ErrorKind::UnexpectedEof})
        }
        Reason::InLine => json!({"kind": "inLine"}),
        Reason::Exec(message) => json!({"kind": "exec", "message": message}),
        Reason::NeverNamed(broke) => json!({"kind": "neverNamed", "break": broken(broke, body)}),
        Reason::NotAttached(broke, window) => json!({
            "kind": "notAttached", "break": broken(broke, body), "windowMs": millis(*window),
        }),
        Reason::TooLong(reason) => {
            let reason = reason.as_deref().map(|reason| describe(reason, body));
            json!({"kind": "tooLong", "reason": reason})
        }
        Reason::Source => json!({"kind": "source"}),
        Reason::NoUploadId => json!({"kind": "noUploadId"}),
        Reason::PartCount => json!({"kind": "partCount"}),
        Reason::PartSize(size) => json!({"kind": "partSize", "size": size}),
        Reason::TooManyParts { max, size } => {
            json!({"kind": "tooManyParts", "max": max, "size": size})
        }
        Reason::Receipt => json!({"kind": "receipt"}),
    }
}

fn broken(broke: &Break, body: &mut Option<Bytes>) -> Value {
    match broke {
        Break::Silent(idle) => json!({"kind": "silent", "idleMs": millis(*idle)}),
        Break::Ended => json!({"kind": "ended"}),
        Break::LetGo(why) => json!({"kind": "letGo", "why": why}),
        Break::Garbled => json!({"kind": "garbled"}),
        Break::Lost(detail) => json!({"kind": "lost", "detail": detail}),
        Break::Refused(operation, message, reason) => json!({
            "kind": "refused", "operation": operation, "message": message,
            "reason": reason.as_deref().map(|reason| describe(reason, body)),
        }),
    }
}
