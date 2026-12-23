use crate::{
    CallOptions, Client, Detached, Error, Input, Result, RetryOptions,
    error::{Break, Reason},
    http::{Cleanup, ResponseMode, fresh_key},
    wire::{ExecCancelResponse, ExecRequest},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::{Bytes, BytesMut};
use futures::{Stream, StreamExt, TryStreamExt, stream::BoxStream};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{pin::Pin, time::Duration};
use tokio::time::{Instant, timeout};

const EXEC: &str = "execCommand";

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct Offsets {
    pub stdout: u64,
    pub stderr: u64,
}

#[non_exhaustive]
#[derive(Debug, Default, Serialize)]
pub struct Truncated {
    pub stdout: bool,
    pub stderr: bool,
}

#[derive(Debug, Default)]
pub struct ExecOptions {
    pub call: CallOptions,
    pub max_output_bytes: Option<usize>,
    pub reattach_window: Option<Duration>,
    pub idle: Option<Duration>,
    pub cancel_on_abort: Option<bool>,
    pub from: Option<Offsets>,
}

#[derive(Default)]
#[non_exhaustive]
pub struct ExecResult {
    pub exit_code: Option<i64>,
    pub signal: Option<Value>,
    pub timed_out: bool,
    pub duration_ms: f64,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: Truncated,
    pub exec_id: Option<String>,
    pub key: Option<String>,
    #[cfg(feature = "bindings")]
    pub(crate) exit: Value,
}

#[non_exhaustive]
pub enum ExecEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Finished(ExecResult),
}

pub type ExecStream = Pin<Box<dyn Stream<Item = Result<ExecEvent>> + Send>>;

redacted_debug!(ExecEvent, ExecResult);

/// what starts a command, always under a key
pub(crate) enum Start {
    Typed(ExecRequest),
    #[cfg(feature = "bindings")]
    Raw {
        body: Bytes,
        key: String,
        stdin: usize,
    },
}

impl Start {
    fn key(&self) -> Option<&str> {
        match self {
            Self::Typed(request) => request.key.as_deref(),
            #[cfg(feature = "bindings")]
            Self::Raw { key, .. } => Some(key),
        }
    }
    fn stdin(&self) -> usize {
        match self {
            Self::Typed(request) => request.stdin.as_ref().map_or(0, String::len),
            #[cfg(feature = "bindings")]
            Self::Raw { stdin, .. } => *stdin,
        }
    }
    fn input(&self, input: Input) -> Result<Input> {
        match self {
            Self::Typed(request) => input.json(request),
            #[cfg(feature = "bindings")]
            Self::Raw { body, .. } => Ok(input.bytes(body.clone(), "application/json")),
        }
    }
}

#[derive(Debug)]
pub struct Exec<'a>(&'a Client);
impl Client {
    pub fn exec(&self) -> Exec<'_> {
        Exec(self)
    }
}

