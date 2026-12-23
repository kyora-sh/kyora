use crate::{Client, Error};
use reqwest::header::{HeaderMap, LOCATION};
use serde_json::Value;
use std::{error::Error as _, io};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub enum TransportKind {
    /// the host name did not resolve, so nothing was sent
    Dns,
    /// no connection was made, so nothing was sent
    Connect,
    /// the request was cut off before an answer came
    Request,
    /// the answer was cut off
    Response,
}

/// what broke, for a `network_error`
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct Transport {
    pub kind: TransportKind,
    pub io: Option<io::ErrorKind>,
    pub os: Option<i32>,
    pub detail: String,
}

#[derive(Debug)]
pub(crate) enum Cause {
    Body(Value),
    Transport(Transport),
    Location(Location),
}

/// may hold a signed url, so only `Error::location` shows it
pub(crate) struct Location(String);
redacted_debug!(Location);

impl Cause {
    pub(crate) fn body(client: &Client, body: Value) -> Self {
        Self::Body(redacted(client, body))
    }

    pub(crate) fn transport(error: &reqwest::Error, answered: bool) -> Self {
        let mut kind = match answered {
            true => TransportKind::Response,
            false if error.is_connect() => TransportKind::Connect,
            false => TransportKind::Request,
        };
        let mut io = None;
        let mut os = None;
        let mut detail = String::new();
        let mut next = error.source();
        while let Some(cause) = next {
            detail = cause.to_string();
            if kind == TransportKind::Connect && detail.starts_with("dns error") {
                kind = TransportKind::Dns;
            }
            if let Some(cause) = cause.downcast_ref::<io::Error>() {
                io = Some(cause.kind());
                os = cause.raw_os_error().or(os);
            }
            next = cause.source();
        }
        Self::Transport(Transport {
            kind,
            io,
            os,
            detail,
        })
    }
}

fn redacted(client: &Client, value: Value) -> Value {
    match value {
        Value::String(text) => client.redact(&text).into(),
        Value::Array(items) => items.into_iter().map(|v| redacted(client, v)).collect(),
        Value::Object(fields) => fields
            .into_iter()
            .map(|(k, v)| (client.redact(&k), redacted(client, v)))
            .collect(),
        other => other,
    }
}

impl Error {
    pub(crate) fn caused(mut self, cause: Cause) -> Self {
        self.notes().cause = Some(cause);
        self
    }
    fn cause(&self) -> Option<&Cause> {
        self.notes.as_ref()?.cause.as_ref()
    }
    /// the JSON the server refused with, credentials redacted
    pub fn body(&self) -> Option<&Value> {
        match self.cause() {
            Some(Cause::Body(body)) => Some(body),
            _ => None,
        }
    }
    /// The server said itself that no retry helps. `retryable` is also false when it said nothing
    /// and the status alone suggests so.
    pub fn is_final(&self) -> bool {
        self.refused
    }
    /// where a redirect pointed; none is followed
    pub fn location(&self) -> Option<&str> {
        match self.cause() {
            Some(Cause::Location(location)) => Some(&location.0),
            _ => None,
        }
    }
    pub(crate) fn redirected(self, client: &Client, headers: &HeaderMap) -> Self {
        match headers.get(LOCATION).and_then(|value| value.to_str().ok()) {
            Some(text) => self.caused(Cause::Location(Location(client.redact(text)))),
            None => self,
        }
    }
    /// what broke when no complete answer came
    pub fn transport(&self) -> Option<&Transport> {
        match self.cause() {
            Some(Cause::Transport(transport)) => Some(transport),
            _ => None,
        }
    }
}
