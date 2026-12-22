use super::logs::{self, Event, Session};
use super::{codex, databases};
use crate::env;
use crate::error::{Error, Result};
use crate::fsx::{make_dir, private};
use crate::json::{self, Value};
use crate::providers::agy::agy_dir;
use crate::providers::claude::claude_dir;
use crate::providers::codex::codex_dir;
use crate::providers::grok::grok_home;
use crate::store::root;
use crate::types::ProviderId;
use regex_lite::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

/// the cache's schema and what each parser yields: a cache another version wrote is dropped and counted again. The
/// TypeScript CLI shares the file, so both have to change together
const VERSION: i64 = 8;

const SCHEMA: &str = "DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS sessions;
    CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, signature TEXT NOT NULL, active INTEGER NOT NULL, skipped INTEGER NOT NULL, unresolved TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE events (file INTEGER NOT NULL, key TEXT NOT NULL, at REAL, input INTEGER NOT NULL, output INTEGER NOT NULL, cacheRead INTEGER NOT NULL, cacheWrite INTEGER NOT NULL, scope TEXT,
      lineInput INTEGER NOT NULL DEFAULT 0, lineOutput INTEGER NOT NULL DEFAULT 0, lineCacheRead INTEGER NOT NULL DEFAULT 0, lineCacheWrite INTEGER NOT NULL DEFAULT 0,
      model TEXT, session TEXT, PRIMARY KEY (file, key)) WITHOUT ROWID;
    CREATE TABLE sessions (file INTEGER NOT NULL, id TEXT NOT NULL, parent TEXT, subagent INTEGER NOT NULL, project TEXT, PRIMARY KEY (file, id)) WITHOUT ROWID;";

const PUT_EVENT: &str = "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(file, key) DO UPDATE SET at = coalesce(min(at, excluded.at), at, excluded.at),
    input = max(input, excluded.input), output = max(output, excluded.output), cacheRead = max(cacheRead, excluded.cacheRead), cacheWrite = max(cacheWrite, excluded.cacheWrite),
    lineInput = lineInput + excluded.lineInput, lineOutput = lineOutput + excluded.lineOutput, lineCacheRead = lineCacheRead + excluded.lineCacheRead, lineCacheWrite = lineCacheWrite + excluded.lineCacheWrite,
    model = coalesce(model, excluded.model), session = coalesce(session, excluded.session)";

const PUT_SESSION: &str = "INSERT INTO sessions VALUES (?, ?, ?, ?, ?) ON CONFLICT(file, id) DO UPDATE SET parent = coalesce(parent, excluded.parent),
    subagent = max(subagent, excluded.subagent), project = coalesce(project, excluded.project)";

/// the token cache, opened inside a write transaction the caller commits: every provider's replies by file, and what
/// each file says about the sessions in it
pub fn open() -> Result<Connection> {
    let path = env::join(root(), "token-cache-v1.sqlite");
    make_dir(&root())?;
    let db = Connection::open(&path).map_err(|error| {
        let (error, named) = (error.to_string(), format!(": {}", path.display()));
        Error::new(error.strip_suffix(&named).unwrap_or(&error))
    })?;
    private(&path)?;
    db.busy_timeout(Duration::from_secs(30))?;
    db.execute_batch("PRAGMA cache_size = -4096; PRAGMA temp_store = FILE; BEGIN IMMEDIATE")?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != VERSION {
        db.execute_batch(SCHEMA)?;
        db.execute_batch(&format!("PRAGMA user_version = {VERSION}"))?;
    }
    Ok(db)
}

/// a log being read into the cache
pub struct File<'a> {
    db: &'a Connection,
    id: i64,
    /// what could not be read, or not be shown to be whole
    skipped: i64,
    /// the rollouts it builds on that are not there: read again once they are
    pub unresolved: BTreeSet<String>,
}

impl File<'_> {
    pub fn skip(&mut self) {
        self.skipped += 1;
    }

    /// a reply without a time is kept for a report to state, and counts for no slot, as a damaged line
    pub fn event(&mut self, event: &Event) -> Result<()> {
        let at = Some(event.at).filter(|at| at.is_finite());
        if at.is_none() {
            self.skip();
        }
        let counts = event.counts;
        let line = if event.every_line {
            counts
        } else {
            Default::default()
        };
        self.db.prepare_cached(PUT_EVENT)?.execute(params![
            self.id,
            event.key,
            at,
            counts.input,
            counts.output,
            counts.cache_read,
            counts.cache_write,
            event.scope,
            line.input,
            line.output,
            line.cache_read,
            line.cache_write,
            event.model,
            event.session,
        ])?;
        Ok(())
    }

    pub fn session(&mut self, id: &str, about: &Session) -> Result<()> {
        let mut put = self.db.prepare_cached(PUT_SESSION)?;
        put.execute(params![
            self.id,
            id,
            about.parent,
            about.subagent,
            about.project
        ])?;
        Ok(())
    }
}

#[derive(Default)]
pub struct Scan {
    pub read: i64,
    pub cached: i64,
    pub skipped: i64,
}

