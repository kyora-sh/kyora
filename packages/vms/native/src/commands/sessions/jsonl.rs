use std::ops::Range;

use serde::de::IgnoredAny;
use serde_json::Value;

use super::paths::rebase;

/// JSON as JavaScript reads it: half a surrogate pair (an emoji cut in two) is no error, it becomes U+FFFD
pub fn lenient(text: &str) -> Option<Value> {
    let strict = serde_json::from_str(text).ok();
    strict.or_else(|| serde_json::from_str(&paired(text)).ok())
}

fn paired(text: &str) -> String {
    let unit = |at: usize| {
        let digits = text.get(at..at + 6)?.strip_prefix("\\u")?;
        u16::from_str_radix(digits, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while let Some(found) = text[at..].find('\\') {
        out.push_str(&text[at..at + found]);
        at += found;
        let (escape, length) = match (unit(at), unit(at + 6)) {
            (Some(0xD800..=0xDBFF), Some(0xDC00..=0xDFFF)) => (&text[at..at + 12], 12),
            (Some(0xD800..=0xDFFF), _) => ("\\ufffd", 6),
            _ => {
                let escaped = text[at + 1..].chars().next();
                let length = 1 + escaped.map_or(0, char::len_utf8);
                (&text[at..at + length], length)
            }
        };
        out.push_str(escape);
        at += length;
    }
    out.push_str(&text[at..]);
    out
}

/// a JSON object as it is written: its fields and where their values are in the text
pub struct Entry<'a> {
    text: &'a str,
    fields: Vec<(String, Range<usize>)>,
}

impl<'a> Entry<'a> {
    /// None for anything that is not a JSON object
    pub fn parse(text: &'a str) -> Option<Self> {
        // half a surrogate pair in a string is fine here, where a parsed string would refuse it
        serde_json::from_str::<IgnoredAny>(text).ok()?;
        Some(Self {
            text,
            fields: fields(text)?,
        })
    }

    fn span(&self, name: &str) -> Option<Range<usize>> {
        self.fields
            .iter()
            .rfind(|(field, _)| field == name)
            .map(|(_, span)| span.clone())
    }

    pub fn text(&self, name: &str) -> Option<String> {
        serde_json::from_str(&self.text[self.span(name)?]).ok()
    }

    pub fn object(&self, name: &str) -> Option<Entry<'a>> {
        let text = &self.text[self.span(name)?];
        Some(Entry {
            text,
            fields: fields(text)?,
        })
    }
}

/// where the values of an object's fields are, in a text that is known to be valid JSON
fn fields(text: &str) -> Option<Vec<(String, Range<usize>)>> {
    let bytes = text.as_bytes();
    let mut at = space(bytes, 0);
    if bytes.get(at) != Some(&b'{') {
        return None;
    }
    let mut found = Vec::new();
    at = space(bytes, at + 1);
    while bytes.get(at) == Some(&b'"') {
        let end = string(bytes, at);
        let name = &text[at..end];
        let name = serde_json::from_str(name).unwrap_or_else(|_| name.to_owned());
        let start = space(bytes, space(bytes, end) + 1);
        at = value(bytes, start);
        found.push((name, start..at));
        at = space(bytes, at);
        if bytes.get(at) == Some(&b',') {
            at = space(bytes, at + 1);
        }
    }
    Some(found)
}

fn space(bytes: &[u8], mut at: usize) -> usize {
    while bytes.get(at).is_some_and(u8::is_ascii_whitespace) {
        at += 1;
    }
    at
}

fn string(bytes: &[u8], mut at: usize) -> usize {
    at += 1;
    while let Some(byte) = bytes.get(at) {
        match byte {
            b'"' => return at + 1,
            b'\\' => at += 2,
            _ => at += 1,
        }
    }
    bytes.len()
}

fn value(bytes: &[u8], mut at: usize) -> usize {
    let mut depth = 0usize;
    while let Some(byte) = bytes.get(at) {
        match byte {
            b'"' => at = string(bytes, at),
            b'{' | b'[' => {
                depth += 1;
                at += 1;
            }
            b'}' | b']' if depth > 0 => {
                depth -= 1;
                at += 1;
            }
            _ if depth > 0 => at += 1,
            b',' | b'}' | b']' => return at,
            byte if byte.is_ascii_whitespace() => return at,
            _ => {
                at += 1;
                continue;
            }
        }
        if depth == 0 {
            return at;
        }
    }
    at
}

