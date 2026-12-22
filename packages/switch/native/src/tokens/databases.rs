use super::cache::File;
use super::logs::{Event, Session, opencode as opencode_reply};
use super::{Counts, MAX_RECORD};
use crate::error::Result;
use crate::json::{self, Object, Value, text};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Row};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn names(db: &Connection, query: &str, column: &str) -> rusqlite::Result<HashSet<String>> {
    let mut statement = db.prepare(query)?;
    let names = statement.query_map([], |row| row.get(column))?;
    names.collect()
}

fn tables(db: &Connection) -> rusqlite::Result<HashSet<String>> {
    names(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table'",
        "name",
    )
}

fn columns(db: &Connection, table: &str) -> rusqlite::Result<HashSet<String>> {
    names(db, &format!("PRAGMA table_info({})", quoted(table)), "name")
}

/// the table a session_message row's session is in, as its foreign key names it
fn referenced(db: &Connection) -> rusqlite::Result<Option<String>> {
    let mut statement = db.prepare("PRAGMA foreign_key_list(\"session_message\")")?;
    let keys = statement.query_map([], |row| Ok((row.get("from")?, row.get("table")?)))?;
    let keys: Vec<(String, String)> = keys.collect::<rusqlite::Result<_>>()?;
    Ok(keys
        .into_iter()
        .find(|(from, _)| from == "session_id")
        .map(|(_, table)| table))
}

/// OpenCode's messages, whichever schema the database has. Today's: `session_message`, whose sessions are `session_v2` (a
/// fork copies its parent's messages, with their times, and counts from its own creation). Before that, V1's `message`
/// table, which OpenCode migrates session by session and leaves in place: a V1 message counts while its session is not
/// migrated yet
fn opencode_query(db: &Connection) -> rusqlite::Result<Option<String>> {
    let tables = tables(db)?;
    let data = |of: &str| {
        format!(
            "CASE WHEN length(CAST({of}.data AS BLOB)) <= {MAX_RECORD} THEN {of}.data END AS data"
        )
    };
    let mut parts = Vec::new();
    let mut migrated = None;
    if tables.contains("session_message") {
        let known = ["session_v2", "session"].map(|name| Some(name.to_owned()));
        let candidates = [referenced(db)?].into_iter().chain(known).flatten();
        let sessions = candidates.into_iter().find(|name| tables.contains(name));
        let own = match &sessions {
            Some(sessions) => columns(db, sessions)?,
            None => HashSet::new(),
        };
        let forks = own.contains("fork_session_id") && own.contains("time_created");
        let copies = if forks && columns(db, "session_message")?.contains("seq") {
            " AND NOT EXISTS (SELECT 1 FROM session_message p WHERE p.session_id = s.fork_session_id AND p.seq = m.seq AND p.time_created = m.time_created)"
        } else {
            ""
        };
        let parent = if own.contains("parent_id") {
            "s.parent_id"
        } else {
            "NULL"
        };
        let joined = sessions.as_ref().map_or_else(String::new, |sessions| {
            format!(" LEFT JOIN {} s ON s.id = m.session_id", quoted(sessions))
        });
        let counted = if forks {
            format!(
                " AND (s.fork_session_id IS NULL OR (m.time_created >= s.time_created{copies}))"
            )
        } else {
            String::new()
        };
        parts.push(format!(
            "SELECT m.id AS id, m.time_created AS time_created, m.type AS type, {}, m.session_id AS session_id, {parent} AS parent_id
            FROM session_message m{joined} WHERE m.type = 'assistant'{counted}",
            data("m")
        ));
        migrated = Some(if sessions.as_deref() == Some("session_v2") {
            "SELECT id FROM session_v2"
        } else {
            "SELECT DISTINCT session_id FROM session_message"
        });
    }
    let older = if tables.contains("message") {
        columns(db, "message")?
    } else {
        HashSet::new()
    };
    if older.contains("data") {
        let linked = older.contains("session_id");
        let unmigrated = migrated
            .filter(|_| linked)
            .map_or_else(String::new, |migrated| {
                format!(" WHERE l.session_id NOT IN ({migrated})")
            });
        let nested =
            linked && tables.contains("session") && columns(db, "session")?.contains("parent_id");
        let parent = if nested {
            "(SELECT v.parent_id FROM session v WHERE v.id = l.session_id)"
        } else {
            "NULL"
        };
        let session = if linked { "l.session_id" } else { "NULL" };
        parts.push(format!(
            "SELECT l.id AS id, l.time_created AS time_created, NULL AS type, {}, {session} AS session_id, {parent} AS parent_id FROM message l{unmigrated}",
            data("l")
        ));
    }
    Ok((!parts.is_empty()).then(|| parts.join(" UNION ALL ")))
}

/// a column as JSON has it
fn cell(row: &Row, column: &str) -> rusqlite::Result<Option<Value>> {
    Ok(match row.get_ref(column)? {
        ValueRef::Null | ValueRef::Blob(_) => None,
        ValueRef::Integer(number) => Some(number.into()),
        ValueRef::Real(number) => Some(number.into()),
        ValueRef::Text(text) => Some(String::from_utf8_lossy(text).into()),
    })
}

