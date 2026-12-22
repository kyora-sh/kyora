use std::collections::VecDeque;
use std::io::Write;
use std::time::{Duration, Instant};

use base64::Engine;
use reqwest::Response;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::claude::cut;
use super::link::stream::{self, Command, Offsets};
use crate::core::client::{Api, pause};
use crate::core::output::{Error, Result, note, print};
use crate::core::units::fixed;

/// a response's events, one JSON object a line
struct Events {
    response: Response,
    buffer: Vec<u8>,
    ready: VecDeque<Value>,
}

impl Events {
    fn new(response: Response) -> Self {
        Self {
            response,
            buffer: Vec::new(),
            ready: VecDeque::new(),
        }
    }

    /// None at the end of the stream; what is no JSON is skipped
    async fn next(&mut self) -> Result<Option<Value>> {
        loop {
            if let Some(event) = self.ready.pop_front() {
                return Ok(Some(event));
            }
            let chunk = self.response.chunk().await;
            let Some(chunk) = chunk.map_err(|error| Error::failed(error.to_string()))? else {
                return Ok(None);
            };
            self.buffer.extend_from_slice(&chunk);
            for line in lines(&mut self.buffer) {
                self.ready.extend(serde_json::from_slice(&line).ok());
            }
        }
    }
}

/// the whole lines of a buffer, taken out of it
fn lines(buffer: &mut Vec<u8>) -> Vec<Vec<u8>> {
    let Some(end) = buffer.iter().rposition(|byte| *byte == b'\n') else {
        return Vec::new();
    };
    let rest = buffer.split_off(end + 1);
    let whole = std::mem::replace(buffer, rest);
    whole[..end]
        .split(|byte| *byte == b'\n')
        .map(<[u8]>::to_vec)
        .collect()
}

/// Starts a resumable command and lets go of it once the machine named it: it runs on with nobody
/// attached. A server or image that can't keep a command is refused, since letting go would end it.
pub async fn start_detached(api: &Api, id: &str, command: &mut Command) -> Result<String> {
    const LIMIT: Duration = Duration::from_secs(120);
    let started = async {
        let mut events = Events::new(stream::start(api, id, command, None).await?);
        let mut stderr = String::new();
        while let Some(event) = events.next().await? {
            match event["type"].as_str() {
                Some("started") => {
                    return event["id"]
                        .as_str()
                        .filter(|exec| event["resumable"] == true && is_exec_id(exec))
                        .map(str::to_owned)
                        .ok_or_else(|| {
                            Error::failed(format!(
                                "{id} does not support detached commands, which sessions require"
                            ))
                        });
                }
                Some("stderr") => stderr.push_str(event["data"].as_str().unwrap_or_default()),
                Some("exit" | "error") => {
                    let said = event["message"]
                        .as_str()
                        .map_or_else(|| last_lines(&stderr), str::to_owned);
                    let said = if said.is_empty() {
                        said
                    } else {
                        format!(": {said}")
                    };
                    return Err(Error::failed(format!(
                        "the session's supervisor ended at once{said}"
                    )));
                }
                _ => {}
            }
        }
        Err(Error::failed(
            "the exec stream ended before the machine named the command",
        ))
    };
    tokio::time::timeout(LIMIT, started)
        .await
        .unwrap_or_else(|_| Err(Error::failed("no answer")))
}

fn is_exec_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// the last three lines a command said, on one
pub fn last_lines(text: &str) -> String {
    let lines: Vec<&str> = text.trim().split('\n').collect();
    lines[lines.len().saturating_sub(3)..].join(" / ")
}

fn first_line(text: &str, max: usize) -> String {
    let line = text.trim().split('\n').next().unwrap_or_default();
    if line.encode_utf16().count() > max {
        format!("{}…", cut(line, max - 1))
    } else {
        line.to_owned()
    }
}

/// what a tool call was about, in a few words
fn tool_summary(block: &Value) -> String {
    let name = block["name"].as_str();
    let about = [
        "command",
        "file_path",
        "path",
        "pattern",
        "url",
        "description",
        "prompt",
    ]
    .iter()
    .map(|field| &block["input"][field])
    .find(|value| !value.is_null())
    .and_then(Value::as_str);
    match about {
        Some(about) => format!(
            "{}: {}",
            name.unwrap_or("undefined"),
            first_line(about, 120)
        ),
        None => name.unwrap_or("tool").to_owned(),
    }
}

