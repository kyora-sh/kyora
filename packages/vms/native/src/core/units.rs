use super::output::{Error, Result};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as i64)
}

/// a string as JSON.stringify writes it, as messages quote what they were given
pub fn quoted(text: &str) -> String {
    serde_json::Value::from(text).to_string()
}

fn decimal(text: &str) -> Option<f64> {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let valid = match text.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(text),
    };
    valid.then(|| text.parse().ok()).flatten()
}

/// `8G`, `512M`, `1.5GiB`; a bare number is GiB, since nobody sizes a build VM in bytes
pub fn parse_size(text: &str, flag: &str) -> Result<f64> {
    let refused = || Error::failed(format!("{flag} {} is not a size like 8G or 512M", quoted(text)));
    let lower = text.trim().to_ascii_lowercase();
    let end = lower.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(lower.len());
    let number = decimal(&lower[..end]).ok_or_else(refused)?;
    let power = match lower[end..].trim_start() {
        "k" | "kb" | "kib" => 1,
        "m" | "mb" | "mib" => 2,
        "" | "b" | "ib" | "g" | "gb" | "gib" => 3,
        "t" | "tb" | "tib" => 4,
        _ => return Err(refused()),
    };
    let bytes = number * 1024f64.powi(power);
    if bytes > 0.0 { Ok(bytes) } else { Err(Error::failed(format!("{flag} must be more than zero"))) }
}

pub fn memory_mb(text: &str) -> Result<u64> {
    Ok((parse_size(text, "--memory")? / 1024f64.powi(2)).round() as u64)
}

pub fn disk_gb(text: &str) -> Result<u64> {
    Ok((parse_size(text, "--disk")? / 1024f64.powi(3)).ceil() as u64)
}

/// `90s`, `30m`, `1h30m`; a bare number is seconds. Whole seconds out, at least one
pub fn parse_seconds(text: &str, flag: &str) -> Result<u64> {
    let refused = || Error::failed(format!("{flag} {} is not a duration like 90s, 30m or 1h30m", quoted(text)));
    let trimmed = text.trim();
    let seconds = match decimal(trimmed) {
        Some(seconds) => seconds,
        None => {
            let mut rest = trimmed;
            let mut seconds = 0.0;
            while !rest.is_empty() {
                let end = rest.find(|c: char| !c.is_ascii_digit() && c != '.').ok_or_else(refused)?;
                let number = decimal(&rest[..end]).ok_or_else(refused)?;
                let (unit, scale) = [("ms", 0.001), ("s", 1.0), ("m", 60.0), ("h", 3600.0), ("d", 86400.0)]
                    .into_iter()
                    .find(|(unit, _)| rest[end..].starts_with(unit))
                    .ok_or_else(refused)?;
                seconds += number * scale;
                rest = &rest[end + unit.len()..];
            }
            if trimmed.is_empty() {
                return Err(refused());
            }
            seconds
        }
    };
    if seconds > 0.0 { Ok(seconds.ceil().max(1.0) as u64) } else { Err(Error::failed(format!("{flag} must be more than zero"))) }
}

pub fn positive_int(text: &str, flag: &str) -> Result<u64> {
    let value = text.trim().parse::<f64>().ok().filter(|value| value.fract() == 0.0 && *value > 0.0 && value.is_finite());
    value.map(|value| value as u64).ok_or_else(|| Error::failed(format!("{flag} must be a whole number above zero")))
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64 / 1024.0;
    let mut units = ["KB", "MB", "GB", "TB"].into_iter().peekable();
    let mut unit = units.next().unwrap_or_default();
    while (value * 10.0).round() / 10.0 >= 1024.0 && units.peek().is_some() {
        value /= 1024.0;
        unit = units.next().unwrap_or_default();
    }
    if value >= 99.95 { format!("{} {unit}", value.round()) } else { format!("{value:.1} {unit}") }
}

/// rounds once, up front, so a boundary never prints as 1000ms, 60.0s or 1m60s
pub fn format_ms(ms: f64) -> String {
    if ms.round() < 1000.0 {
        return format!("{}ms", ms.round());
    }
    let tenths = (ms / 100.0).round();
    if tenths < 600.0 {
        return format!("{:.1}s", tenths / 10.0);
    }
    let seconds = (ms / 1000.0).round() as u64;
    format!("{}m{:02}s", seconds / 60, seconds % 60)
}

pub fn format_duration(duration: Duration) -> String {
    format_ms(duration.as_secs_f64() * 1000.0)
}

/// an API timestamp in ms since the epoch
pub fn parse_time(iso: &str) -> Option<i64> {
    iso.parse::<jiff::Timestamp>().ok().map(|at| at.as_millisecond())
}

/// "in 52m" or "3m ago" for timestamps from the API
pub fn relative_time(iso: Option<&str>) -> String {
    let Some(at) = iso.and_then(parse_time) else { return "-".into() };
    let ms = at - now_ms();
    let minutes = (ms.unsigned_abs() as f64 / 60_000.0).round() as u64;
    let span = match (minutes / 60, minutes % 60) {
        (0, minutes) => format!("{minutes}m"),
        (hours, 0) => format!("{hours}h"),
        (hours, minutes) => format!("{hours}h{minutes}m"),
    };
    if ms >= 0 { format!("in {span}") } else { format!("{span} ago") }
}
