pub mod cache;
mod codex;
mod databases;
pub mod local;
mod logs;
pub mod prices;
pub mod report;

use crate::date;
use crate::json::{self, Value};
use std::ops::AddAssign;

/// the largest file or record read whole
pub const MAX_RECORD: u64 = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

impl Counts {
    pub fn total(&self) -> i64 {
        let cached = self.cache_read.saturating_add(self.cache_write);
        self.input
            .saturating_add(self.output)
            .saturating_add(cached)
    }

    fn of(
        input: Option<&Value>,
        output: Option<&Value>,
        read: Option<&Value>,
        write: Option<&Value>,
    ) -> Self {
        Self {
            input: count(input),
            output: count(output),
            cache_read: count(read),
            cache_write: count(write),
        }
    }

    /// for a log whose input includes the cached reads and writes
    fn without_cache(mut self) -> Self {
        self.input = (self.input - self.cache_read - self.cache_write).max(0);
        self
    }
}

impl AddAssign for Counts {
    fn add_assign(&mut self, other: Self) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
    }
}

/// a whole number JavaScript holds exactly, and not below zero
pub fn whole(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    let safe = number.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&number);
    safe.then_some(number as i64)
}

/// a token count, 0 for anything that is none
fn count(value: Option<&Value>) -> i64 {
    value.and_then(whole).unwrap_or(0)
}

/// a time in milliseconds, NaN for anything that is none: it compares as neither before nor after another
fn time(value: Option<&Value>) -> f64 {
    let at = match value {
        Some(Value::String(text)) => date::parse(text),
        value => value.and_then(Value::as_f64),
    };
    at.unwrap_or(f64::NAN)
}

/// a value inside a template string
fn word(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(text)) => text.clone(),
        Some(value) => json::compact(value),
    }
}

/// `toFixed`: a tie goes away from zero. Rust's goes to the even digit, which one more never carries
pub fn fixed(value: f64, digits: usize) -> String {
    let value = value + 0.0;
    let mut text = format!("{value:.digits$}");
    let exact = format!("{value:.*}", digits + 20);
    if exact.ends_with("50000000000000000000") && exact.starts_with(&text) {
        let even = text.pop().and_then(|digit| digit.to_digit(10));
        text.push_str(&even.map_or(0, |even| even + 1).to_string());
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_as_javascript_does() {
        for (value, digits, text) in [
            (1.25, 1, "1.3"),
            (1.75, 1, "1.8"),
            (1.15, 1, "1.1"),
            (999.95, 1, "1000.0"),
            (0.125, 2, "0.13"),
            (2.5, 0, "3"),
            (-2.5, 0, "-3"),
            (-0.0, 2, "0.00"),
            (74_722_268_564_263.62, 2, "74722268564263.63"),
            (-951_667_019_309_980.8, 1, "-951667019309980.8"),
            (999.5, 0, "1000"),
            (12.0, 2, "12.00"),
        ] {
            assert_eq!(fixed(value, digits), text);
        }
    }

    #[test]
    fn only_whole_numbers_count() {
        for (value, counted) in [
            (json::json!(5), 5),
            (json::json!(5.0), 5),
            (json::json!(5.5), 0),
            (json::json!(-1), 0),
            (json::json!("5"), 0),
            (json::json!(9_007_199_254_740_992_u64), 0),
        ] {
            assert_eq!(count(Some(&value)), counted, "{value}");
        }
    }
}