/// a time in ms, with the rounding of Node's `mtimeMs` and `ctimeMs`
fn ms(seconds: i64, nanos: i64) -> String {
    json::number(seconds as f64 * 1000.0 + nanos as f64 / 1e6)
}

/// a file's size, when its content changed and when anything of it did
#[cfg(unix)]
fn stat(path: &Path) -> std::io::Result<(u64, String)> {
    use std::os::unix::fs::MetadataExt;
    let info = fs::metadata(path)?;
    let modified = ms(info.mtime(), info.mtime_nsec());
    let changed = ms(info.ctime(), info.ctime_nsec());
    Ok((info.len(), format!("{modified}:{changed}")))
}

/// a file's size, when its content changed and when anything of it did, which the standard library doesn't tell yet
#[cfg(windows)]
#[allow(unsafe_code)]
fn stat(path: &Path) -> std::io::Result<(u64, String)> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_BASIC_INFO, FILE_READ_ATTRIBUTES, FileBasicInfo, GetFileInformationByHandleEx,
    };
    let file = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .open(path)?;
    let mut info = FILE_BASIC_INFO::default();
    // SAFETY: the handle is open for the whole call, and `info` is as large as the size says
    let told = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            (&raw mut info).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    if told == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let size = file.metadata()?.len();
    Ok((
        size,
        format!(
            "{}:{}",
            filetime(info.LastWriteTime),
            filetime(info.ChangeTime)
        ),
    ))
}

/// Windows' time, in steps of 100 ns since 1601, in ms since 1970
#[cfg(any(windows, test))]
fn filetime(ticks: i64) -> String {
    let ticks = ticks - 116_444_736_000_000_000;
    ms(
        ticks.div_euclid(10_000_000),
        ticks.rem_euclid(10_000_000) * 100,
    )
}

/// what a cached count was taken from: size and times, and for SQLite those of its write-ahead log as well
fn signature(path: &Path, database: bool) -> std::io::Result<(String, u64)> {
    let (size, times) = stat(path)?;
    let mut log = path.as_os_str().to_owned();
    log.push("-wal");
    let log = if database {
        stat(Path::new(&log)).ok()
    } else {
        None
    };
    let log = log.map_or_else(|| "0:0:0".into(), |(size, times)| format!("{size}:{times}"));
    Ok((format!("{size}:{times}:{log}"), size))
}

fn walk(dir: &Path, extension: &str, found: &mut Vec<PathBuf>) -> std::io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        entries => entries?,
    };
    for entry in entries {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            walk(&entry.path(), extension, found)?;
        } else if kind.is_file() && entry.file_name().to_string_lossy().ends_with(extension) {
            found.push(entry.path());
        }
    }
    Ok(())
}

fn data_dir() -> PathBuf {
    let data = env::filled("XDG_DATA_HOME").map(PathBuf::from);
    data.unwrap_or_else(|| env::join(env::home(), ".local/share"))
}

/// where a provider keeps its logs, and what their names end in
fn logs_of(provider: ProviderId) -> (Vec<PathBuf>, &'static str) {
    match provider {
        ProviderId::Claude => (vec![env::join(claude_dir(), "projects")], ".jsonl"),
        ProviderId::Codex => {
            let roots = ["sessions", "archived_sessions"].map(|root| env::join(codex_dir(), root));
            (roots.into(), ".jsonl")
        }
        ProviderId::Opencode => (
            vec![env::join(data_dir(), "opencode/storage/message")],
            ".json",
        ),
        ProviderId::Muse => (vec![env::join(data_dir(), "muse/sessions")], ".jsonl"),
        ProviderId::Grok => (vec![env::join(grok_home(), "sessions")], ".json"),
        ProviderId::Agy => (vec![env::join(agy_dir(), "conversations")], ".db"),
    }
}

static CONVERSATION: LazyLock<Regex> = LazyLock::new(|| {
    let name = r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$";
    Regex::new(name).expect("a valid pattern")
});

fn holds_usage(provider: ProviderId, path: &Path) -> bool {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    match provider {
        ProviderId::Muse => name == "session.jsonl",
        ProviderId::Grok => name == "usage.json",
        ProviderId::Agy => CONVERSATION.is_match(&name),
        _ => true,
    }
}

/// a log as the cache has it
struct Saved {
    id: i64,
    signature: String,
    skipped: i64,
    unresolved: String,
}

struct Scanner<'a> {
    db: &'a Connection,
    provider: ProviderId,
    rollouts: codex::Rollouts,
    scan: &'a mut Scan,
}

