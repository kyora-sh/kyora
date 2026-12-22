use super::client::ApiError;
use super::redact::redact;
use kyora_switch::json::{compact, lossy, pretty};
use serde::Serialize;
use std::fmt::{self, Display};
use std::io::{self, BufRead, Write};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

/// kyora's own failures, kept apart from the remote command's codes (like `docker run`)
pub const FAILED: i32 = 125;
/// the requested image is unavailable on the reachable fleet
const IMAGE_UNAVAILABLE: i32 = 123;

static NOTE_NAME: OnceLock<&'static str> = OnceLock::new();

/// the name in front of every note: `kyora`, or `kyora-vms` when run through that alias
pub fn set_note_name(name: &'static str) {
    let _ = NOTE_NAME.set(name);
}

/// `[kyora]`, or `[kyora-vms]` when run through that alias
pub fn note_prefix() -> String {
    format!("[{}]", NOTE_NAME.get().unwrap_or(&"kyora"))
}

/// what holds stderr back while stdout is reserved; None at any other time
static GUARD: Mutex<Option<Guard>> = Mutex::new(None);
/// the longest line that is held back until it is whole
const LONGEST_LINE: usize = 64 * 1024;

#[derive(Default)]
struct Guard {
    held: String,
    /// the rest of a line that was too long is left out as well
    dropping: bool,
}

impl Guard {
    /// The lines that `text` completes, without credentials. One that gets too long is left out: a credential could straddle any cut
    /// of it.
    fn take(&mut self, mut text: &str) -> String {
        if self.dropping {
            let Some((_, rest)) = text.split_once('\n') else {
                return String::new();
            };
            text = rest;
            self.dropping = false;
        }
        self.held.push_str(text);
        let whole = self.held.rfind('\n').map_or(0, |at| at + 1);
        let rest = self.held.split_off(whole);
        let mut lines = redact(&std::mem::replace(&mut self.held, rest));
        if self.held.len() > LONGEST_LINE && self.held.encode_utf16().count() > LONGEST_LINE {
            self.held.clear();
            self.dropping = true;
            lines.push_str("[kyora] (a line over 64 KB was left out)\n");
        }
        lines
    }
}

fn guard() -> MutexGuard<'static, Option<Guard>> {
    GUARD.lock().unwrap_or_else(PoisonError::into_inner)
}

/// From now on stdout is the caller's alone, for a protocol: what a command would print there goes to stderr, and stderr is written a
/// whole line at a time, without credentials.
pub fn reserve_stdout() {
    guard().get_or_insert_default();
}

pub fn is_stdout_reserved() -> bool {
    guard().is_some()
}

/// writes out what stderr still holds back: a last line without its newline
pub fn flush_stderr() {
    if let Some(guard) = guard().as_mut() {
        let _ = io::stderr().write_all(redact(&std::mem::take(&mut guard.held)).as_bytes());
    }
}

/// text for stderr as it is; [`note`] is for a message
pub fn write_stderr(text: &str) {
    let mut guard = guard();
    let lines = guard.as_mut().map(|guard| guard.take(text));
    let _ = io::stderr().write_all(lines.as_deref().unwrap_or(text).as_bytes());
}

pub fn note(message: impl Display) {
    let message = message.to_string();
    write_stderr(&format!("{} {}\n", note_prefix(), lossy(&message)));
}

/// a closed pipe (`kyora vms run … | head`) is not an error: what it did not take is dropped
pub fn print(text: impl Display) {
    let text = text.to_string();
    if is_stdout_reserved() {
        return write_stderr(&lossy(&text));
    }
    let mut stdout = io::stdout().lock();
    let _ = stdout
        .write_all(lossy(&text).as_bytes())
        .and_then(|()| stdout.flush());
}

pub fn println(text: impl Display) {
    print(format_args!("{text}\n"));
}

/// one compact line
pub fn json(value: &impl Serialize) {
    println(compact(value));
}

/// one pretty-printed document, for the commands that are not event streams
pub fn print_json(value: &impl Serialize) {
    println(pretty(value));
}

