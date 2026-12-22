use crate::date;
use crate::env;
use crate::json::{self, Object};
use crate::types::Snapshot;
use reqwest::blocking::{Client, RequestBuilder, Response};
use reqwest::header::RETRY_AFTER;
use reqwest::redirect::Policy;
use std::sync::LazyLock;

/// follows redirects, as a token request does
pub static FOLLOWING: LazyLock<Client> = LazyLock::new(Client::new);
/// takes a redirect as an answer: a login's token goes to the vendor's own address alone
pub static DIRECT: LazyLock<Client> = LazyLock::new(|| {
    let built = Client::builder().redirect(Policy::none()).build();
    built.unwrap_or_default()
});
/// fails at a redirect, as at a server it can't reach
pub static UNMOVED: LazyLock<Client> = LazyLock::new(|| {
    let moved = Policy::custom(|attempt| attempt.error("redirected"));
    let built = Client::builder().redirect(moved).build();
    built.unwrap_or_default()
});

pub fn duration(ms: f64) -> String {
    let minutes = (ms / 60_000.0 + 0.5).floor().max(1.0) as u64;
    let hours = minutes / 60;
    match (hours, minutes % 60) {
        (0, _) => format!("{minutes}m"),
        (1..24, 0) => format!("{hours}h"),
        (1..24, rest) => format!("{hours}h {rest}m"),
        _ => format!("{}d", (hours as f64 / 24.0 + 0.5).floor()),
    }
}

pub const REFRESH_TOKEN_SPENT: &str =
    "the stored refresh token was already used or revoked: log in again and save";

/// a renewed login; `already_live` when the CLI wrote it live itself
pub struct Renewed {
    pub snapshot: Snapshot,
    pub already_live: bool,
}

/// a renewed login, or why there is none, in plain words that never carry a secret
pub type Renewal = Result<Renewed, String>;

/// how long a Retry-After header asks to wait, in seconds or as a date, as plain words
fn retry_after(header: Option<&str>) -> String {
    let header = header.unwrap_or_default().trim();
    let digits = !header.is_empty() && header.bytes().all(|byte| byte.is_ascii_digit());
    let wait = if digits {
        let ms = header.parse::<f64>().ok().map(|seconds| seconds * 1000.0);
        ms.filter(|ms| ms.is_finite())
    } else {
        date::parse(header).map(|at| at - env::now())
    };
    match wait {
        Some(ms) if ms < 60_000.0 => format!("{}s", (ms / 1000.0).ceil().max(1.0)),
        Some(ms) => duration(ms),
        None => "later".into(),
    }
}

/// the OAuth `error` code of a refused token request, only when it is one: never the body itself
fn error_code(response: Response) -> Option<String> {
    let body = json::parse_object(&response.text().ok()?)?;
    let code = body.get("error")?.as_str()?;
    let plain = code.len() <= 64
        && code.starts_with(|first: char| first.is_ascii_alphabetic())
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte));
    plain.then(|| code.to_owned())
}

pub fn refusal(response: Response) -> String {
    let status = response.status().as_u16();
    if status == 429 {
        let header = response.headers().get(RETRY_AFTER);
        let wait = retry_after(header.and_then(|value| value.to_str().ok()));
        return format!("rate limited, try again in {wait}");
    }
    if status >= 500 {
        return format!("server error (HTTP {status}), try again later");
    }
    match error_code(response) {
        Some(code) if code == "invalid_grant" => REFRESH_TOKEN_SPENT.into(),
        Some(code) => format!("the token server refused it (HTTP {status}, {code})"),
        None => format!("the token server refused it (HTTP {status})"),
    }
}

pub fn network_failure(error: &reqwest::Error) -> String {
    let why = if error.is_timeout() {
        "the token server did not answer in time"
    } else {
        "could not reach the token server"
    };
    format!("network error: {why}")
}

/// a token request: its JSON answer, or why there was none
pub fn token_request(request: RequestBuilder) -> Result<Object, String> {
    let response = request.send().map_err(|error| network_failure(&error))?;
    if !response.status().is_success() {
        return Err(refusal(response));
    }
    let answer = response.text().ok().and_then(|text| json::parse(&text));
    match answer {
        Some(json::Value::Object(data)) => Ok(data),
        _ => Err("the token server sent an unreadable answer".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations_round_as_in_javascript() {
        for (ms, text) in [
            (0.0, "1m"),
            (89_999.0, "1m"),
            (90_000.0, "2m"),
            (3_600_000.0, "1h"),
            (5_400_000.0, "1h 30m"),
            (86_340_000.0, "23h 59m"),
            (86_400_000.0, "1d"),
            (129_600_000.0, "2d"),
        ] {
            assert_eq!(duration(ms), text);
        }
    }

    #[test]
    fn a_wait_is_seconds_a_date_or_later() {
        assert_eq!(retry_after(Some("0")), "1s");
        assert_eq!(retry_after(Some(" 59 ")), "59s");
        assert_eq!(retry_after(Some("120")), "2m");
        for header in [None, Some(""), Some("soon")] {
            assert_eq!(retry_after(header), "later");
        }
    }
}
