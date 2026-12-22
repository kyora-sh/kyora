//! JSON-RPC 2.0, one message a line

use super::schema;
use super::tools::{self, Context, Refusal, TOOLS};
use crate::commands::images::js;
use crate::core::output::Error;
use crate::core::redact::redact;
use crate::core::units::plain;
use crate::core::update::VERSION;
use futures::future::{LocalBoxFuture, join_all};
use kyora_switch::json::{compact, parse, pretty};
use serde_json::{Map, Value, json};
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::rc::Rc;
use tokio_util::sync::CancellationToken;

/// the protocol's versions this server speaks; the first is the answer to any other
const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS: &str = include_str!("instructions.txt");

const PARSE_ERROR: i32 = -32700;
const INVALID_REQUEST: i32 = -32600;
const METHOD_NOT_FOUND: i32 = -32601;
const INVALID_PARAMS: i32 = -32602;

/// why a call is cancelled: the client no longer waits for its answer
const CANCELLED: &str = "cancelled by the client";
/// why a call is cancelled: there is no client any more
pub const GONE: &str = "the MCP client went away";

/// an answer to one line, or to one message of it
pub enum Answer<T> {
    Now(Option<T>),
    Later(LocalBoxFuture<'static, Option<T>>),
}

impl<T: 'static> Answer<T> {
    async fn get(self) -> Option<T> {
        match self {
            Self::Now(answer) => answer,
            Self::Later(answer) => answer.await,
        }
    }
}

/// a request's id, as JavaScript tells two of them apart
#[derive(Clone, PartialEq, Eq, Hash)]
enum Id {
    Text(String),
    Number(u64),
}

impl Id {
    fn of(value: Option<&Value>) -> Option<Self> {
        match value? {
            Value::String(text) => Some(Self::Text(text.clone())),
            // adding 0 makes -0 the 0 it equals
            value => Some(Self::Number((value.as_f64()? + 0.0).to_bits())),
        }
    }

    fn is_whole(&self) -> bool {
        match self {
            Self::Text(_) => true,
            Self::Number(bits) => f64::from_bits(*bits).fract() == 0.0,
        }
    }
}

#[derive(Default)]
struct Call {
    cancel: CancellationToken,
    reason: OnceCell<&'static str>,
}

impl Call {
    fn cancel(&self, reason: &'static str) {
        let _ = self.reason.set(reason);
        self.cancel.cancel();
    }
}

type Running = Rc<RefCell<HashMap<Id, Rc<Call>>>>;

#[derive(Default)]
pub struct Server {
    running: Running,
}

fn result(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn refusal(id: &Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": redact(message) } })
}

fn said(id: &Value, text: &str, is_error: bool) -> Value {
    let content = json!([{ "type": "text", "text": redact(text) }]);
    result(id, json!({ "content": content, "isError": is_error }))
}

/// JavaScript's String(value)
fn string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(Value::Array(items)) => {
            let items: Vec<String> = items
                .iter()
                .map(|item| match item {
                    Value::Null => String::new(),
                    item => string(Some(item)),
                })
                .collect();
            items.join(",")
        }
        Some(value) => plain(value),
    }
}

impl Server {
    pub fn cancel_all(&self, reason: &'static str) {
        for call in self.running.borrow().values() {
            call.cancel(reason);
        }
    }

    /// what one line from the client is answered with: a frame, or a batch's frames as one array
    pub fn line(&self, text: &str) -> Answer<String> {
        if js::trim(text).is_empty() {
            return Answer::Now(None);
        }
        let refused = |code, message| Answer::Now(Some(refusal(&Value::Null, code, message)));
        let answer = match parse(text) {
            None => refused(PARSE_ERROR, "not JSON"),
            Some(Value::Array(batch)) if batch.is_empty() => {
                refused(INVALID_REQUEST, "an empty batch")
            }
            Some(Value::Array(batch)) => {
                let answers: Vec<Answer<Value>> =
                    batch.iter().map(|message| self.message(message)).collect();
                Answer::Later(Box::pin(async {
                    let frames = join_all(answers.into_iter().map(Answer::get)).await;
                    let frames: Vec<Value> = frames.into_iter().flatten().collect();
                    (!frames.is_empty()).then(|| frames.into())
                }))
            }
            Some(message) => self.message(&message),
        };
        match answer {
            Answer::Now(frame) => Answer::Now(frame.as_ref().map(compact)),
            Answer::Later(frame) => {
                Answer::Later(Box::pin(async { frame.await.as_ref().map(compact) }))
            }
        }
    }

