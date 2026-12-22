use super::client::ApiError;
use kyora_switch::json::{compact, lossy, pretty};
use serde::Serialize;
use std::fmt::{self, Display};
use std::io::{self, BufRead, Write};
use std::sync::OnceLock;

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

pub fn note(message: impl Display) {
    let _ = writeln!(
        io::stderr(),
        "{} {}",
        note_prefix(),
        lossy(&message.to_string())
    );
}

/// a closed pipe (`kyora vms run … | head`) is not an error: what it did not take is dropped
pub fn print(text: impl Display) {
    let mut stdout = io::stdout().lock();
    let _ = stdout
        .write_all(lossy(&text.to_string()).as_bytes())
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
    fn an_end_of_input_is_not_an_empty_answer() {
        let answer = |typed: &[u8]| read_answer(typed).map_err(|error| error.to_string());
        assert_eq!(answer(b""), Err("Aborted with Ctrl+D".into()));
        assert_eq!(answer(b"\n"), Ok(String::new()));
        assert_eq!(answer(b" yes\r\nmore"), Ok("yes".into()));
        assert_eq!(answer(b"y"), Ok("y".into()));
    }
}