fn joined(lines: Vec<String>) -> Option<String> {
    (!lines.is_empty()).then(|| lines.join("\n"))
}

/// One line of Claude Code's stream-json as text for a person, or None for one with nothing to
/// show. What it doesn't know (another agent's text) comes out as it is.
fn render(line: &str) -> Option<String> {
    let event: Value = serde_json::from_str(line).unwrap_or_default();
    let Some(kind) = event["type"].as_str() else {
        return Some(line.to_owned());
    };
    let blocks = || {
        let blocks = event["message"]["content"].as_array();
        blocks.into_iter().flatten()
    };
    match kind {
        "system" if event["subtype"] == "init" => {
            let session = event["session_id"].as_str().unwrap_or("session");
            let model = event["model"].as_str().unwrap_or_default();
            Some(format!("── {session} · {model}").trim_end().to_owned())
        }
        "assistant" => joined(
            blocks()
                .filter_map(|block| match block["type"].as_str()? {
                    "text" => Some(block["text"].as_str()?.trim().to_owned())
                        .filter(|text| !text.is_empty()),
                    "tool_use" => Some(format!("▸ {}", tool_summary(block))),
                    _ => None,
                })
                .collect(),
        ),
        "user" => joined(
            blocks()
                .filter(|block| block["type"] == "tool_result" && block["is_error"] == true)
                .map(|block| {
                    let content = &block["content"];
                    let text = match content.as_array() {
                        Some(parts) => parts
                            .iter()
                            .map(|part| part["text"].as_str().unwrap_or_default())
                            .collect::<Vec<_>>()
                            .join(" "),
                        None => content.as_str().unwrap_or_default().to_owned(),
                    };
                    format!("  ✗ {}", first_line(&text, 160))
                })
                .collect(),
        ),
        "result" => {
            let how = match event["subtype"].as_str() {
                Some("success") => "done",
                how => how.unwrap_or("ended"),
            };
            let turns = match &event["num_turns"] {
                Value::Number(turns) => format!(" · {turns} turns"),
                _ => String::new(),
            };
            let cost = event["total_cost_usd"]
                .as_f64()
                .map(|cost| format!(" · ${}", fixed(cost, 2)))
                .unwrap_or_default();
            let result = event["result"].as_str().unwrap_or_default().trim();
            let result = if result.is_empty() {
                String::new()
            } else {
                format!("\n{result}")
            };
            Some(format!("── {how}{turns}{cost}{result}"))
        }
        _ => None,
    }
}

pub enum End {
    Exit(Option<i64>),
    /// the user let go
    Detached,
    Lost(String),
}

struct Follower {
    raw: bool,
    offsets: Offsets,
    /// what the agent wrote since its last line break
    partial: Vec<u8>,
}

impl Follower {
    fn emit(&self, line: &[u8]) {
        let line = String::from_utf8_lossy(line);
        let shown = if self.raw {
            Some(line.into_owned())
        } else {
            render(&line)
        };
        if let Some(shown) = shown {
            print(format_args!("{shown}\n"));
        }
    }

    /// the end, when this event is one
    fn take(&mut self, event: &Value) -> Option<End> {
        let stream = event["type"].as_str()?;
        match stream {
            "stdout" | "stderr" => {
                let bytes = match event["b64"].as_str() {
                    Some(text) => base64::engine::general_purpose::STANDARD
                        .decode(text)
                        .unwrap_or_default(),
                    None => event["data"].as_str().unwrap_or_default().into(),
                };
                *self.offset(stream) += bytes.len() as u64;
                if stream == "stderr" {
                    let _ = std::io::stderr().write_all(&bytes);
                    return None;
                }
                self.partial.extend_from_slice(&bytes);
                for line in lines(&mut self.partial) {
                    self.emit(&line);
                }
                None
            }
            "gap" => {
                let to = event["to"].as_u64()?;
                let stream = event["stream"].as_str()?;
                if !matches!(stream, "stdout" | "stderr") {
                    return None;
                }
                let from = self.offset(stream);
                if to > *from {
                    note(format_args!(
                        "(the sandbox kept only the latest 8 MiB; {} earlier bytes of {stream} are not shown)",
                        to - *from
                    ));
                    *from = to;
                }
                if stream == "stdout" {
                    self.partial.clear();
                }
                None
            }
            "exit" => {
                if !self.partial.trim_ascii().is_empty() {
                    self.emit(&self.partial);
                }
                Some(End::Exit(event["code"].as_i64()))
            }
            "error" => {
                let said = event["message"].as_str();
                Some(End::Lost(
                    said.unwrap_or("the session reported an error").to_owned(),
                ))
            }
            _ => None,
        }
    }

