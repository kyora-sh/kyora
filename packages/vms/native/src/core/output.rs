use std::fmt::{self, Display};
use std::io::{self, Write};
use std::sync::OnceLock;

/// kyora's own failures, kept apart from the remote command's codes (like `docker run`)
pub const FAILED: i32 = 125;

static NOTE_NAME: OnceLock<&'static str> = OnceLock::new();

/// the name in front of every note: `kyora`, or `kyora-vms` when run through that alias
pub fn set_note_name(name: &'static str) {
    let _ = NOTE_NAME.set(name);
}

pub fn note(message: impl Display) {
    let name = NOTE_NAME.get().unwrap_or(&"kyora");
    let _ = writeln!(io::stderr(), "[{name}] {message}");
}

/// a closed pipe (`kyora vms run … | head`) is not an error: what it did not take is dropped
pub fn print(text: impl Display) {
    let mut stdout = io::stdout().lock();
    let _ = write!(stdout, "{text}").and_then(|()| stdout.flush());
}

pub fn println(text: impl Display) {
    print(format_args!("{text}\n"));
}

#[derive(Debug)]
pub enum Error {
    /// a command used wrongly: the message, then where its usage is
    Usage {
        message: String,
        help: &'static str,
    },
    Failed(String),
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

impl Error {
    pub fn usage(help: &'static str, message: impl Into<String>) -> Self {
        Self::Usage {
            message: message.into(),
            help,
        }
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::Failed(message.into())
    }

    pub fn not_native(command: &str) -> Self {
        Self::Failed(format!("{command} is not in this native build yet"))
    }

    pub fn exit_code(&self) -> i32 {
        FAILED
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
            Self::Usage { message, .. } | Self::Failed(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Failed(error.to_string())
    }
}
