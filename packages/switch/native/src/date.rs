use jiff::Timestamp;
use jiff::civil::{Date, DateTime};
use jiff::fmt::rfc2822;
use jiff::tz::TimeZone;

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
    use super::parse;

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