impl Exec<'_> {
    pub fn run_stream(
        &self,
        sandbox: &str,
        mut request: ExecRequest,
        options: ExecOptions,
    ) -> ExecStream {
        if request.resumable.is_some() || options.from.is_some() {
            return Box::pin(futures::stream::once(async {
                Err(Error::caller(
                    "run manages resumability and starts at offset zero",
                ))
            }));
        }
        if request.key.as_deref() == Some("") {
            return Box::pin(futures::stream::once(async {
                Err(Error::caller("exec key cannot be empty"))
            }));
        }
        request.key.get_or_insert_with(fresh_key);
        request.resumable = Some(true);
        let events = self.drive(sandbox, Some(Start::Typed(request)), None, options, false);
        Box::pin(events.map_ok(|(event, _)| event))
    }
    pub fn attach_stream(&self, sandbox: &str, id: &str, options: ExecOptions) -> ExecStream {
        let events = self.drive(sandbox, None, Some(id.into()), options, false);
        Box::pin(events.map_ok(|(event, _)| event))
    }
    pub async fn run(
        &self,
        sandbox: &str,
        request: ExecRequest,
        options: ExecOptions,
    ) -> Result<ExecResult> {
        collect(self.run_stream(sandbox, request, options)).await
    }
    pub async fn attach(
        &self,
        sandbox: &str,
        id: &str,
        options: ExecOptions,
    ) -> Result<ExecResult> {
        collect(self.attach_stream(sandbox, id, options)).await
    }
    pub async fn cancel(
        &self,
        sandbox: &str,
        id: &str,
        options: CallOptions,
    ) -> Result<ExecCancelResponse> {
        self.0
            .json("cancelExec", Input::id(sandbox).path("execId", id), options)
            .await
    }

    /// With each event goes whether the next one is output that is there already: then nothing is waited
    /// for, and only a cancel or the deadline comes before it. `untimed` takes an exit that does not say
    /// how long the command ran.
    pub(crate) fn drive(
        &self,
        sandbox: &str,
        request: Option<Start>,
        exec_id: Option<String>,
        mut options: ExecOptions,
        untimed: bool,
    ) -> BoxStream<'static, Result<(ExecEvent, bool)>> {
        let client = self.0.clone();
        let sandbox = sandbox.to_owned();
        options.call = options.call.bounded(crate::STREAM_TIMEOUT);
        let mut state = Command {
            result: ExecResult {
                exec_id,
                key: request.as_ref().and_then(Start::key).map(str::to_owned),
                ..Default::default()
            },
            offsets: options.from.unwrap_or_default(),
            client,
            sandbox,
            request,
            options,
            untimed,
            started: false,
            episode: None,
            last: Break::Ended,
        };
        Box::pin(async_stream::try_stream! {
            let mut first = true;
            let mut asked = None;
            loop {
                let response = match state.open(first, asked.take()).await {
                    Ok(response) => response,
                    Err(error) if state.recoverable(first, &error) => {
                        state.last = error.refused_stream();
                        if error.retry_after_ms.is_some() {
                            asked = Some(error);
                        }
                        first = false;
                        continue;
                    }
                    Err(error) => Err(state.failure(error).await)?,
                };
                first = false;
                let mut frames = Frames::new(response, state.result.exec_id.is_some());
                let idle = state.options.idle.unwrap_or(crate::EXEC_IDLE);
                // the first line names the command: one that is there is read even after a cancel
                let mut unnamed = state.result.exec_id.is_none();
                loop {
                    let next = frames.next(idle);
                    let read = if std::mem::take(&mut unnamed) {
                        state.options.call.race(EXEC, next).await
                    } else {
                        state.options.call.guard(EXEC, next).await
                    };
                    let frame = match read {
                        Ok(Ok(v)) => v,
                        Ok(Err(broke)) => {
                            state.last = broke;
                            break;
                        }
                        Err(err) => {
                            Err(state.failure(err).await)?
                        }
                    };
                    if frame["type"] == "detached" {
                        let reason = frame["reason"].as_str();
                        state.last = Break::LetGo(reason.map(|s| state.client.redact(s)));
                        break;
                    }
                    match state.handle(frame) {
                        Err(e) if e.code == "bad_response" => {
                            state.last = Break::Garbled;
                            break;
                        }
                        Err(e) => Err(state.failure(e).await)?,
                        Ok(None) => continue,
                        Ok(Some(ExecEvent::Finished(result))) => {
                            yield (ExecEvent::Finished(result), false);
                            return;
                        }
                        Ok(Some(event)) => {
                            let more = cfg!(feature = "bindings") && frames.more();
                            yield (event, more);
                        }
                    }
                }
            }
        })
    }
}

async fn collect(mut events: ExecStream) -> Result<ExecResult> {
    while let Some(event) = events.next().await {
        if let ExecEvent::Finished(result) = event? {
            return Ok(result);
        }
    }
    Err(Error::bad(EXEC, 0))
}