fn blob<'a>(row: &'a Row, column: &str) -> rusqlite::Result<Option<&'a [u8]>> {
    Ok(match row.get_ref(column)? {
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => Some(bytes),
        _ => None,
    })
}

/// OpenCode's database
pub fn opencode(file: &mut File, path: &Path) -> Result<()> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let Some(query) = opencode_query(&db)? else {
        file.skip();
        return Ok(());
    };
    // one statement, so one snapshot of a database opencode may be writing to meanwhile
    let mut statement = db.prepare(&query)?;
    let mut messages = statement.query([])?;
    while let Some(message) = messages.next()? {
        let field = |name: &str| cell(message, name);
        let stored = field("data")?;
        let Some(stored) = stored
            .as_ref()
            .and_then(Value::as_str)
            .and_then(json::parse)
        else {
            file.skip();
            continue;
        };
        let mut data = match stored {
            Value::Object(data) => data,
            _ => Object::new(),
        };
        let id = field("id")?;
        data.extend(json::object([
            ("id", Some(id.clone().into())),
            (
                "type",
                field("type")?.filter(|kind| kind.as_str() != Some("")),
            ),
            (
                "sessionID",
                field("session_id")?.filter(|session| text(Some(session)).is_some()),
            ),
        ]));
        opencode_reply(
            file,
            &data,
            &super::word(id.as_ref()),
            field("time_created")?.as_ref(),
        )?;
        let parent = field("parent_id")?;
        if let (Some(session), Some(parent)) = (text(data.get("sessionID")), text(parent.as_ref()))
        {
            let project = text(data.get("path").and_then(|path| path.get("cwd")));
            let about = Session {
                parent: Some(parent),
                subagent: true,
                project,
            };
            file.session(session, &about)?;
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Field<'a> {
    Number(u128),
    Bytes(&'a [u8]),
}

/// the last value of each field of one protobuf message, by number: varints and length-delimited ones alone
#[derive(Default)]
struct Message<'a>(HashMap<u128, Field<'a>>);

fn varint(bytes: &mut &[u8]) -> Option<u128> {
    let mut value = 0;
    for shift in (0..64).step_by(7) {
        let (byte, rest) = bytes.split_first()?;
        *bytes = rest;
        value += u128::from(byte & 0x7f) << shift;
        if *byte < 0x80 {
            return Some(value);
        }
    }
    None
}

impl<'a> Message<'a> {
    fn parse(mut bytes: &'a [u8]) -> Option<Self> {
        let mut fields = HashMap::new();
        while !bytes.is_empty() {
            let key = varint(&mut bytes)?;
            let value = match key % 8 {
                0 => Field::Number(varint(&mut bytes)?),
                1 => {
                    bytes = bytes.get(8..)?;
                    continue;
                }
                2 => {
                    let length = usize::try_from(varint(&mut bytes)?).ok()?;
                    let (value, rest) = bytes.split_at_checked(length)?;
                    bytes = rest;
                    Field::Bytes(value)
                }
                5 => {
                    bytes = bytes.get(4..)?;
                    continue;
                }
                _ => return None,
            };
            fields.insert(key / 8, value);
        }
        Some(Self(fields))
    }

    fn number(&self, field: u128) -> u128 {
        match self.0.get(&field) {
            Some(Field::Number(number)) => *number,
            _ => 0,
        }
    }

    /// a number of tokens, 0 when it is more than one could be
    fn count(&self, field: u128) -> i64 {
        i64::try_from(self.number(field))
            .ok()
            .filter(|count| *count < 1 << 53)
            .unwrap_or(0)
    }

    fn bytes(&self, field: u128) -> Option<&'a [u8]> {
        match self.0.get(&field)? {
            Field::Bytes(bytes) => Some(bytes),
            Field::Number(_) => None,
        }
    }

    fn text(&self, field: u128) -> Option<String> {
        let text = self.bytes(field).filter(|text| !text.is_empty())?;
        Some(String::from_utf8_lossy(text).into_owned())
    }

    fn message(&self, field: u128) -> Option<Self> {
        Self::parse(self.bytes(field)?)
    }
}

/// agy's model per reply: a gen_metadata row (1) holds the reply's usage (4, with the ids the step's has) and the model's
/// name (19)
fn agy_models(db: &Connection) -> rusqlite::Result<HashMap<String, String>> {
    let mut models = HashMap::new();
    if !tables(db)?.contains("gen_metadata") {
        return Ok(models);
    }
    let mut statement = db.prepare(&format!(
        "SELECT data FROM gen_metadata WHERE length(data) <= {MAX_RECORD}"
    ))?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let data = blob(row, "data")?.unwrap_or_default();
        let reply = Message::parse(data).and_then(|row| row.message(1));
        let model = reply.as_ref().and_then(|reply| reply.text(19));
        let usage = reply.as_ref().and_then(|reply| reply.message(4));
        if let (Some(model), Some(usage)) = (model, usage) {
            let ids = [7, 11].into_iter().filter_map(|id| usage.text(id));
            models.extend(ids.map(|id| (id, model.clone())));
        }
    }
    Ok(models)
}

