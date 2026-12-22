use crate::json;
use serde::Serialize;
use std::fmt::Display;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static PROGRAM: OnceLock<String> = OnceLock::new();
static PRIVATE: AtomicBool = AtomicBool::new(false);
static FAILED: AtomicBool = AtomicBool::new(false);

/// the command help and hints name
pub fn program() -> &'static str {
    PROGRAM.get().map_or("kyora-switch", String::as_str)
}

pub fn set_program(name: &str) {
    let _ = PROGRAM.set(name.into());
}

/// private mode: accounts print as their plan alone
pub fn private() -> bool {
    PRIVATE.load(Ordering::Relaxed)
}

pub fn set_private(on: bool) {
    PRIVATE.store(on, Ordering::Relaxed);
}

/// the run goes on, and ends with exit code 1
pub fn fail() {
    FAILED.store(true, Ordering::Relaxed);
}

pub fn failed() -> bool {
    FAILED.load(Ordering::Relaxed)
}

pub fn note(message: impl Display) {
    let _ = writeln!(io::stderr(), "[kyora-switch] {message}");
}

/// a closed pipe is not an error: what it did not take is dropped
pub fn print(text: impl Display) {
    let mut stdout = io::stdout().lock();
    let _ = write!(stdout, "{text}").and_then(|()| stdout.flush());
}

pub fn println(text: impl Display) {
    print(format_args!("{text}\n"));
}

pub fn print_json(value: &impl Serialize) {
    println(json::pretty(value));
}

pub fn debugging() -> bool {
    var("KYORA_SWITCH_DEBUG").as_deref() == Some("1")
}

/// a variable that is set, even to nothing
pub fn var(name: &str) -> Option<String> {
    std::env::var_os(name).map(|value| value.to_string_lossy().into_owned())
}

/// a variable that is set to something
pub fn filled(name: &str) -> Option<String> {
    var(name).filter(|value| !value.is_empty())
}

pub fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

/// `path.join`: a path that still names the same place prints the same way
pub fn join(base: impl AsRef<Path>, rest: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in base.as_ref().join(rest).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir
                if matches!(out.components().next_back(), Some(Component::Normal(_))) =>
            {
                out.pop();
            }
            Component::ParentDir if out.has_root() => {}
            part => out.push(part),
        }
    }
    out
}

/// milliseconds since 1970
pub fn now() -> f64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0.0, |since| since.as_millis() as f64)
}

/// how JavaScript counts a string's length
pub fn width(text: &str) -> usize {
    text.encode_utf16().count()
}

pub fn pad(text: &str, to: usize) -> String {
    format!("{text}{}", " ".repeat(to.saturating_sub(width(text))))
}

pub fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_join_as_in_node() {
        for (base, rest, joined) in [
            ("/a/b/", "c", "/a/b/c"),
            ("/a//b/./c", "../d", "/a/b/d"),
            ("/..", "x", "/x"),
            ("", ".kyora/switch", ".kyora/switch"),
            ("./a", "b", "a/b"),
            ("../a", "b", "../a/b"),
        ] {
            assert_eq!(join(base, rest), Path::new(joined));
        }
    }
}