struct Episode {
    start: Instant,
    delay: Duration,
}
struct Command {
    client: Client,
    sandbox: String,
    request: Option<Start>,
    options: ExecOptions,
    untimed: bool,
    result: ExecResult,
    offsets: Offsets,
    started: bool,
    episode: Option<Episode>,
    last: Break,
}

impl Command {
    fn recoverable(&self, first: bool, e: &Error) -> bool {
        if e.refused || e.detached.is_some() {
            return false;
        }
        if !first && e.incomplete_body {
            return !self.options.call.remaining().is_zero()
                && !self.options.call.cancel.is_cancelled();
        }
        if e.status == 0 && matches!(e.code.as_str(), "cancelled" | "stream_lost" | "timeout") {
            return false;
        }
        let ambiguous = self.request.is_some()
            && !self.started
            && (matches!(e.status, 500 | 502 | 504)
                || (e.status == 0 && e.code == "network_error")
                || e.code == "do_reset");
        ambiguous || (!first && (e.retryable || e.code == "exec_key_unknown"))
    }

    fn detached(&self, mut e: Error) -> Error {
        e.detached = Some(Box::new(Detached {
            exec_id: self
                .result
                .exec_id
                .as_deref()
                .map(|s| self.client.redact(s)),
            key: self.result.key.as_deref().map(|s| self.client.redact(s)),
            offsets: self.offsets,
        }));
        e
    }
    /// a cancelled call stops its command, whatever error came with the cancel
    async fn failure(&self, err: Error) -> Error {
        if self.options.call.cancel.is_cancelled()
            && self.options.cancel_on_abort != Some(false)
            && let Some(id) = &self.result.exec_id
        {
            let cleanup = CallOptions {
                timeout: Some(self.client.limits.cleanup),
                retry: Some(RetryOptions::DISABLED),
                ..Default::default()
            };
            let client = self.client.clone();
            let sandbox = self.sandbox.clone();
            let id = id.clone();
            Cleanup::new(
                async move { client.exec().cancel(&sandbox, &id, cleanup).await.map(drop) },
            )
            .counted(&self.client)
            .finish(true, self.options.call.deadline)
            .await;
        }
        match err.code.as_str() {
            "timeout" if err.status == 0 => {
                let ended = Error::timeout(EXEC);
                #[cfg(feature = "bindings")]
                let ended = match err.reason() {
                    Some(reason) => ended.because(reason.clone()),
                    None => ended,
                };
                self.detached(ended)
            }
            "invalid_request" if err.status == 0 && !self.started => err,
            _ if err.detached.is_some() => err,
            _ if self.started
                || self.result.exec_id.is_some()
                || (err.status == 0 && err.code == "stream_lost") =>
            {
                self.detached(err)
            }
            _ => err,
        }
    }

    async fn open(&mut self, first: bool, asked: Option<Error>) -> Result<reqwest::Response> {
        let mut call = self.options.call.clone();
        let lost = || Error::new(EXEC, "stream_lost", 0, "cannot reattach the command");
        let mut limit = if self.result.exec_id.is_some() {
            self.client.limits.exec_attach
        } else {
            self.client.limits.exec_start
        };
        if !first {
            if self.result.exec_id.is_none() && self.started {
                return Err(lost().because(Reason::NeverNamed(self.last.clone())));
            }
            let window = self
                .options
                .reattach_window
                .unwrap_or(crate::REATTACH_WINDOW);
            let late = |last: &Break| lost().because(Reason::NotAttached(last.clone(), window));
            let episode = self.episode.get_or_insert_with(|| Episode {
                start: Instant::now(),
                delay: self.client.limits.exec_delay,
            });
            let left = window.saturating_sub(episode.start.elapsed());
            let mut delay = episode.delay;
            if let Some(err) = asked {
                let ms = err.retry_after_ms.unwrap_or_default();
                delay = Duration::from_millis(ms);
                if delay >= left.min(call.remaining()) || delay > self.client.retry_after_cap(&call)
                {
                    return Err(self.detached(err.too_long()));
                }
            }
            if left.is_zero() {
                return Err(late(&self.last));
            }
            call.pause(EXEC, delay.min(left)).await?;
            episode.delay = (episode.delay * 2).min(Duration::from_secs(10));
            limit = limit.min(window.saturating_sub(episode.start.elapsed()));
            if limit.is_zero() {
                return Err(late(&self.last));
            }
            call.retry = Some(RetryOptions::DISABLED);
        } else if let Some(request) = &self.request {
            limit += Duration::from_millis(request.stdin().div_ceil(16) as u64);
        }
        let input = Input::id(&self.sandbox);
        let (op, input) = if let Some(id) = &self.result.exec_id {
            let from = format!("{},{}", self.offsets.stdout, self.offsets.stderr);
            (
                "attachExec",
                input.path("execId", id.as_str()).query("from", from),
            )
        } else {
            (EXEC, self.request.as_ref().ok_or_else(lost)?.input(input)?)
        };
        let mode = ResponseMode::Exec {
            until: Instant::now() + limit,
            recover: !first || op == EXEC,
        };
        self.client
            .request(op, input, &call, mode, |r, _| async move { Ok(r) })
            .await
    }