impl Scanner<'_> {
    fn saved(&self, path: &str) -> Result<Option<Saved>> {
        let known = "SELECT id, signature, skipped, unresolved FROM files WHERE path = ?";
        let mut known = self.db.prepare_cached(known)?;
        let saved = known.query_row([path], |row| {
            Ok(Saved {
                id: row.get(0)?,
                signature: row.get(1)?,
                skipped: row.get(2)?,
                unresolved: row.get(3)?,
            })
        });
        Ok(saved.optional()?)
    }

    /// reads one log unless the cache has it as it stands
    fn scan(&mut self, path: &Path, database: bool) -> Result<()> {
        let (stamp, size) = match signature(path, database) {
            Ok(signature) => signature,
            Err(error) => {
                self.scan.skipped += i64::from(error.kind() != std::io::ErrorKind::NotFound);
                return Ok(());
            }
        };
        let saved = self.saved(&path.to_string_lossy())?;
        if let Some(saved) = &saved {
            let missing = json::parse(&saved.unresolved);
            let mut missing = missing
                .as_ref()
                .and_then(Value::as_array)
                .into_iter()
                .flatten();
            let returned = missing.any(|rollout| {
                rollout
                    .as_str()
                    .is_some_and(|rollout| self.rollouts.contains_key(rollout))
            });
            if saved.signature == stamp && !returned {
                self.db
                    .execute("UPDATE files SET active = 1 WHERE id = ?", [saved.id])?;
                self.scan.cached += 1;
                self.scan.skipped += saved.skipped;
                return Ok(());
            }
        }
        self.db.execute_batch("SAVEPOINT scan_file")?;
        match self.read(path, database, saved.map(|saved| saved.id), &stamp, size) {
            Ok(skipped) => {
                self.db.execute_batch("RELEASE scan_file")?;
                self.scan.read += 1;
                self.scan.skipped += skipped;
            }
            Err(error) => {
                self.db
                    .execute_batch("ROLLBACK TO scan_file; RELEASE scan_file")?;
                // deleted while it was being read: gone, like any other deleted log
                self.scan.skipped += i64::from(!error.is("ENOENT"));
            }
        }
        Ok(())
    }

    fn read(
        &self,
        path: &Path,
        database: bool,
        id: Option<i64>,
        stamp: &str,
        size: u64,
    ) -> Result<i64> {
        let new = "INSERT INTO files (path, provider, signature, active, skipped) VALUES (?, ?, '', 0, 0) RETURNING id";
        let id = match id {
            Some(id) => id,
            None => {
                let named = params![path.to_string_lossy(), self.provider.name()];
                self.db.query_row(new, named, |row| row.get(0))?
            }
        };
        self.db.execute("DELETE FROM events WHERE file = ?", [id])?;
        self.db
            .execute("DELETE FROM sessions WHERE file = ?", [id])?;
        let mut file = File {
            db: self.db,
            id,
            skipped: 0,
            unresolved: BTreeSet::new(),
        };
        match (database, self.provider) {
            (true, ProviderId::Agy) => databases::agy(&mut file, path)?,
            (true, _) => databases::opencode(&mut file, path)?,
            (false, provider) => logs::read(&mut file, provider, path, size, &self.rollouts)?,
        }
        // what was read is the log as it stood at `stamp`: one appended meanwhile no longer matches it, so the next run
        // reads it again
        self.db.execute(
            "UPDATE files SET signature = ?, active = 1, skipped = ?, unresolved = ? WHERE id = ?",
            params![stamp, file.skipped, json::compact(&file.unresolved), id],
        )?;
        Ok(file.skipped)
    }
}

/// brings the cache up to date with one provider's logs on this machine; a file gone since is dropped
pub fn scan(db: &Connection, provider: ProviderId, scan: &mut Scan) -> Result<()> {
    let name = provider.name();
    db.execute("UPDATE files SET active = 0 WHERE provider = ?", [name])?;
    let mut scanner = Scanner {
        db,
        provider,
        rollouts: codex::Rollouts::new(),
        scan,
    };
    let database =
        std::path::absolute(env::join(data_dir(), "opencode/opencode.db")).unwrap_or_default();
    if provider == ProviderId::Opencode && database.is_file() {
        scanner.scan(&database, true)?;
    } else {
        let (roots, extension) = logs_of(provider);
        let mut paths = Vec::new();
        for root in roots {
            let root = std::path::absolute(&root).unwrap_or(root);
            scanner.scan.skipped += i64::from(walk(&root, extension, &mut paths).is_err());
        }
        if provider == ProviderId::Codex {
            scanner.rollouts = codex::index(&paths);
        }
        for path in paths.iter().filter(|path| holds_usage(provider, path)) {
            scanner.scan(path, provider == ProviderId::Agy)?;
        }
    }
    for table in ["events", "sessions"] {
        let gone = format!(
            "DELETE FROM {table} WHERE file IN (SELECT id FROM files WHERE provider = ? AND active = 0)"
        );
        db.execute(&gone, [name])?;
    }
    db.execute(
        "DELETE FROM files WHERE provider = ? AND active = 0",
        [name],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_file_times_print_as_in_typescript() {
        for (ticks, ms) in [
            (134_424_144_000_000_000, "1797940800000"),
            (134_424_144_000_007_919, "1797940800000.792"),
            (134_424_144_000_015_838, "1797940800001.5837"),
            (134_424_144_000_055_433, "1797940800005.5432"),
        ] {
            assert_eq!(filetime(ticks), ms);
        }
    }
}