fn log_of(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push("-wal");
    name.into()
}

fn read_only(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.query_row("PRAGMA schema_version", [], |_| Ok(()))?;
    Ok(db)
}

/// agy keeps its databases in WAL mode and removes the side files when it exits. Without them a read-only open fails, or
/// creates side files it can't remove, so a database with no WAL is read as immutable
fn immutable(path: &Path) -> rusqlite::Result<Connection> {
    let path = path.to_string_lossy();
    let path = path
        .replace('%', "%25")
        .replace('?', "%3f")
        .replace('#', "%23");
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
    Connection::open_with_flags(format!("file:{path}?immutable=1"), flags)
}

fn changed(path: &Path) -> Option<SystemTime> {
    path.metadata().ok()?.modified().ok()
}

/// one agy conversation: a step's metadata holds its creation time (1) and, for a model reply, its usage (9: 2 input
/// without cache reads, 3 output, 4 cache write, 5 cache read, 7 message id, 11 response id). A fork copies its parent's
/// steps with their ids, so they count once
pub fn agy(file: &mut File, path: &Path) -> Result<()> {
    let log = log_of(path);
    let (before, logged) = (changed(path), log.exists());
    let shared = if logged { read_only(path).ok() } else { None };
    if logged && shared.is_none() {
        // what is still only in the WAL is not read
        file.skip();
    }
    let db = match shared {
        Some(db) => db,
        None => immutable(path)?,
    };
    let columns = columns(&db, "steps")?;
    if !columns.contains("idx") || !columns.contains("metadata") {
        file.skip();
        return Ok(());
    }
    let name = path.file_stem().unwrap_or_default().to_string_lossy();
    file.session(&name, &Session::default())?;
    let models = agy_models(&db)?;
    let mut statement = db.prepare(&format!(
        "SELECT length(metadata) > {MAX_RECORD} AS large, CASE WHEN length(metadata) <= {MAX_RECORD} THEN metadata END AS metadata FROM steps"
    ))?;
    let mut steps = statement.query([])?;
    while let Some(step) = steps.next()? {
        if step.get::<_, Option<bool>>("large")? == Some(true) {
            file.skip();
            continue;
        }
        let Some(metadata) = blob(step, "metadata")? else {
            continue;
        };
        let Some(step) = Message::parse(metadata) else {
            file.skip();
            continue;
        };
        if step.bytes(9).is_none() {
            continue;
        }
        let created = step.message(1).filter(|created| created.0.contains_key(&1));
        let (Some(usage), Some(created)) = (step.message(9), created) else {
            file.skip();
            continue;
        };
        let counts = Counts {
            input: usage.count(2),
            output: usage.count(3),
            cache_read: usage.count(5),
            cache_write: usage.count(4),
        };
        let (seconds, nanos) = (created.number(1) as f64, created.number(2) as f64);
        let ids = [7, 11].map(|id| usage.text(id));
        let key = ids.iter().flatten().next().cloned().unwrap_or_else(|| {
            // known by its creation time to the nanosecond and its counts, which a fork copies too
            let Counts {
                input,
                output,
                cache_read,
                cache_write,
            } = counts;
            let at = format!("{}.{}", json::number(seconds), json::number(nanos));
            format!("{at}:{input}:{output}:{cache_read}:{cache_write}")
        });
        file.event(&Event {
            key: format!("agy:{key}"),
            at: seconds * 1000.0 + (nanos / 1e6).floor(),
            counts,
            model: ids.iter().flatten().find_map(|id| models.get(id).cloned()),
            session: Some(name.clone().into_owned()),
            ..Event::default()
        })?;
    }
    // an immutable read of a database agy started writing meanwhile may have missed or misread steps
    if (!logged && log.exists()) || changed(path) != before {
        file.skip();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_read_field_by_field_and_a_cut_one_is_none() {
        // field 1: 150, field 2: "hi", field 3: fixed64, field 1 again: 7
        let bytes = [
            0x08, 0x96, 0x01, 0x12, 2, b'h', b'i', 0x19, 0, 0, 0, 0, 0, 0, 0, 0, 0x08, 7,
        ];
        let message = Message::parse(&bytes).unwrap();
        assert_eq!((message.number(1), message.text(2)), (7, Some("hi".into())));
        assert_eq!(
            (message.number(2), message.text(1), message.count(3)),
            (0, None, 0)
        );
        for cut in [2, 4, 5, 10] {
            assert!(Message::parse(&bytes[..cut]).is_none(), "{cut}");
        }
        assert!(Message::parse(&[0xff; 12]).is_none());
        assert!(
            Message::parse(&[0x12, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]).is_none()
        );
    }
}
