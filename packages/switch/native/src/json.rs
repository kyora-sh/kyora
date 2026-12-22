use serde::Serialize;
use serde_json::ser::{Formatter, PrettyFormatter};
use std::io::{self, Write};

pub use serde_json::{Map, Value, json};

pub type Object = Map<String, Value>;

/// where half of a surrogate pair, which JSON can escape and a Rust string can't hold, is kept until it is written again
const HALVES: u32 = 0x10_0000;

/// `JSON.parse`: a string cut inside an emoji is no reason to refuse a whole document
pub fn parse(text: &str) -> Option<Value> {
    match serde_json::from_str(text) {
        Ok(value) => Some(value),
        Err(_) if text.contains("\\u") => serde_json::from_str(&keep_halves(text)).ok(),
        Err(_) => None,
    }
}

/// the document as an object; an array counts as an empty one, as nothing is ever looked up in it
pub fn parse_object(text: &str) -> Option<Object> {
    match parse(text)? {
        Value::Object(object) => Some(object),
        Value::Array(_) => Some(Object::new()),
        _ => None,
    }
}

fn keep_halves(text: &str) -> String {
    let unit = |at: usize| {
        let digits = text.get(at..at + 6)?.strip_prefix("\\u")?;
        u32::from_str_radix(digits, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while let Some(found) = text[at..].find('\\') {
        let escape = at + found;
        out.push_str(&text[at..escape]);
        let low = |at| unit(at).is_some_and(|unit| (0xdc00..0xe000).contains(&unit));
        let length = match unit(escape) {
            Some(0xd800..0xdc00) if low(escape + 6) => 12,
            Some(half @ 0xd800..0xe000) => {
                out.extend(char::from_u32(HALVES + half));
                at = escape + 6;
                continue;
            }
            Some(_) => 6,
            None => 1 + text[escape + 1..].chars().next().map_or(0, char::len_utf8),
        };
        out.push_str(&text[escape..escape + length]);
        at = escape + length;
    }
    out.push_str(&text[at..]);
    out
}

/// a number as JavaScript prints it
pub fn number(value: f64) -> String {
    if value == 0.0 || !value.is_finite() {
        return if value == 0.0 { "0" } else { "null" }.into();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let shortest = format!("{:e}", value.abs());
    let (mantissa, exponent) = shortest.split_once('e').unwrap_or((&shortest, "0"));
    let digits = mantissa.replace('.', "");
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let count = digits.len() as i32;
    let text = if (count..=21).contains(&point) {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if (1..=21).contains(&point) {
        let (whole, rest) = digits.split_at(point as usize);
        format!("{whole}.{rest}")
    } else if (-5..=0).contains(&point) {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let (first, rest) = digits.split_at(1);
        let dot = if rest.is_empty() { "" } else { "." };
        let plus = if point > 0 { "+" } else { "" };
        format!("{first}{dot}{rest}e{plus}{}", point - 1)
    };
    format!("{sign}{text}")
}

struct Script<F>(F);

impl<F: Formatter> Formatter for Script<F> {
    fn write_f64<W: ?Sized + Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        writer.write_all(number(value).as_bytes())
    }

    fn write_string_fragment<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        fragment: &str,
    ) -> io::Result<()> {
        let half = |c: char| (HALVES + 0xd800..HALVES + 0xe000).contains(&(c as u32));
        let mut rest = fragment;
        while let Some(at) = rest.find(half) {
            writer.write_all(&rest.as_bytes()[..at])?;
            let kept = rest[at..].chars().next().unwrap_or_default();
            write!(writer, "\\u{:04x}", kept as u32 - HALVES)?;
            rest = &rest[at + kept.len_utf8()..];
        }
        writer.write_all(rest.as_bytes())
    }

    fn begin_array<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.0.begin_array(writer)
    }

    fn end_array<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.0.end_array(writer)
    }

    fn begin_array_value<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> io::Result<()> {
        self.0.begin_array_value(writer, first)
    }

    fn end_array_value<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.0.end_array_value(writer)
    }

    fn begin_object<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.0.begin_object(writer)
    }

    fn end_object<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.0.end_object(writer)
    }

    fn begin_object_key<W: ?Sized + Write>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> io::Result<()> {
        self.0.begin_object_key(writer, first)
    }

    fn begin_object_value<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.0.begin_object_value(writer)
    }

    fn end_object_value<W: ?Sized + Write>(&mut self, writer: &mut W) -> io::Result<()> {
        self.0.end_object_value(writer)
    }
}

fn write(value: &impl Serialize, formatter: impl Formatter) -> String {
    let mut out = Vec::new();
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, Script(formatter));
    let _ = value.serialize(&mut serializer);
    String::from_utf8_lossy(&out).into_owned()
}

/// `JSON.stringify(value)`
pub fn compact(value: &impl Serialize) -> String {
    write(value, serde_json::ser::CompactFormatter)
}

/// `JSON.stringify(value, null, 2)`
pub fn pretty(value: &impl Serialize) -> String {
    write(value, PrettyFormatter::new())
}

/// a string that is there and not empty
pub fn text(value: Option<&Value>) -> Option<&str> {
    filled(value?.as_str())
}

pub fn filled(text: Option<&str>) -> Option<&str> {
    text.filter(|text| !text.is_empty())
}

/// one object from fields that may be missing, which are left out
pub fn object<const N: usize>(fields: [(&str, Option<Value>); N]) -> Object {
    fields
        .into_iter()
        .filter_map(|(key, value)| Some((key.to_owned(), value?)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_as_in_javascript() {
        for (value, text) in [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-1.5, "-1.5"),
            (100.0, "100"),
            (1_766_390_000_000.0, "1766390000000"),
            (0.1, "0.1"),
            (0.000001, "0.000001"),
            (0.0000001, "1e-7"),
            (1.25e-9, "1.25e-9"),
            (1e21, "1e+21"),
            (123e18, "123000000000000000000"),
            (1.5e300, "1.5e+300"),
            (f64::NAN, "null"),
        ] {
            assert_eq!(number(value), text);
        }
    }

    #[test]
    fn documents_keep_their_order_numbers_and_halves() {
        for text in [
            r#"{"b":1,"a":[1.5,true,null,"x\n\"é"],"c":{}}"#,
            r#"{"cut":"abc\ud83d","low":"\ude00","pair":"😀","slash":"\\ud83d"}"#,
        ] {
            assert_eq!(compact(&parse(text).unwrap()), text);
        }
        assert_eq!(
            compact(&parse(r#"["\ud83d\ude00", 2.0]"#).unwrap()),
            r#"["😀",2]"#
        );
        assert_eq!(
            compact(&parse(r#"["\ud83d", "\ud83d\ude00"]"#).unwrap()),
            r#"["\ud83d","😀"]"#
        );
        assert_eq!(parse("{broken"), None);
        assert_eq!(parse(r#"{"\u":1}"#), None);
        assert_eq!(
            pretty(&json!({"a": [], "b": {"c": 1}})),
            "{\n  \"a\": [],\n  \"b\": {\n    \"c\": 1\n  }\n}"
        );
    }
}