    fn message(&self, message: &Value) -> Answer<Value> {
        let refused =
            |id: &Value, code, message: &str| Answer::Now(Some(refusal(id, code, message)));
        let none = Map::new();
        let request = match message {
            Value::Object(request) => request,
            Value::Array(_) => &none,
            _ => {
                return refused(&Value::Null, INVALID_REQUEST, "not a JSON-RPC message");
            }
        };
        let key = Id::of(request.get("id"));
        let id = match &key {
            Some(_) => &request["id"],
            None => &Value::Null,
        };
        let Some(method) = request.get("method").and_then(Value::as_str) else {
            // an answer to something this server never asks
            if request.contains_key("result") || request.contains_key("error") {
                return Answer::Now(None);
            }
            return refused(id, INVALID_REQUEST, "no method");
        };
        if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return refused(id, INVALID_REQUEST, "not JSON-RPC 2.0");
        }
        let params = request.get("params").unwrap_or(&Value::Null);
        if !request.contains_key("id") {
            if method == "notifications/cancelled"
                && let Some(key) = Id::of(params.get("requestId"))
                && let Some(call) = self.running.borrow().get(&key)
            {
                call.cancel(CANCELLED);
            }
            return Answer::Now(None);
        }
        let Some(key) = key.filter(Id::is_whole) else {
            let message = "an id must be a string or a whole number";
            return refused(&Value::Null, INVALID_REQUEST, message);
        };
        let answer = match method {
            "initialize" => {
                let asked = params.get("protocolVersion").and_then(Value::as_str);
                let version = asked.filter(|asked| PROTOCOLS.contains(asked));
                json!({
                    "protocolVersion": version.unwrap_or(PROTOCOLS[0]),
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "kyora", "title": "kyora", "version": VERSION },
                    "instructions": INSTRUCTIONS.trim_end(),
                })
            }
            "ping" => json!({}),
            "tools/list" => json!({ "tools": *TOOLS }),
            "tools/call" => return self.call(id, key, params),
            "resources/list" => json!({ "resources": [] }),
            "prompts/list" => json!({ "prompts": [] }),
            _ => return refused(id, METHOD_NOT_FOUND, &format!("no method {method}")),
        };
        Answer::Now(Some(result(id, answer)))
    }

    /// Counts the call as running before it does anything, so that a later message can cancel it and can't take its id.
    fn call(&self, id: &Value, key: Id, params: &Value) -> Answer<Value> {
        let refused = |code, message: &str| Answer::Now(Some(refusal(id, code, message)));
        if self.running.borrow().contains_key(&key) {
            let message = "a tool with that id is still running";
            return refused(INVALID_REQUEST, message);
        }
        let name = params.get("name");
        let Some(tool) = TOOLS.iter().find(|tool| Some(&tool["name"]) == name) else {
            return refused(INVALID_PARAMS, &format!("no tool {}", string(name)));
        };
        let name = tool["name"].as_str().unwrap_or_default();
        let args = params.get("arguments").cloned().unwrap_or(json!({}));
        let args = match (schema::problem(&tool["inputSchema"], &args), args) {
            (None, Value::Object(args)) => args,
            (problem, _) => {
                let problem = problem.unwrap_or_default();
                return refused(INVALID_PARAMS, &format!("{name}: {problem}"));
            }
        };
        let call = Rc::new(Call::default());
        let running = self.running.clone();
        running.borrow_mut().insert(key.clone(), call.clone());
        let id = id.clone();
        Answer::Later(Box::pin(async move {
            let answer = async {
                let context = Context::load(call.cancel.clone())?;
                tools::run(name, &args.into(), &context).await
            };
            let answer = answer.await;
            if let Entry::Occupied(entry) = running.borrow_mut().entry(key) {
                entry.remove();
            }
            let reason = call.reason.get().copied();
            match answer {
                _ if reason == Some(CANCELLED) => None,
                Err(Refusal::Input(problem)) => {
                    let problem = format!("{name}: {problem}");
                    Some(refusal(&id, INVALID_PARAMS, &problem))
                }
                Err(Refusal::Failed(error)) => {
                    let cut_off = reason.filter(|_| matches!(error, Error::Interrupted));
                    let message = cut_off.map_or_else(|| error.to_string(), str::to_owned);
                    Some(said(&id, &message, true))
                }
                Ok(answer) => Some(match (reason, answer) {
                    (Some(reason), _) => said(&id, reason, true),
                    (None, Value::String(text)) => said(&id, &text, false),
                    (None, answer) => said(&id, &pretty(&answer), false),
                }),
            }
        }))
    }
}