/// One change to a transcript: a string field, or one inside `within`, that `to` gives a new value.
/// Only that value is written anew, so all else in a line, numbers and escapes included, stays as the agent wrote it.
pub struct Edit<'a> {
    pub within: Option<&'a str>,
    pub field: &'a str,
    /// the `type` an entry must have
    pub kind: Option<&'a str>,
    pub to: &'a dyn Fn(&str) -> Option<String>,
}

impl Edit<'_> {
    fn apply(&self, line: &str) -> Option<String> {
        let entry = Entry::parse(line)?;
        if self.kind.is_some() && entry.text("type").as_deref() != self.kind {
            return None;
        }
        let (offset, holder) = match self.within {
            Some(name) => (entry.span(name)?.start, entry.object(name)?),
            None => (0, entry),
        };
        let new = (self.to)(&holder.text(self.field)?)?;
        let span = holder.span(self.field)?;
        Some(format!(
            "{}{}{}",
            &line[..offset + span.start],
            Value::from(new),
            &line[offset + span.end..]
        ))
    }

    /// a JSONL text with every line it applies to changed
    pub fn over(&self, text: &str) -> String {
        let mut out = String::with_capacity(text.len());
        for line in text.split_inclusive('\n') {
            let (body, end) = match line.strip_suffix('\n') {
                Some(body) => (body, "\n"),
                None => (line, ""),
            };
            match self.apply(body) {
                Some(changed) => out.push_str(&changed),
                None => out.push_str(body),
            }
            out.push_str(end);
        }
        out
    }
}

/// a path moved from one root to another, when it is under it
pub fn moved<'a>(from: &'a str, to: &'a str) -> impl Fn(&str) -> Option<String> + 'a {
    move |path| rebase(path, from, to).filter(|moved| moved != path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cwd(text: &str) -> String {
        Edit {
            within: None,
            field: "cwd",
            kind: None,
            to: &moved("/repo", "/work"),
        }
        .over(text)
    }

    #[test]
    fn half_a_surrogate_pair_is_no_error() {
        let read = |text: &str| lenient(text).unwrap();
        assert_eq!(read(r#""\ud83d\ude00 \ud83d x""#), "😀 \u{fffd} x");
        assert_eq!(
            read(r#""\\ud83d \ude00\ud83d""#),
            "\\ud83d \u{fffd}\u{fffd}"
        );
        assert_eq!(lenient(r#"{"a":"\ud83d""#), None);
    }

    #[test]
    fn only_the_value_changes() {
        let line = r#" { "n" : 1.0, "s":"\ud83d \u00e9\/", "a":[{"cwd":"/repo"},"}"], "cwd" :"/repo/src" , "10":1e21}"#;
        assert_eq!(cwd(line), line.replace("\"/repo/src\"", "\"/work/src\""));
    }

    #[test]
    fn other_lines_stay() {
        let text =
            "\n[\"/repo\"]\nnot json {\n{\"cwd\":7}\n{\"cwd\":\"/repository\"}\n{\"cwd\":\"/repo\"";
        assert_eq!(cwd(text), text);
        assert_eq!(cwd("{\"cwd\":\"/repo\"}\n"), "{\"cwd\":\"/work\"}\n");
    }

    #[test]
    fn a_repeated_field_counts_as_its_last() {
        assert_eq!(
            cwd(r#"{"cwd":"/repo/a","cwd":"/repo/b"}"#),
            r#"{"cwd":"/repo/a","cwd":"/work/b"}"#
        );
    }

    #[test]
    fn a_field_inside_another() {
        let edit = Edit {
            within: Some("payload"),
            field: "id",
            kind: Some("session_meta"),
            to: &|id| (id == "a").then(|| "b".into()),
        };
        let meta = r#"{"type":"session_meta", "payload": {"x":{},"id":"a"}}"#;
        assert_eq!(edit.over(meta), meta.replace("\"a\"", "\"b\""));
        let other = r#"{"type":"turn_context","payload":{"id":"a"}}"#;
        assert_eq!(edit.over(other), other);
    }
}
