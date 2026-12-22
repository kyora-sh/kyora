use super::cache::File;
use super::{Counts, MAX_RECORD, time, whole, word};
use crate::error::{Error, Result};
use crate::json::{self, Object, Value, text};
use crate::tokens::{codex, count};
use crate::types::ProviderId;
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Take};
use std::path::Path;

/// what a log says about one session it holds: the session that started it, whether it is a subagent, and its working
/// directory
#[derive(Default)]
pub struct Session<'a> {
    pub parent: Option<&'a str>,
    pub subagent: bool,
    pub project: Option<&'a str>,
}

/// one reply's usage. `at` is NaN when its log gives no time; `scope` is what it was billed to within the provider;
/// `every_line`: Claude Code's own stats count this line, whether or not another one states the same reply
#[derive(Clone, Default)]
pub struct Event {
    pub key: String,
    pub at: f64,
    pub counts: Counts,
    pub scope: Option<String>,
    pub every_line: bool,
    pub model: Option<String>,
    pub session: Option<String>,
}

/// one JSON object per line, with at most one record in memory: None for a line that can't be read. A last line without
/// its newline that does not parse is still being written, not damaged
pub struct Rows<'a> {
    path: &'a Path,
    log: Take<BufReader<fs::File>>,
}

/// the rows in the first `end` bytes of a log: one still being appended is read as it stood when its size was taken
pub fn rows(path: &Path, end: u64) -> Result<Rows<'_>> {
    let file = fs::File::open(path).map_err(|error| Error::io(&error, "open", path))?;
    let log = BufReader::with_capacity(1 << 16, file).take(end);
    Ok(Rows { path, log })
}

/// a record as an object; another kind of value holds nothing
fn object(record: &[u8]) -> Option<Object> {
    Some(match json::parse(&String::from_utf8_lossy(record))? {
        Value::Object(object) => object,
        _ => Object::new(),
    })
}

impl Rows<'_> {
    /// the next line that is not empty, None when it is too long, and whether it has its newline
    fn line(&mut self) -> std::io::Result<Option<(Option<Vec<u8>>, bool)>> {
        let mut line = Some(Vec::new());
        let mut empty = true;
        loop {
            let bytes = self.log.fill_buf()?;
            if bytes.is_empty() {
                return Ok((!empty).then_some((line, false)));
            }
            let newline = bytes.iter().position(|byte| *byte == b'\n');
            let part = &bytes[..newline.unwrap_or(bytes.len())];
            empty &= part.is_empty();
            line = line.filter(|line| line.len() + part.len() <= MAX_RECORD as usize);
            if let Some(line) = &mut line {
                line.extend_from_slice(part);
            }
            let read = part.len() + usize::from(newline.is_some());
            self.log.consume(read);
            if newline.is_some() && !empty {
                return Ok(Some((line, true)));
            }
        }
    }
}

impl Iterator for Rows<'_> {
    type Item = Result<Option<Object>>;

    fn next(&mut self) -> Option<Self::Item> {
        match self.line() {
            Err(error) => Some(Err(Error::io(&error, "read", self.path))),
            Ok(None) => None,
            Ok(Some((None, _))) => Some(Ok(None)),
            Ok(Some((Some(line), whole))) => match object(&line) {
                None if !whole => None,
                row => Some(Ok(row)),
            },
        }
    }
}

