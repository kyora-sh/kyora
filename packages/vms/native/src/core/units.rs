use super::output::{Error, Result};
use kyora_switch::json::stringify;
use serde_json::Value;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as i64)
}

/// a string as JSON.stringify writes it, as messages quote what they were given
pub fn quoted(text: &str) -> String {
    Value::from(text).to_string()
}

/// a value as JavaScript puts it into a string
pub fn plain(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        value => stringify(value, 0),
    }
}

/// base64 as Buffer.from takes it: in either alphabet, over at the first `=`, and with every other character skipped
pub fn base64_decoded(text: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(text.len() / 4 * 3 + 2);
    let (mut held, mut bits) = (0_u32, 0);
    for byte in text.bytes().take_while(|byte| *byte != b'=') {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => continue,
        };
        held = (held << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((held >> bits) as u8);
        }
    }
    bytes
}

/// JavaScript's Number(): blank is 0, anything that is no number is NaN
pub fn js_number(text: &str) -> f64 {
    let text = text.trim();
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = text.to_ascii_lowercase().strip_prefix(prefix) {
            let digits = Some(digits).filter(|digits| !digits.starts_with('+'));
            return digits
                .and_then(|digits| u64::from_str_radix(digits, radix).ok())
                .map_or(f64::NAN, |value| value as f64);
        }
    }
    if text.contains(|c: char| c.is_ascii_alphabetic() && !matches!(c, 'e' | 'E')) {
        f64::NAN
    } else {
        text.parse().unwrap_or(f64::NAN)
    }
}

/// a number for a JSON document, a whole one as an integer; as text it is `kyora_switch::json::number`'s
pub fn json_number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 {
        (value as i64).into()
    } else {
        value.into()
    }
}