    fn offset(&mut self, stream: &str) -> &mut u64 {
        if stream == "stderr" {
            &mut self.offsets.stderr
        } else {
            &mut self.offsets.stdout
        }
    }
}

/// follows the supervisor's output until it ends, the user lets go, or reattaching stops working
pub async fn follow(api: &Api, id: &str, exec: &str, raw: bool, token: &CancellationToken) -> End {
    const WINDOW: Duration = Duration::from_secs(120);
    const FIRST_DELAY: Duration = Duration::from_millis(500);
    let mut follower = Follower {
        raw,
        offsets: Offsets::default(),
        partial: Vec::new(),
    };
    let mut failing_since: Option<Instant> = None;
    let mut delay = FIRST_DELAY;
    let is_final = |error: &Error| error.api().is_some_and(|error| error.is_final());
    loop {
        let attached = tokio::select! {
            () = token.cancelled() => return End::Detached,
            attached = stream::attach(api, id, exec, follower.offsets) => attached,
        };
        match attached {
            Ok(response) => {
                failing_since = None;
                delay = FIRST_DELAY;
                let mut events = Events::new(response);
                loop {
                    let event = tokio::select! {
                        () = token.cancelled() => return End::Detached,
                        event = events.next() => event,
                    };
                    match event {
                        Ok(Some(event)) => {
                            if let Some(end) = follower.take(&event) {
                                return end;
                            }
                        }
                        Err(error) if is_final(&error) => return End::Lost(error.to_string()),
                        // the stream broke or the server let go of it: reattach from what we have
                        Ok(None) | Err(_) => break,
                    }
                }
            }
            Err(error) => {
                if error.status() == Some(404) {
                    return End::Lost("the sandbox no longer has the session's command (it ended over 10 minutes ago, or the sandbox is gone)".into());
                }
                let since = *failing_since.get_or_insert_with(Instant::now);
                if is_final(&error) || since.elapsed() > WINDOW {
                    return End::Lost(error.to_string());
                }
                let _ = pause(delay, Some(token)).await;
                delay = (delay * 2).min(Duration::from_secs(10));
                continue;
            }
        }
        let _ = pause(delay, Some(token)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_read_like_a_conversation() {
        let shown = |line: &str| render(line).unwrap_or_else(|| "(nothing)".into());
        assert_eq!(shown("plain"), "plain");
        assert_eq!(shown(r#"{"no":"type"}"#), r#"{"no":"type"}"#);
        assert_eq!(shown(r#"{"type":"other"}"#), "(nothing)");
        assert_eq!(
            shown(r#"{"type":"system","subtype":"init","session_id":"s"}"#),
            "── s ·"
        );
        let long = format!(
            r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","name":"Bash","input":{{"command":"{}\nx"}}}}]}}}}"#,
            "é".repeat(130)
        );
        assert_eq!(shown(&long), "(nothing)", "a raw line break is no JSON");
        assert_eq!(
            shown(&long.replace('\n', "\\n")),
            format!("▸ Bash: {}…", "é".repeat(119))
        );
        assert_eq!(
            shown(
                r#"{"type":"result","subtype":"success","num_turns":3,"total_cost_usd":0.415,"result":" ok "}"#
            ),
            "── done · 3 turns · $0.41\nok"
        );
    }

    #[test]
    fn lines_split_across_events_stay_whole() {
        let mut buffer = b"a\n\xc3".to_vec();
        assert_eq!(lines(&mut buffer), [b"a".to_vec()]);
        buffer.extend_from_slice(b"\xa9\n\nb");
        assert_eq!(lines(&mut buffer), ["é".as_bytes().to_vec(), Vec::new()]);
        assert_eq!(buffer, b"b");
    }
}
