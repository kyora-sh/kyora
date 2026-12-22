use crate::error::{Error, Result};
use jiff::Timestamp;
use jiff::civil::{Date, DateTime, Time};
use jiff::fmt::rfc2822;
use jiff::tz::TimeZone;
use regex_lite::Regex;
use std::sync::LazyLock;

pub const EPOCH: DateTime = DateTime::constant(1970, 1, 1, 0, 0, 0, 0);

/// milliseconds since 1970 when a clock in UTC shows this
fn utc(at: DateTime) -> f64 {
    at.duration_since(EPOCH).as_millis() as f64
}

static ISO: LazyLock<Regex> = LazyLock::new(|| {
    let time = r"(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?";
    let iso = format!(r"(?i)^(\d{{4}})-(\d{{2}})-(\d{{2}}){time}(Z|[+-]\d{{2}}:?\d{{2}})?$");
    Regex::new(&iso).expect("a valid pattern")
});

/// an ISO 8601 time, or `now`: with an offset (or Z) as it says, without one in this machine's local time, a date alone
/// at its local midnight
pub fn parse_time(value: &str, now: f64) -> Result<f64> {
    let text = value.trim();
    if text.eq_ignore_ascii_case("now") {
        return Ok(now);
    }
    let found = ISO.captures(text).ok_or_else(|| {
        Error::new(format!(
            "\"{value}\" is not an ISO 8601 time (like 2026-12-03T08:00:00+02:00) or now"
        ))
    })?;
    let part = |at: usize| found.get(at).map_or("", |part| part.as_str());
    let number = |at: usize| part(at).parse::<i16>().unwrap_or(0);
    let small = |at: usize| number(at) as i8;
    let millis: i32 = format!("{:0<3.3}", part(7)).parse().unwrap_or(0);
    // Date.UTC reads a year before 100 as one after 1900
    let day = Date::new(number(1), small(2), small(3)).ok();
    let day = day.filter(|day| day.year() >= 100);
    let clock = Time::new(small(4), small(5), small(6), millis * 1_000_000).ok();
    let (Some(day), Some(clock)) = (day, clock) else {
        return Err(Error::new(format!(
            "\"{value}\" names a time that does not exist"
        )));
    };
    let at = day.to_datetime(clock);
    let zone = part(8);
    if zone.is_empty() {
        let local = at.to_zoned(TimeZone::system());
        return Ok(local.map_or(utc(at), |local| local.timestamp().as_millisecond() as f64));
    }
    if zone.eq_ignore_ascii_case("z") {
        return Ok(utc(at));
    }
    let [hours, minutes] =
        [&zone[1..3], &zone[zone.len() - 2..]].map(|part| part.parse().unwrap_or(99.0));
    if hours > 23.0 || minutes > 59.0 {
        return Err(Error::new(format!(
            "\"{value}\" has an offset that does not exist"
        )));
    }
    let offset = (hours * 60.0 + minutes) * 60_000.0;
    Ok(utc(at)
        + if zone.starts_with('-') {
            offset
        } else {
            -offset
        })
}

/// `Date.parse` for the forms vendors send, in milliseconds since 1970: ISO 8601 (a date alone is UTC, a
/// time without an offset local) and an HTTP date
pub fn parse(text: &str) -> Option<f64> {
    let text = text.trim();
    let local = |at: DateTime| Some(at.to_zoned(TimeZone::system()).ok()?.timestamp());
    let midnight = |day: Date| Some(day.to_zoned(TimeZone::UTC).ok()?.timestamp());
    let at = if let Ok(at) = text.parse::<Timestamp>() {
        at
    } else if text.len() == 10 {
        midnight(text.parse().ok()?)?
    } else if let Ok(at) = text.parse::<DateTime>() {
        local(at)?
    } else {
        // a weekday that is not the date's is no reason to refuse it
        let http = rfc2822::DateTimeParser::new().relaxed_weekday(true);
        http.parse_timestamp(text).ok()?
    };
    Some(at.as_millisecond() as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_edge_is_checked_field_by_field() {
        for (text, at) in [
            ("2026-01-02T03:04:05.6789Z", Some(1_767_323_045_678.0)),
            ("2026-01-02 05:04+0200", Some(1_767_323_040_000.0)),
            ("9999-12-31T23:59:59-23:59", Some(253_402_387_139_000.0)),
            ("now", Some(5.0)),
            ("2026-02-29Z", None),
            ("2026-01-02T24:00Z", None),
            ("2026-01-02T03:04+24:00", None),
            ("0050-01-02Z", None),
            ("2026-1-2", None),
        ] {
            assert_eq!(parse_time(text, 5.0).ok(), at, "{text}");
        }
    }

    #[test]
    fn reads_what_vendors_send() {
        for (text, at) in [
            ("2026-01-02T03:04:05Z", Some(1_767_323_045_000.0)),
            (
                "2026-01-02T03:04:05.678901234+02:00",
                Some(1_767_315_845_678.0),
            ),
            ("2026-01-02", Some(1_767_312_000_000.0)),
            ("Fri, 02 Jan 2026 03:04:05 GMT", Some(1_767_323_045_000.0)),
            ("Thu, 02 Jan 2026 03:04:05 GMT", Some(1_767_323_045_000.0)),
            ("soon", None),
            ("", None),
        ] {
            assert_eq!(parse(text), at, "{text}");
        }
    }
}