/// columns padded to their widest cell, counted as JavaScript counts a string's length
pub fn table(rows: &[Vec<String>]) {
    let width = |cell: &str| lossy(cell).encode_utf16().count();
    let columns = rows.first().map_or(0, Vec::len);
    let widths: Vec<usize> = (0..columns)
        .map(|column| {
            rows.iter()
                .map(|row| width(&row[column]))
                .max()
                .unwrap_or(0)
        })
        .collect();
    for row in rows {
        let cells: Vec<String> = row
            .iter()
            .zip(&widths)
            .map(|(cell, most)| format!("{cell}{}", " ".repeat(most - width(cell))))
            .collect();
        println(cells.join("  ").trim_end());
    }
}

/// one line from the terminal, the question on stderr; Ctrl-D is no answer, never an empty one
pub async fn prompt(question: &str) -> Result<String> {
    let _ = write!(io::stderr(), "{question}");
    tokio::task::spawn_blocking(|| read_answer(io::stdin().lock()))
        .await
        .unwrap_or_else(|error| Err(io::Error::other(error).into()))
}

fn read_answer(mut input: impl BufRead) -> Result<String> {
    let mut answer = String::new();
    if input.read_line(&mut answer)? == 0 {
        return Err(Error::failed("Aborted with Ctrl+D"));
    }
    Ok(answer.trim().to_owned())
}

#[derive(Debug)]
pub enum Error {
    /// a command used wrongly: the message, then where its usage is
    Usage {
        message: String,
        help: String,
    },
    Api(Box<ApiError>),
    /// a signal ended the call; [`Interrupt::code`](super::interrupt::Interrupt::code) has the exit code
    Interrupted,
    /// the server stayed out of reach for as long as it was worth waiting, unlike a failure on this computer
    Unreachable(String),
    Failed(String),
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

impl Error {
    pub fn usage(help: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Usage {
            message: message.into(),
            help: help.into(),
        }
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::Failed(message.into())
    }

    pub fn not_native(command: &str) -> Self {
        Self::Failed(format!("{command} is not in this native build yet"))
    }

    pub fn api(&self) -> Option<&ApiError> {
        match self {
            Self::Api(error) => Some(error),
            _ => None,
        }
    }

    pub fn status(&self) -> Option<u16> {
        self.api().map(|error| error.status)
    }

    pub fn exit_code(&self) -> i32 {
        if self
            .api()
            .is_some_and(|error| error.is("image_unavailable"))
        {
            IMAGE_UNAVAILABLE
        } else {
            FAILED
        }
    }

    pub fn report(&self) {
        note(self);
        if let Self::Usage { help, .. } = self {
            note(format_args!("run `{help} --help` for usage"));
        }
    }
}

impl Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Usage { message, .. } | Self::Unreachable(message) | Self::Failed(message) => {
                f.write_str(message)
            }
            Self::Api(error) => f.write_str(&error.message),
            Self::Interrupted => f.write_str("interrupted"),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Failed(error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guard_writes_whole_lines_without_credentials() {
        let mut guard = Guard::default();
        assert_eq!(guard.take("one\nnote kvms_abcd"), "one\n");
        assert_eq!(
            guard.take("efghijklmnopqrstuvwxyz\nla"),
            "note kvms_[redacted]\n"
        );
        assert_eq!(guard.take("st\n"), "last\n");
        assert_eq!(
            guard.take(&format!("{}kyora_", "x".repeat(70_000))),
            "[kyora] (a line over 64 KB was left out)\n"
        );
        assert_eq!(guard.take("abcdefghijklmnopqrstuvwxyz and more"), "");
        assert_eq!(guard.take(" of that line\nnext line\n"), "next line\n");
    }

    #[test]
    fn an_end_of_input_is_not_an_empty_answer() {
        let answer = |typed: &[u8]| read_answer(typed).map_err(|error| error.to_string());
        assert_eq!(answer(b""), Err("Aborted with Ctrl+D".into()));
        assert_eq!(answer(b"\n"), Ok(String::new()));
        assert_eq!(answer(b" yes\r\nmore"), Ok("yes".into()));
        assert_eq!(answer(b"y"), Ok("y".into()));
    }
}
