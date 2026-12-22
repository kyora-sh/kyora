use serde::Serialize;
use serde::de::DeserializeOwned;
use std::borrow::Cow;
use std::iter::repeat_n;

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

/// [`parse`] into any type, with the error of what is no JSON
pub fn read<T: DeserializeOwned>(text: &[u8]) -> serde_json::Result<T> {
    serde_json::from_slice(text).or_else(|error| {
        let value = parse(&String::from_utf8_lossy(text));
        value
            .and_then(|value| serde_json::from_value(value).ok())
            .ok_or(error)
    })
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

/// a key JavaScript takes for an array index, which its objects list first and in order
pub fn index(key: &str) -> Option<u32> {
    let index: u32 = key.parse().ok()?;
    (index < u32::MAX && index.to_string() == key).then_some(index)
}

/// `JSON.stringify(value, null, indent)`
pub fn stringify(value: &impl Serialize, indent: usize) -> String {
    let mut out = String::new();
    let value = serde_json::to_value(value).unwrap_or_default();
    write(&mut out, &value, indent, 0);
    out
}

fn write(out: &mut String, value: &Value, indent: usize, depth: usize) {
    let line = |out: &mut String, depth: usize| {
        if indent > 0 {
            out.push('\n');
            out.extend(repeat_n(' ', indent * depth));
        }
    };
    let next = |out: &mut String, at: usize| {
        if at > 0 {
            out.push(',');
        }
        line(out, depth + 1);
    };
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (at, item) in items.iter().enumerate() {
                next(out, at);
                write(out, item, indent, depth + 1);
            }
            line(out, depth);
            out.push(']');
        }
        Value::Object(entries) if !entries.is_empty() => {
            let mut entries: Vec<(&String, &Value)> = entries.iter().collect();
            entries.sort_by_key(|(key, _)| index(key).map_or((1, 0), |at| (0, at)));
            out.push('{');
            for (at, (key, value)) in entries.into_iter().enumerate() {
                next(out, at);
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push_str(if indent > 0 { ": " } else { ":" });
                write(out, value, indent, depth + 1);
            }
            line(out, depth);
            out.push('}');
        }
        Value::Number(given) => match given.as_i64() {
            Some(whole) if whole.unsigned_abs() <= EXACT => out.push_str(&whole.to_string()),
            _ => out.push_str(&number(given.as_f64().unwrap_or(f64::NAN))),
        },
        value => out.push_str(&value.to_string()),
    }
}

fn is_half(c: char) -> bool {
    (HALVES + 0xd800..HALVES + 0xe000).contains(&(c as u32))
}

/// text as JavaScript writes it out: a half [`parse`] kept becomes the replacement character
pub fn lossy(text: &str) -> Cow<'_, str> {
    if text.contains(is_half) {
        text.replace(is_half, "\u{fffd}").into()
    } else {
        text.into()
    }
}

/// the halves [`parse`] kept, as the escapes they were
fn escape_halves(text: String) -> String {
    if !text.contains(is_half) {
        return text;
    }
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if is_half(c) {
            out.push_str(&format!("\\u{:04x}", c as u32 - HALVES));
        } else {
            out.push(c);
        }
    }
    out
}

/// `JSON.stringify(value)`
pub fn compact(value: &impl Serialize) -> String {
    escape_halves(stringify(value, 0))
}

/// `JSON.stringify(value, null, 2)`
pub fn pretty(value: &impl Serialize) -> String {
    escape_halves(stringify(value, 2))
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
            ("9000000000000000.0", "9000000000000000"),
            ("9007199254740992.0", "9007199254740992"),
            ("9223372036854775808", "9223372036854776000"),
            ("1.5e16", "15000000000000000"),
            ("0.00001", "0.00001"),
            ("0.0000015", "0.0000015"),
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

    /// what `JSON.stringify(JSON.parse(text))` gives in Node.js, Bun and Deno alike
    #[test]
    fn array_indices_come_first() {
        let text = r#"{"b":1,"10":2,"2":{"z":1,"0":2},"01":4,"4294967295":5,"4294967294":6,"-1":7,"+3":8,"":9}"#;
        let printed = r#"{"2":{"0":2,"z":1},"10":2,"4294967294":6,"b":1,"01":4,"4294967295":5,"-1":7,"+3":8,"":9}"#;
        assert_eq!(compact(&parse(text).unwrap()), printed);
    }

    #[test]
    fn strings_are_escaped_as_in_javascript() {
        let text = "\u{1}\u{8}\u{c}\n\r\t\u{1f}\u{7f}\u{2028}\"\\/\u{e9}\u{1f600}\u{10d83d}";
        let printed =
            "\"\\u0001\\b\\f\\n\\r\\t\\u001f\u{7f}\u{2028}\\\"\\\\/\u{e9}\u{1f600}\u{10d83d}\"";
        assert_eq!(stringify(&text, 0), printed);
    }

    #[test]
    fn a_half_becomes_the_replacement_character_in_text() {
        let value: Value = read(br#"["a\ud83d", "\ud83d\ude00", "\ude00b"]"#).unwrap();
        let text = |at: usize| lossy(value[at].as_str().unwrap());
        assert_eq!(
            [text(0), text(1), text(2)],
            ["a\u{fffd}", "\u{1f600}", "\u{fffd}b"]
        );
        assert_eq!(compact(&value), "[\"a\\ud83d\",\"\u{1f600}\",\"\\ude00b\"]");
        assert!(read::<Value>(b"[1").is_err());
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
            pretty(&json!({"a": [], "b": {"c": [1, {}]}})),
            "{\n  \"a\": [],\n  \"b\": {\n    \"c\": [\n      1,\n      {}\n    ]\n  }\n}"
        );
    }
}
