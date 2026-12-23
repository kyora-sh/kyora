use crate::{
    CallOptions, Client, Detached, Error, Input, Result, RetryOptions,
    http::{Cleanup, ResponseMode, fresh_key},
    wire::{ExecCancelResponse, ExecRequest},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::{Bytes, BytesMut};
use futures::{Stream, StreamExt};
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
}

#[non_exhaustive]
pub enum ExecEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
    Finished(ExecResult),
}

pub type ExecStream = Pin<Box<dyn Stream<Item = Result<ExecEvent>> + Send>>;

redacted_debug!(ExecEvent, ExecResult);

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
        self.drive(sandbox, Some(request), None, options)
    }
    pub fn attach_stream(&self, sandbox: &str, id: &str, options: ExecOptions) -> ExecStream {
        self.drive(sandbox, None, Some(id.into()), options)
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

    fn drive(
        &self,
        sandbox: &str,
        request: Option<ExecRequest>,
        exec_id: Option<String>,
        mut options: ExecOptions,
    ) -> ExecStream {
        let client = self.0.clone();
        let sandbox = sandbox.to_owned();
        options.call = options.call.bounded(crate::STREAM_TIMEOUT);
        let mut state = Command {
            result: ExecResult {
                exec_id,
                key: request.as_ref().and_then(|r| r.key.clone()),
                ..Default::default()
            },
            offsets: options.from.unwrap_or_default(),
            client,
            sandbox,
            request,
            options,
            started: false,
            episode: None,
        };
        Box::pin(async_stream::try_stream! {
            let mut first = true;
            let mut asked = None;
            loop {
                let response = match state.open(first, asked.take()).await {
                    Ok(response) => response,
                    Err(error) if state.recoverable(first, &error) => {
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
                        Ok(Some(v)) => v,
                        Ok(None) => break,
                        Err(err) => {
                            Err(state.failure(err).await)?
                        }
                    };
                    if frame["type"] == "detached" {
                        break;
                    }
                    match state.handle(frame) {
                        Err(e) if e.code == "bad_response" => break,
                        Err(e) => Err(state.failure(e).await)?,
                        Ok(None) => continue,
                        Ok(Some(ExecEvent::Finished(result))) => {
                            yield ExecEvent::Finished(result);
                            return;
                        }
                        Ok(Some(event)) => yield event,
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
    request: Option<ExecRequest>,
    options: ExecOptions,
    result: ExecResult,
    offsets: Offsets,
    started: bool,
    episode: Option<Episode>,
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
                retry: Some(RetryOptions::DISABLED),
                ..CallOptions::cleanup()
            };
            let client = self.client.clone();
            let sandbox = self.sandbox.clone();
            let id = id.clone();
            Cleanup::new(
                async move { client.exec().cancel(&sandbox, &id, cleanup).await.map(drop) },
            )
            .finish(true, self.options.call.deadline)
            .await;
        }
        match err.code.as_str() {
            "timeout" if err.status == 0 => self.detached(Error::timeout(EXEC)),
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
            crate::EXEC_ATTACH_TIMEOUT
        } else {
            crate::EXEC_START_TIMEOUT
        };
        if !first {
            if self.result.exec_id.is_none() && self.started {
                return Err(lost());
            }
            let window = self
                .options
                .reattach_window
                .unwrap_or(crate::REATTACH_WINDOW);
            let episode = self.episode.get_or_insert_with(|| Episode {
                start: Instant::now(),
                delay: Duration::from_millis(250),
            });
            let left = window.saturating_sub(episode.start.elapsed());
            let mut delay = episode.delay;
            if let Some(err) = asked {
                let ms = err.retry_after_ms.unwrap_or_default();
                delay = Duration::from_millis(ms);
                if delay >= left.min(call.remaining()) || delay > self.client.retry_after_cap(&call)
                {
                    return Err(self.detached(err));
                }
            }
            if left.is_zero() {
                return Err(lost());
            }
            call.pause(EXEC, delay.min(left)).await?;
            episode.delay = (episode.delay * 2).min(Duration::from_secs(10));
            limit = limit.min(window.saturating_sub(episode.start.elapsed()));
            if limit.is_zero() {
                return Err(lost());
            }
            call.retry = Some(RetryOptions::DISABLED);
        } else if let Some(stdin) = self.request.as_ref().and_then(|r| r.stdin.as_ref()) {
            limit += Duration::from_millis(stdin.len().div_ceil(16) as u64);
        }
        let input = Input::id(&self.sandbox);
        let (op, input) = if let Some(id) = &self.result.exec_id {
            let from = format!("{},{}", self.offsets.stdout, self.offsets.stderr);
            (
                "attachExec",
                input.path("execId", id.as_str()).query("from", from),
            )
        } else {
            (EXEC, input.json(self.request.as_ref().ok_or_else(lost)?)?)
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
                result.duration_ms = v["durationMs"]
                    .as_f64()
                    .ok_or_else(|| Error::bad(EXEC, 200))?;
                result.timed_out = v["timedOut"] == true;
                result.truncated.stdout |= v["bytes"]["stdout"]
                    .as_u64()
                    .is_some_and(|n| n > self.offsets.stdout);
                result.truncated.stderr |= v["bytes"]["stderr"]
                    .as_u64()
                    .is_some_and(|n| n > self.offsets.stderr);
                return Ok(Some(ExecEvent::Finished(std::mem::take(result))));
            }
            "error" => {
                return Err(Error::new(
                    EXEC,
                    "exec_error",
                    0,
                    &self
                        .client
                        .redact(v["message"].as_str().unwrap_or("command failed")),
                ));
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
            armed,
            machine: Instant::now(),
            cloud: false,
            eof: false,
        }
    }
    async fn next(&mut self, idle: Duration) -> Result<Option<Value>> {
        loop {
            let Ok(line) = self.lines.next() else {
                return Ok(None);
            };
            if let Some(line) = line {
                let Some(v) = frame(&line) else {
                    continue;
                };
                let kind = v["type"].as_str().unwrap_or_default();
                self.armed |= matches!(kind, "started" | "attached" | "ping");
                if kind == "ping" && v["from"] == "cloud" {
                    self.cloud = true
                } else {
                    self.machine = Instant::now()
                }
                return Ok(Some(v));
            }
            if self.eof {
                return Ok(None);
            }
            let chunk = if self.armed {
                let left = if self.cloud {
                    idle.saturating_sub(self.machine.elapsed())
                } else {
                    idle
                };
                if left.is_zero() {
                    return Ok(None);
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
                _ => return Ok(None),
            }
        }
    }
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