/// JavaScript's toFixed: an exact half goes away from zero where Rust takes the even digit, and zero has no sign
pub fn fixed(value: f64, digits: i32) -> String {
    let (size, places) = (value.abs(), digits as usize);
    let mut text = format!("{size:.places$}");
    // with a power of two the product is exact, and so is a half with one more digit
    let is_whole = (size * 2f64.powi(digits + 1)).fract() == 0.0;
    let more = format!("{size:.*}", places + 1);
    if is_whole && more.ends_with('5') && more.starts_with(&text) {
        // it went down, to an even digit
        let last = text.pop().and_then(|last| last.to_digit(10));
        text += &(last.unwrap_or_default() + 1).to_string();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    format!("{sign}{text}")
}

/// a century: longer than anything waits, and short enough to add to a clock
pub const LONGEST: Duration = Duration::from_secs(36_525 * 86_400);

/// a duration of `name` ms from the environment, for tests and odd networks
pub fn env_ms(name: &str) -> Option<Duration> {
    positive_ms(js_number(&super::config::env(name)?))
}

fn positive_ms(value: f64) -> Option<Duration> {
    let duration = || Duration::try_from_secs_f64(value / 1000.0).unwrap_or(LONGEST);
    (value.is_finite() && value > 0.0).then(|| duration().min(LONGEST))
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
    let refused = || {
        Error::failed(format!(
            "{flag} {} is not a size like 8G or 512M",
            quoted(text)
        ))
    };
    let lower = text.trim().to_ascii_lowercase();
    let end = lower
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(lower.len());
    let number = decimal(&lower[..end]).ok_or_else(refused)?;
    let power = match lower[end..].trim_start() {
        "k" | "kb" | "kib" => 1,
        "m" | "mb" | "mib" => 2,
        "" | "b" | "ib" | "g" | "gb" | "gib" => 3,
        "t" | "tb" | "tib" => 4,
        _ => return Err(refused()),
    };
    let bytes = number * 1024f64.powi(power);
    if bytes > 0.0 {
        Ok(bytes)
    } else {
        Err(Error::failed(format!("{flag} must be more than zero")))
    }
}

pub fn memory_mb(text: &str) -> Result<u64> {
    Ok((parse_size(text, "--memory")? / 1024f64.powi(2)).round() as u64)
}

pub fn disk_gb(text: &str) -> Result<u64> {
    Ok((parse_size(text, "--disk")? / 1024f64.powi(3)).ceil() as u64)
}

/// `90s`, `30m`, `1h30m`; a bare number is seconds. Whole seconds out, at least one
pub fn parse_seconds(text: &str, flag: &str) -> Result<u64> {
    let refused = || {
        Error::failed(format!(
            "{flag} {} is not a duration like 90s, 30m or 1h30m",
            quoted(text)
        ))
    };
    let trimmed = text.trim();
    let seconds = match decimal(trimmed) {
        Some(seconds) => seconds,
        None => {
            let mut rest = trimmed;
            let mut seconds = 0.0;
            while !rest.is_empty() {
                let end = rest
                    .find(|c: char| !c.is_ascii_digit() && c != '.')
                    .ok_or_else(refused)?;
                let number = decimal(&rest[..end]).ok_or_else(refused)?;
                let (unit, scale) = [
                    ("ms", 0.001),
                    ("s", 1.0),
                    ("m", 60.0),
                    ("h", 3600.0),
                    ("d", 86400.0),
                ]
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
    if seconds > 0.0 {
        Ok(seconds.ceil().max(1.0) as u64)
    } else {
        Err(Error::failed(format!("{flag} must be more than zero")))
    }
}

pub fn positive_int(text: &str, flag: &str) -> Result<u64> {
    let value = js_number(text);
    if value.fract() == 0.0 && value > 0.0 {
        Ok(value as u64)
    } else {
        Err(Error::failed(format!(
            "{flag} must be a whole number above zero"
        )))
    }
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64 / 1024.0;
    let mut units = ["KB", "MB", "GB", "TB"].into_iter().peekable();
    let mut unit = units.next().unwrap_or_default();
    while js_number(&fixed(value, 1)) >= 1024.0 && units.peek().is_some() {
        value /= 1024.0;
        unit = units.next().unwrap_or_default();
    }
    if value >= 99.95 {
        format!("{} {unit}", value.round())
    } else {
        format!("{} {unit}", fixed(value, 1))
    }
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

/// an API timestamp in ms since the epoch; a date alone is its midnight in UTC
pub fn parse_time(iso: &str) -> Option<i64> {
    iso.parse::<jiff::Timestamp>()
        .or_else(|_| format!("{iso}T00:00:00Z").parse())
        .ok()
        .map(|at| at.as_millisecond())
}

/// "in 52m" or "3m ago" for timestamps from the API
pub fn relative_time(iso: Option<&str>) -> String {
    let Some(at) = iso.and_then(parse_time) else {
        return "-".into();
    };
    let ms = at - now_ms();
    let minutes = (ms.unsigned_abs() as f64 / 60_000.0).round() as u64;
    let span = match (minutes / 60, minutes % 60) {
        (0, minutes) => format!("{minutes}m"),
        (hours, 0) => format!("{hours}h"),
        (hours, minutes) => format!("{hours}h{minutes}m"),
    };
    if ms >= 0 {
        format!("in {span}")
    } else {
        format!("{span} ago")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_is_read_as_buffer_from_reads_it() {
        for (text, bytes) in [
            ("aGVsbG8=", &b"hello"[..]),
            ("aGVsbG8", b"hello"),
            ("aGk===", b"hi"),
            ("aGVs\r\nbG 8=\n", b"hello"),
            ("a*GVs\u{e9}bG8=", b"hello"),
            ("+/-_", b"\xfb\xff\xbf"),
            ("-_+/", b"\xfb\xff\xbf"),
            ("aGk=aGk=", b"hi"),
            ("aG=k", b"h"),
            ("aGl=", b"hi"),
            ("aGVsb", b"hel"),
            ("a", b""),
            ("", b""),
        ] {
            assert_eq!(base64_decoded(text), bytes, "{text:?}");
        }
    }

    #[test]
    fn durations_from_the_environment_never_overflow_a_clock() {
        assert_eq!(positive_ms(1500.5), Some(Duration::from_micros(1_500_500)));
        for ms in [1e16, 1e22, 1e30, f64::MAX] {
            let duration = positive_ms(ms).unwrap();
            assert_eq!(duration, LONGEST);
            assert!(
                std::time::Instant::now()
                    .checked_add(duration * 3)
                    .is_some()
            );
        }
        for ms in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(positive_ms(ms), None);
        }
    }

    #[test]
    fn sizes_and_durations_read_as_the_typescript_cli_reads_them() {
        for (text, mb) in [
            ("8G", 8192),
            ("8", 8192),
            ("512M", 512),
            ("1.5GiB", 1536),
            ("1 t", 1 << 20),
            ("2048kb", 2),
        ] {
            assert_eq!(memory_mb(text).unwrap(), mb, "{text}");
        }
        assert_eq!(disk_gb("1500M").unwrap(), 2);
        assert_eq!(
            memory_mb("lots").unwrap_err().to_string(),
            "--memory \"lots\" is not a size like 8G or 512M"
        );
        assert_eq!(
            disk_gb("0").unwrap_err().to_string(),
            "--disk must be more than zero"
        );
        for (text, seconds) in [
            ("90s", 90),
            ("30m", 1800),
            ("1h30m", 5400),
            ("45", 45),
            ("200ms", 1),
            ("1.5h", 5400),
            ("2d", 172_800),
        ] {
            assert_eq!(parse_seconds(text, "--ttl").unwrap(), seconds, "{text}");
        }
        for text in ["", "h", "10x", "1h 30m", "1..5h"] {
            assert!(parse_seconds(text, "--ttl").is_err(), "{text}");
        }
    }

    #[test]
    fn a_servers_number_reads_as_javascript_prints_it() {
        for (json, text) in [
            ("2.0", "2"),
            ("1.5", "1.5"),
            ("-0.0", "0"),
            ("1e16", "10000000000000000"),
            ("0.0000001", "1e-7"),
            ("1797936261978.40625", "1797936261978.4062"),
            ("9007199254740993", "9007199254740992"),
            ("\"2.0\"", "2.0"),
            ("null", "null"),
        ] {
            assert_eq!(plain(&serde_json::from_str(json).unwrap()), text, "{json}");
        }
    }

    #[test]
    fn numbers_print_as_javascript_prints_them() {
        for (bytes, text) in [
            (1023, "1023 B"),
            (1280, "1.3 KB"),
            (1_048_550, "1.0 MB"),
            (104_857_600, "100 MB"),
            (1_572_864, "1.5 MB"),
        ] {
            assert_eq!(format_bytes(bytes), text);
        }
        for (ms, text) in [
            (999.0, "999ms"),
            (999.6, "1.0s"),
            (59_940.0, "59.9s"),
            (59_960.0, "1m00s"),
            (3_661_000.0, "61m01s"),
        ] {
            assert_eq!(format_ms(ms), text);
        }
        for (value, digits, text) in [
            (0.125, 2, "0.13"),
            (0.25, 1, "0.3"),
            (0.5, 0, "1"),
            (2.5, 0, "3"),
            (-0.125, 2, "-0.13"),
            (-0.01, 1, "-0.0"),
            (-0.0, 1, "0.0"),
            (10.5, 0, "11"),
            (9.5, 0, "10"),
            (2f64.powi(39) + 0.03125, 4, "549755813888.0313"),
            (2f64.powi(49) + 0.25, 1, "562949953421312.3"),
            (1.005, 2, "1.00"),
            (1.45, 1, "1.4"),
            (2.25, 1, "2.3"),
            (12.0, 2, "12.00"),
        ] {
            assert_eq!(fixed(value, digits), text);
        }
    }
}
