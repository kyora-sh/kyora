use crate::env;
use crate::error::{Error, Result};
use crate::process::run;

pub const CLAUDE_SERVICE: &str = "Claude Code-credentials";

/// `security -i` cuts a longer line off
const STDIN_LIMIT: usize = 4096;

/// the user's name as the system knows it
#[cfg(unix)]
pub fn account() -> String {
    use nix::unistd::{User, getuid};
    let user = User::from_uid(getuid()).ok().flatten();
    user.map_or_else(|| "unknown".into(), |user| user.name)
}

#[cfg(not(unix))]
pub fn account() -> String {
    env::filled("USERNAME").unwrap_or_else(|| "unknown".into())
}

/// KYORA_SWITCH_NO_KEYCHAIN=1 keeps credentials in files only. A test run is refused outright: reaching
/// the real login keychain from one signs the developer out of their own CLI
pub fn supported() -> bool {
    cfg!(target_os = "macos")
        && env::var("KYORA_SWITCH_NO_KEYCHAIN").as_deref() != Some("1")
        && env::var("NODE_ENV").as_deref() != Some("test")
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    let hex = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    if !text.len().is_multiple_of(2) || !text.bytes().all(hex) {
        return None;
    }
    let pairs = (0..text.len()).step_by(2);
    pairs
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).ok())
        .collect()
}

/// an item's value, decoding the hex form `security` falls back to whenever it holds a byte that is not
/// plain ASCII. A JSON credential document is never all hex
pub fn read(service: &str, account: &str) -> Result<Option<String>> {
    let command = [
        "security",
        "find-generic-password",
        "-a",
        account,
        "-w",
        "-s",
        service,
    ];
    let result = run(&command, None, None);
    match result.code {
        44 => return Ok(None),
        0 => {}
        code => return Err(Error::new(format!("keychain read failed (exit {code})"))),
    }
    let value = result.stdout.trim();
    if value.is_empty() {
        return Ok(None);
    }
    Ok(Some(match unhex(value) {
        Some(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        None => value.into(),
    }))
}

pub fn delete(service: &str, account: &str) -> Result<()> {
    let command = [
        "security",
        "delete-generic-password",
        "-a",
        account,
        "-s",
        service,
    ];
    let result = run(&command, None, None);
    let missing = result.stderr.to_lowercase().contains("could not be found");
    if result.code == 0 || missing {
        return Ok(());
    }
    let said = result.stderr.trim();
    let why = if said.is_empty() {
        format!("exit {}", result.code)
    } else {
        said.into()
    };
    Err(Error::new(format!("keychain delete failed: {why}")))
}

fn hexed(secret: &str) -> String {
    let hex: String = secret.bytes().map(|byte| format!("{byte:02x}")).collect();
    format!("-X {hex}")
}

fn command(service: &str, account: &str, value: &str) -> String {
    format!("add-generic-password -U -a \"{account}\" -s \"{service}\" {value}\n")
}

/// whether a value is short enough for [`write`]
pub fn fits(secret: &str, service: &str, account: &str) -> bool {
    command(service, account, &hexed(secret)).len() <= STDIN_LIMIT
}

/// sends the value over stdin only, never as an argument
pub fn write(secret: &str, service: &str, account: &str) -> Result<()> {
    put(secret, service, account, &hexed(secret))
}

fn quotable(secret: &str) -> bool {
    let plain = |byte: u8| byte.is_ascii_graphic() && byte != b'"' && byte != b'\\';
    !secret.is_empty() && secret.bytes().all(plain)
}

/// whether [`write_ascii`] would take a value, so nothing is replaced that could not be put back
pub fn writable(secret: &str, service: &str, account: &str) -> bool {
    let command = command(service, account, &format!("-w \"{secret}\""));
    quotable(secret) && command.len() <= STDIN_LIMIT
}

/// [`write`], for a CLI that reads the item as plain text
pub fn write_ascii(secret: &str, service: &str, account: &str) -> Result<()> {
    if !quotable(secret) {
        return Err(Error::new("keychain value is not plain ASCII"));
    }
    put(secret, service, account, &format!("-w \"{secret}\""))
}

fn put(secret: &str, service: &str, account: &str, value: &str) -> Result<()> {
    let unquotable = |text: &str| text.contains(['"', '\\', '\r', '\n']);
    if unquotable(account) || unquotable(service) {
        return Err(Error::new(format!(
            "cannot quote keychain account \"{account}\" or service \"{service}\""
        )));
    }
    let command = command(service, account, value);
    if command.len() > STDIN_LIMIT {
        return Err(Error::new("too large for the keychain's stdin"));
    }
    let code = run(&["security", "-i"], Some(&command), None).code;
    if code != 0 {
        return Err(Error::new(format!("keychain write failed (exit {code})")));
    }
    let kept = read(service, account)?;
    if kept.as_deref().map(str::trim) != Some(secret.trim()) {
        return Err(Error::new("keychain write verification failed"));
    }
    Ok(())
}
