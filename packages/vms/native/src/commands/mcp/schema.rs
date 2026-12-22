//! the JSON Schema the tools use: objects, strings, numbers, booleans, string arrays and string maps

use kyora_switch::json::{index, number};
use serde_json::Value;

/// a string's length as JavaScript counts it
fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// what is wrong with `value` by `schema`
pub fn problem(schema: &Value, value: &Value) -> Option<String> {
    check(schema, value, "")
}

fn check(schema: &Value, value: &Value, path: &str) -> Option<String> {
    let at = if path.is_empty() { "arguments" } else { path };
    let limit = |name: &str| schema[name].as_f64();
    match schema["type"].as_str().unwrap_or_default() {
        "object" => {
            let Some(record) = value.as_object() else {
                return Some(format!("{at} must be an object"));
            };
            let child = |name: &str| match path {
                "" => name.to_owned(),
                path => format!("{path}.{name}"),
            };
            let required = schema["required"].as_array().into_iter().flatten();
            for name in required.filter_map(Value::as_str) {
                if record.get(name).is_none_or(Value::is_null) {
                    return Some(format!("{} is required", child(name)));
                }
            }
            let mut fields: Vec<(&String, &Value)> = record.iter().collect();
            fields.sort_by_key(|(name, _)| index(name).map_or((1, 0), |at| (0, at)));
            fields.into_iter().find_map(|(name, field)| {
                let others = &schema["additionalProperties"];
                let known = schema["properties"].get(name);
                match known.or(Some(others).filter(|others| others.is_object())) {
                    Some(property) => check(property, field, &child(name)),
                    None => Some(format!("{} is not a known argument", child(name))),
                }
            })
        }
        "string" => {
            let Some(text) = value.as_str() else {
                return Some(format!("{at} must be a string"));
            };
            if let Some(choices) = schema["enum"].as_array()
                && !choices.contains(value)
            {
                let choices: Vec<&str> = choices.iter().filter_map(Value::as_str).collect();
                return Some(format!("{at} must be one of {}", choices.join(", ")));
            }
            limit("minLength")
                .is_some_and(|least| (length(text) as f64) < least)
                .then(|| format!("{at} must not be empty"))
        }
        kind @ ("integer" | "number") => {
            let whole = kind == "integer";
            let given = value.as_f64().filter(|given| given.is_finite());
            let Some(given) = given.filter(|given| !whole || given.fract() == 0.0) else {
                let kind = if whole { "a whole number" } else { "a number" };
                return Some(format!("{at} must be {kind}"));
            };
            if let Some(least) = limit("minimum").filter(|least| given < *least) {
                return Some(format!("{at} must be at least {}", number(least)));
            }
            let most = limit("maximum").filter(|most| given > *most)?;
            Some(format!("{at} must be at most {}", number(most)))
        }
        "boolean" => (!value.is_boolean()).then(|| format!("{at} must be true or false")),
        "array" => {
            let Some(items) = value.as_array() else {
                return Some(format!("{at} must be an array"));
            };
            let count = items.len() as f64;
            if let Some(least) = limit("minItems").filter(|least| count < *least) {
                let plural = if least == 1.0 { "" } else { "s" };
                return Some(format!(
                    "{at} needs at least {} item{plural}",
                    number(least)
                ));
            }
            if let Some(most) = limit("maxItems").filter(|most| count > *most) {
                return Some(format!("{at} takes at most {} items", number(most)));
            }
            let each = schema.get("items")?;
            (items.iter().enumerate())
                .find_map(|(place, item)| check(each, item, &format!("{at}[{place}]")))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_problem_is_named_by_its_place() {
        let schema = json!({
            "type": "object",
            "properties": {
                "list": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 2 },
                "count": { "type": "integer", "minimum": 1, "maximum": 5_000_000_000_u64 },
                "kind": { "type": "string", "enum": ["a", "b"], "minLength": 1 },
                "map": { "type": "object", "additionalProperties": { "type": "string" } },
            },
            "required": ["kind"],
            "additionalProperties": false,
        });
        for (value, expected) in [
            (json!([]), "arguments must be an object"),
            (json!({}), "kind is required"),
            (json!({ "kind": null }), "kind is required"),
            (json!({ "kind": "c" }), "kind must be one of a, b"),
            (json!({ "kind": "a", "x": 1 }), "x is not a known argument"),
            (
                json!({ "kind": "a", "list": [] }),
                "list needs at least 1 item",
            ),
            (
                json!({ "kind": "a", "list": ["", "", ""] }),
                "list takes at most 2 items",
            ),
            (
                json!({ "kind": "a", "list": ["", 1] }),
                "list[1] must be a string",
            ),
            (
                json!({ "kind": "a", "count": 1.5 }),
                "count must be a whole number",
            ),
            (
                json!({ "kind": "a", "count": 0 }),
                "count must be at least 1",
            ),
            (
                json!({ "kind": "a", "count": 5e9 + 1.0 }),
                "count must be at most 5000000000",
            ),
            (
                json!({ "kind": "a", "map": { "b": 1, "10": 1, "2": 1 } }),
                "map.2 must be a string",
            ),
        ] {
            assert_eq!(problem(&schema, &value).as_deref(), Some(expected));
        }
        let fine = json!({ "kind": "a", "list": ["x"], "count": 2.0, "map": { "b": "" } });
        assert_eq!(problem(&schema, &fine), None);
    }
}
