use crate::core::units::{json_number, quoted};
use kyora_switch::json::{index, stringify};
use serde_json::{Map, Value};

/// JavaScript's String.trim
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// an object's entries in the order JavaScript lists them
pub fn ordered(entries: Map<String, Value>) -> Map<String, Value> {
    let mut entries: Vec<(String, Value)> = entries.into_iter().collect();
    entries.sort_by_key(|(key, _)| index(key).map_or((1, 0), |at| (0, at)));
    entries.into_iter().collect()
}

/// JSON.parse's value: numbers are floats, and objects list their entries as JavaScript's do
pub fn parse(text: &str) -> serde_json::Result<Value> {
    fn value(json: Value) -> Value {
        match json {
            Value::Number(number) => json_number(number.as_f64().unwrap_or_default()),
            Value::Array(items) => items.into_iter().map(value).collect(),
            Value::Object(entries) => Value::Object(ordered(
                entries
                    .into_iter()
                    .map(|(key, entry)| (key, value(entry)))
                    .collect(),
            )),
            json => json,
        }
    }
    serde_json::from_str(text).map(value)
}

/// JSON with sorted keys and no spaces: one text for one value, whatever order it was written in
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<String> = items.iter().map(canonical).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(entries) => {
            let mut entries: Vec<(&String, &Value)> = entries.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            let entries: Vec<String> = entries
                .into_iter()
                .map(|(key, value)| format!("{}:{}", quoted(key), canonical(value)))
                .collect();
            format!("{{{}}}", entries.join(","))
        }
        value => stringify(value, 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_read_and_print_as_in_javascript() {
        let read = |text: &str| stringify(&parse(text).unwrap(), 0);
        assert_eq!(
            read(r#"{"b":1.0,"2":6e1,"01":-0.0,"1":0.5}"#),
            r#"{"1":0.5,"2":60,"b":1,"01":0}"#
        );
        assert_eq!(
            canonical(
                &parse(r#"{"b":1e16,"a":[{"d":null,"c":"x"}],"2":0.000001,"10":2.0}"#).unwrap()
            ),
            r#"{"10":2,"2":0.000001,"a":[{"c":"x","d":null}],"b":10000000000000000}"#
        );
        assert_eq!(trim("\u{feff} \u{a0}a\u{85}\n"), "a\u{85}");
    }
}