    fn handle(&mut self, v: Value) -> Result<Option<ExecEvent>> {
        let kind = v["type"].as_str().unwrap_or_default();
        let result = &mut self.result;
        match kind {
            "started" | "attached" => {
                self.started = true;
                if (kind == "attached" || v["resumable"] == true)
                    && let Some(id) = v["id"].as_str().filter(|s| !s.is_empty())
                {
                    result.exec_id = Some(id.into());
                }
                if let Some(key) = v["key"].as_str() {
                    result.key = Some(key.into());
                }
            }
            "stdout" | "stderr" => {
                self.started = true;
                let data = match v["b64"].as_str() {
                    Some(s) => STANDARD.decode(s).map_err(|_| Error::bad(EXEC, 200))?,
                    None => v["data"].as_str().unwrap_or_default().as_bytes().to_vec(),
                };
                if !data.is_empty() {
                    self.episode = None;
                }
                let (offset, captured, truncated) = if kind == "stdout" {
                    (
                        &mut self.offsets.stdout,
                        &mut result.stdout,
                        &mut result.truncated.stdout,
                    )
                } else {
                    (
                        &mut self.offsets.stderr,
                        &mut result.stderr,
                        &mut result.truncated.stderr,
                    )
                };
                *offset = offset.saturating_add(data.len() as u64);
                let room = self
                    .options
                    .max_output_bytes
                    .unwrap_or(16 * 1024 * 1024)
                    .saturating_sub(captured.len());
                *truncated |= data.len() > room;
                captured.extend_from_slice(&data[..room.min(data.len())]);
                return Ok(Some(if kind == "stdout" {
                    ExecEvent::Stdout(data)
                } else {
                    ExecEvent::Stderr(data)
                }));
            }
            "gap" => {
                let to = v["to"].as_u64().unwrap_or_default();
                self.started = true;
                self.episode = None;
                match v["stream"].as_str() {
                    Some("stdout") if to > self.offsets.stdout => {
                        self.offsets.stdout = to;
                        result.truncated.stdout = true;
                    }
                    Some("stderr") if to > self.offsets.stderr => {
                        self.offsets.stderr = to;
                        result.truncated.stderr = true;
                    }
                    _ => {}
                }
            }
            "ping" if v["from"] != "cloud" && result.exec_id.is_some() => self.episode = None,
            "exit" => {
                result.exit_code = v["code"].as_i64();
                result.signal = v.get("signal").filter(|s| !s.is_null()).cloned();
                result.duration_ms = match v["durationMs"].as_f64() {
                    Some(duration) => duration,
                    None if self.untimed => 0.0,
                    None => return Err(Error::bad(EXEC, 200)),
                };
                result.timed_out = v["timedOut"] == true;
                result.truncated.stdout |= v["bytes"]["stdout"]
                    .as_u64()
                    .is_some_and(|n| n > self.offsets.stdout);
                result.truncated.stderr |= v["bytes"]["stderr"]
                    .as_u64()
                    .is_some_and(|n| n > self.offsets.stderr);
                #[cfg(feature = "bindings")]
                {
                    result.exit = v;
                }
                return Ok(Some(ExecEvent::Finished(std::mem::take(result))));
            }
            "error" => {
                let message = v["message"].as_str().map(|s| self.client.redact(s));
                let shown = message.as_deref().unwrap_or("command failed");
                let error = Error::new(EXEC, "exec_error", 0, shown);
                return Err(error.because(Reason::Exec(message)));
            }
            _ => {}
        }
        Ok(None)
    }
}

