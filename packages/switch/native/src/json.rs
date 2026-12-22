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

/// the integers JavaScript holds exactly
const EXACT: u64 = 1 << 53;

/// a number as JavaScript prints it. The digits are serde_json's: of two equally short and equally close
/// spellings it takes the even one, as JavaScript does, where Rust's own formatting takes the larger
pub fn number(value: f64) -> String {
    if value == 0.0 || !value.is_finite() {
        return if value == 0.0 { "0" } else { "null" }.into();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let shortest = serde_json::to_string(&value.abs()).unwrap_or_default();
    let (mantissa, exponent) = shortest.split_once('e').unwrap_or((&shortest, "0"));
    let (whole, rest) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let padded = format!("{whole}{rest}");
    let digits = padded.trim_start_matches('0');
    let zeros = padded.len() - digits.len();
    let point = exponent.parse::<i32>().unwrap_or(0) + whole.len() as i32 - zeros as i32;
    let digits = digits.trim_end_matches('0');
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

    fn write_u64<W: ?Sized + Write>(&mut self, writer: &mut W, value: u64) -> io::Result<()> {
        if value > EXACT {
            return self.write_f64(writer, value as f64);
        }
        self.0.write_u64(writer, value)
    }

    fn write_i64<W: ?Sized + Write>(&mut self, writer: &mut W, value: i64) -> io::Result<()> {
        if value.unsigned_abs() > EXACT {
            return self.write_f64(writer, value as f64);
        }
        self.0.write_i64(writer, value)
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

    /// what `JSON.stringify(JSON.parse(text))` gives in Node.js, Bun and Deno alike
    #[test]
    fn numbers_are_read_and_written_as_in_javascript() {
        for (text, printed) in [
            ("1797936261978.40625", "1797936261978.4062"),
            ("1797936261978.4062", "1797936261978.4062"),
            ("1797936261978.4063", "1797936261978.4062"),
            ("1797936261978.4064", "1797936261978.4065"),
            ("1797936261978.46875", "1797936261978.4688"),
            ("1797936261978.53125", "1797936261978.5312"),
            ("1797936261978.59375", "1797936261978.5938"),
            ("1797936261978.65625", "1797936261978.6562"),
            ("1797936261978.03125", "1797936261978.0312"),
            ("1797936261978.15625", "1797936261978.1562"),
            ("1099511627776.03125", "1099511627776.0312"),
            ("2199023255551.96875", "2199023255551.9688"),
            ("5e-324", "5e-324"),
            ("4.35", "4.35"),
            ("0.30000000000000004", "0.30000000000000004"),
            ("123456789012345680", "123456789012345680"),
            ("9007199254740993", "9007199254740992"),
            ("-9007199254740993", "-9007199254740992"),
            ("12345678901234567890", "12345678901234567000"),
            ("36893488147419103232", "36893488147419103000"),
            ("1e16", "10000000000000000"),
            ("1e20", "100000000000000000000"),
            ("123e18", "123000000000000000000"),
            ("1e21", "1e+21"),
            ("1.5e300", "1.5e+300"),
            ("0.000001", "0.000001"),
            ("0.0000001", "1e-7"),
            ("1.25e-9", "1.25e-9"),
            ("-0", "0"),
            ("-0.5", "-0.5"),
            ("2.50", "2.5"),
            ("100.0", "100"),
            ("2251799813685248.5", "2251799813685248.5"),
            ("2251799813685249.5", "2251799813685249.5"),
            ("4503599627370497.5", "4503599627370498"),
            ("1125899906842624.125", "1125899906842624"),
            ("1125899906842624.375", "1125899906842624.5"),
            ("9.5367431640625e-7", "9.5367431640625e-7"),
            ("8.41e21", "8.41e+21"),
            ("2.98023223876953125e-8", "2.9802322387695312e-8"),
            ("1.7976931348623157e308", "1.7976931348623157e+308"),
            ("2.2250738585072014e-308", "2.2250738585072014e-308"),
        ] {
            assert_eq!(compact(&parse(text).unwrap()), printed, "{text}");
        }
        assert_eq!(number(1_797_936_261_978.406_2), "1797936261978.4062");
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