/// a small file's document, None when it is too large, unreadable or no JSON; a file that is gone is an error
fn document(path: &Path, end: u64) -> Result<Option<Object>> {
    if end > MAX_RECORD {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    match fs::File::open(path).and_then(|file| file.take(end).read_to_end(&mut bytes)) {
        Ok(_) => Ok(object(&bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Err(Error::io(&error, "open", path)),
        Err(_) => Ok(None),
    }
}

fn at<'a>(value: Option<&'a Value>, field: &str) -> Option<&'a Value> {
    value?.get(field)
}

fn named(path: Option<&Path>) -> String {
    let name = path.and_then(Path::file_name).unwrap_or_default();
    name.to_string_lossy().into_owned()
}

fn owned(value: Option<&str>) -> Option<String> {
    value.map(str::to_owned)
}

/// an OpenCode reply on any provider
pub fn opencode(file: &mut File, row: &Object, key: &str, made: Option<&Value>) -> Result<()> {
    let role = row
        .get("role")
        .filter(|role| !role.is_null())
        .or(row.get("type"));
    let model = row.get("model");
    let provider = text(row.get("providerID")).or(text(at(model, "providerID")));
    let usage = row
        .get("tokens")
        .and_then(Value::as_object)
        .filter(|usage| !usage.is_empty());
    let (Some("assistant"), Some(provider), Some(usage)) = (text(role), provider, usage) else {
        return Ok(());
    };
    let session = text(row.get("sessionID"));
    if let Some(session) = session {
        let project = text(at(row.get("path"), "cwd"));
        file.session(
            session,
            &Session {
                project,
                ..Session::default()
            },
        )?;
    }
    let cache = usage.get("cache");
    let mut counts = Counts::of(
        usage.get("input"),
        usage.get("output"),
        at(cache, "read"),
        at(cache, "write"),
    );
    counts.output += count(usage.get("reasoning"));
    let id = row.get("id").filter(|id| !id.is_null());
    let created = at(row.get("time"), "created").filter(|created| !created.is_null());
    file.event(&Event {
        key: format!(
            "opencode:{}",
            id.map_or_else(|| key.to_owned(), |id| word(Some(id)))
        ),
        at: time(created.or(made)),
        counts,
        scope: owned(Some(provider)),
        model: owned(text(row.get("modelID")).or(text(at(model, "modelID")))),
        session: owned(session),
        ..Event::default()
    })
}

/// a count that is one, or is left out
fn valid(value: Option<&Value>) -> bool {
    value.is_none_or(|value| whole(value).is_some())
}

/// one Grok Build session's usage.json: a row per turn, input counting the cached reads and writes. A fork starts from a
/// verbatim copy of its parent's turns, which share their keys and so count once; a subagent's own file is skipped, since
/// its parent's turns already fold it in
fn grok(file: &mut File, path: &Path, end: u64) -> Result<()> {
    if end > MAX_RECORD {
        file.skip();
        return Ok(());
    }
    let summary = fs::read(path.with_file_name("summary.json")).ok();
    let summary = summary
        .and_then(|summary| object(&summary))
        .unwrap_or_default();
    if text(summary.get("session_kind")).is_some_and(|kind| kind.starts_with("subagent")) {
        return Ok(());
    }
    let log = document(path, end)?.unwrap_or_default();
    let Some(turns) = log.get("turns").and_then(Value::as_array) else {
        file.skip();
        return Ok(());
    };
    let session = owned(text(log.get("sessionId"))).unwrap_or_else(|| named(path.parent()));
    let project = text(summary.get("cwd"));
    file.session(
        &session,
        &Session {
            project,
            ..Session::default()
        },
    )?;
    for turn in turns {
        let field = |name: &str| turn.get(name);
        let parts = [
            "inputTokens",
            "outputTokens",
            "cachedReadTokens",
            "cacheCreationTokens",
        ]
        .map(field);
        let Some(ended) = text(field("endedAt")).filter(|_| parts.into_iter().all(valid)) else {
            file.skip();
            continue;
        };
        let [input, output, read, write] = parts;
        file.event(&Event {
            key: format!("grok:{ended}:{}", word(field("turnNumber"))),
            at: time(field("endedAt")),
            counts: Counts::of(input, output, read, write).without_cache(),
            model: owned(text(field("primaryModelId"))),
            session: Some(session.clone()),
            ..Event::default()
        })?;
    }
    Ok(())
}

fn muse(file: &mut File, path: &Path, end: u64) -> Result<()> {
    let session = named(path.parent());
    file.session(&session, &Session::default())?;
    let mut index = 0;
    for row in rows(path, end)? {
        let Some(row) = row? else {
            file.skip();
            continue;
        };
        index += 1;
        let payload = row.get("payload");
        let event = at(payload, "event");
        let completed = text(row.get("record_type")) == Some("event")
            && text(row.get("payload_type")) == Some("runtime.session")
            && text(at(payload, "kind")) == Some("run")
            && text(at(event, "kind")) == Some("model_completed");
        if !completed {
            continue;
        }
        let usage = at(event, "usage").and_then(Value::as_object);
        let field = |name: &str| usage?.get(name);
        let (input, output) = (field("input_tokens"), field("output_tokens"));
        let read = field("cache_read_tokens").or(field("cached_tokens"));
        let write = field("cache_write_tokens");
        let stated = input.is_some() || output.is_some();
        if !stated || ![input, output, read, write].into_iter().all(valid) {
            file.skip();
            continue;
        }
        let recorded = time(row.get("recorded_at"));
        let micros = row.get("recorded_at").is_some_and(Value::is_number) && recorded > 1e14;
        let id = owned(text(row.get("id")));
        file.event(&Event {
            key: format!(
                "muse:{}",
                id.unwrap_or_else(|| format!("{}:{index}", path.display()))
            ),
            at: if micros { recorded / 1000.0 } else { recorded },
            counts: Counts::of(input, output, read, write).without_cache(),
            model: owned(text(at(event, "model"))),
            session: Some(session.clone()),
            ..Event::default()
        })?;
    }
    Ok(())
}

/// a subagent's or workflow agent's log is its own file, its rows naming the parent session and their agent
fn claude_session(file: &mut File, row: &Object, path: &Path) -> Result<Option<String>> {
    let Some(session) = text(row.get("sessionId")) else {
        return Ok(None);
    };
    let project = text(row.get("cwd"));
    let agent = text(row.get("agentId"));
    let mut folders = path.parent().into_iter().flat_map(Path::components);
    let nested = folders
        .any(|folder| matches!(folder.as_os_str().to_str(), Some("subagents" | "workflows")));
    if agent.is_none() && row.get("isSidechain") != Some(&Value::Bool(true)) && !nested {
        file.session(
            session,
            &Session {
                project,
                ..Session::default()
            },
        )?;
        return Ok(owned(Some(session)));
    }
    let name = named(Some(path));
    let agent = agent.unwrap_or_else(|| name.strip_suffix(".jsonl").unwrap_or(&name));
    let id = format!("{session}:{agent}");
    let parent = Some(session);
    file.session(
        &id,
        &Session {
            parent,
            subagent: true,
            project,
        },
    )?;
    Ok(Some(id))
}

/// a reply is logged once per content block, each line with the whole reply's usage
fn claude(file: &mut File, path: &Path, end: u64) -> Result<()> {
    let mut index = 0;
    for row in rows(path, end)? {
        let Some(row) = row? else {
            file.skip();
            continue;
        };
        index += 1;
        let message = row.get("message");
        let model = text(at(message, "model"));
        let usage = at(message, "usage").filter(|usage| usage.is_object());
        if text(row.get("type")) != Some("assistant")
            || usage.is_none()
            || model == Some("<synthetic>")
        {
            continue;
        }
        let given = |value: &&Value| !value.is_null();
        let key = match (text(at(message, "id")), row.get("uuid").filter(given)) {
            (Some(id), _) => {
                let request = row.get("requestId").filter(given);
                format!(
                    "{}:{id}",
                    request.map_or_else(String::new, |request| word(Some(request)))
                )
            }
            (None, Some(uuid)) => word(Some(uuid)),
            (None, None) => format!("{}:{index}", path.display()),
        };
        let session = claude_session(file, &row, path)?;
        file.event(&Event {
            key: format!("claude:{key}"),
            at: time(row.get("timestamp")),
            counts: Counts::of(
                at(usage, "input_tokens"),
                at(usage, "output_tokens"),
                at(usage, "cache_read_input_tokens"),
                at(usage, "cache_creation_input_tokens"),
            ),
            every_line: true,
            model: owned(model),
            session,
            ..Event::default()
        })?;
    }
    Ok(())
}

/// every reply in the first `end` bytes of a log
pub fn read(
    file: &mut File,
    provider: ProviderId,
    path: &Path,
    end: u64,
    rollouts: &codex::Rollouts,
) -> Result<()> {
    match provider {
        ProviderId::Claude => claude(file, path, end),
        ProviderId::Codex => codex::read(file, path, end, rollouts),
        ProviderId::Grok => grok(file, path, end),
        ProviderId::Muse => muse(file, path, end),
        ProviderId::Opencode => match document(path, end)? {
            Some(row) => opencode(file, &row, &path.display().to_string(), None),
            None => {
                file.skip();
                Ok(())
            }
        },
        ProviderId::Agy => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::json;

    #[test]
    fn reads_a_log_line_by_line() {
        let path = std::env::temp_dir().join(format!("kyora-rows-{}", crate::env::uuid()));
        let log = "{\"a\":1}\n\n[1]\n{bad\n{\"b\":2}\n{\"c\":";
        fs::write(&path, log).unwrap();
        let read = |end: usize| -> Vec<Option<Object>> {
            rows(&path, end as u64)
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        let row = |value: Value| value.as_object().cloned();
        let whole = [
            row(json!({ "a": 1 })),
            Some(Object::new()),
            None,
            row(json!({ "b": 2 })),
        ];
        assert_eq!(read(log.len()), whole);
        assert_eq!(read(7), whole[..1]);
        assert_eq!(read(5), []);
        fs::remove_file(&path).unwrap();
    }
}