const MAX_LINE: usize = 32 * 1024 * 1024;

#[derive(Default)]
struct Lines {
    pending: Bytes,
    partial: BytesMut,
}

impl Lines {
    fn next(&mut self) -> Result<Option<Bytes>> {
        let newline = self.pending.iter().position(|b| *b == b'\n');
        let n = newline.unwrap_or(self.pending.len());
        if n > MAX_LINE - self.partial.len() {
            return Err(Error::bad(EXEC, 200));
        }
        let bytes = self.pending.split_to(n);
        if newline.is_none() {
            self.partial.extend_from_slice(&bytes);
            return Ok(None);
        }
        let _ = self.pending.split_to(1);
        if self.partial.is_empty() {
            return Ok(Some(bytes));
        }
        self.partial.extend_from_slice(&bytes);
        Ok(Some(self.partial.split().freeze()))
    }
}

/// a line that is a JSON object, whatever its texts are made of
fn frame(line: &[u8]) -> Option<Value> {
    let value = serde_json::from_slice(line).or_else(|_| serde_json::from_slice(&repaired(line)));
    value.ok().filter(Value::is_object)
}

/// the same JSON with U+FFFD for bytes that are no UTF-8 and for half a surrogate pair
fn repaired(line: &[u8]) -> Vec<u8> {
    let line = String::from_utf8_lossy(line);
    let line = line.as_bytes();
    let unit = |at: usize| {
        let digits = line.get(at..at + 6)?.strip_prefix(b"\\u")?;
        u16::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
    };
    let (mut whole, mut at) = (Vec::with_capacity(line.len()), 0);
    while at < line.len() {
        let length = match (unit(at), unit(at + 6)) {
            (Some(0xD800..=0xDBFF), Some(0xDC00..=0xDFFF)) => 12,
            (Some(0xD800..=0xDFFF), _) => {
                whole.extend_from_slice(b"\\ufffd");
                at += 6;
                continue;
            }
            // an escaped backslash does not begin another escape
            _ if line[at] == b'\\' => 2,
            _ => 1,
        };
        whole.extend_from_slice(&line[at..line.len().min(at + length)]);
        at += length;
    }
    whole
}

struct Frames {
    response: reqwest::Response,
    lines: Lines,
    ahead: Option<Value>,
    armed: bool,
    machine: Instant,
    cloud: bool,
    eof: bool,
}
impl Frames {
    fn new(response: reqwest::Response, known: bool) -> Self {
        let armed = known || response.headers().contains_key("x-kyora-keepalive-ms");
        Self {
            response,
            lines: Lines::default(),
            ahead: None,
            armed,
            machine: Instant::now(),
            cloud: false,
            eof: false,
        }
    }
    /// the next frame that is there already
    fn here(&mut self) -> Result<Option<Value>> {
        if let Some(frame) = self.ahead.take() {
            return Ok(Some(frame));
        }
        while let Some(line) = self.lines.next()? {
            if let Some(frame) = frame(&line) {
                return Ok(Some(frame));
            }
        }
        Ok(None)
    }

    /// whether the next frame is there already and is sound output
    fn more(&mut self) -> bool {
        self.ahead = self.here().unwrap_or_default();
        self.ahead.as_ref().is_some_and(|frame| {
            let data = frame["b64"].as_str();
            matches!(frame["type"].as_str(), Some("stdout" | "stderr"))
                && data.is_none_or(|data| STANDARD.decode(data).is_ok())
        })
    }

    async fn next(&mut self, idle: Duration) -> Result<Result<Value, Break>> {
        loop {
            let Ok(frame) = self.here() else {
                return Ok(Err(Break::Garbled));
            };
            if let Some(v) = frame {
                let kind = v["type"].as_str().unwrap_or_default();
                self.armed |= matches!(kind, "started" | "attached" | "ping");
                if kind == "ping" && v["from"] == "cloud" {
                    self.cloud = true
                } else {
                    self.machine = Instant::now()
                }
                return Ok(Ok(v));
            }
            if self.eof {
                return Ok(Err(Break::Ended));
            }
            let chunk = if self.armed {
                let left = if self.cloud {
                    idle.saturating_sub(self.machine.elapsed())
                } else {
                    idle
                };
                if left.is_zero() {
                    return Ok(Err(Break::Silent(idle)));
                }
                timeout(left, self.response.chunk()).await.ok()
            } else {
                Some(self.response.chunk().await)
            };
            match chunk {
                Some(Ok(Some(bytes))) => self.lines.pending = bytes,
                Some(Ok(None)) if !self.lines.partial.is_empty() => {
                    self.eof = true;
                    self.lines.pending = Bytes::from_static(b"\n");
                }
                #[cfg(feature = "bindings")]
                Some(Err(error)) if crate::bindings::failed(&error) => return Err(Error::failed()),
                Some(Err(error)) => return Ok(Err(Break::Lost(lost_words(&error)))),
                Some(Ok(None)) => return Ok(Err(Break::Ended)),
                None => return Ok(Err(Break::Silent(idle))),
            }
        }
    }
}

#[cfg_attr(not(feature = "bindings"), allow(unused_variables))]
fn lost_words(error: &reqwest::Error) -> String {
    #[cfg(feature = "bindings")]
    if let crate::bindings::Broken::Lost(words) = crate::bindings::broken(error) {
        return words;
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_keeps_what_its_text_can_show() {
        let data = |line: &[u8]| Some(frame(line)?["data"].as_str()?.to_owned());
        for (text, shown) in [
            (r"a\ud83d\ude00\ud800", "a\u{1f600}\u{fffd}"),
            (r"\ud83d", "\u{fffd}"),
            (r"\ude00b", "\u{fffd}b"),
            (r"\ud83d\ud83d\ude00", "\u{fffd}\u{1f600}"),
            (r"\uD800\u0041\n", "\u{fffd}A\n"),
            (r"\\ud800\ud800", "\\ud800\u{fffd}"),
        ] {
            let line = format!(r#"{{"data":"{text}"}}"#);
            assert_eq!(data(line.as_bytes()).as_deref(), Some(shown), "{text}");
        }
        assert_eq!(data(b"{\"data\":\"a\xff\"}").as_deref(), Some("a\u{fffd}"));
        for line in ["", "null", "[1]", "{", r#"{"data":"\ud8"#, r#"{"data":"\"#] {
            assert!(frame(line.as_bytes()).is_none(), "{line}");
        }
    }

    #[test]
    fn bounded_lines_split_chunks_and_reject_overflow() {
        let mut lines = Lines::default();
        for _ in 0..1024 {
            lines.pending = Bytes::from_static(b"ab");
            assert!(lines.next().unwrap().is_none());
        }
        lines.pending = Bytes::from_static(b"c\nd\n");
        assert_eq!(
            lines.next().unwrap().unwrap(),
            format!("{}c", "ab".repeat(1024))
        );
        assert_eq!(lines.next().unwrap().unwrap(), "d");
        lines.partial.resize(MAX_LINE, b'x');
        lines.pending = Bytes::from_static(b"y");
        assert_eq!(lines.next().unwrap_err().code, "bad_response");
        assert_eq!(lines.partial.len(), MAX_LINE);
    }
}
