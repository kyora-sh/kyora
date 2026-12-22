use super::report::Tokens;
use crate::env;
use crate::json::{self, Value, text};
use crate::quota::round;
use crate::renewal::FOLLOWING;
use crate::store::iso;
use std::collections::HashMap;
use std::time::Duration;

/// US dollars per million tokens; None where the list gives no price for that kind
pub struct Price {
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
    /// the OpenRouter model id the price is listed under
    pub id: String,
}

pub struct PriceList {
    pub url: String,
    pub checked_at: String,
    models: HashMap<String, Price>,
}

/// a dollar price per token, as text or a number, for a million of them
fn per_million(price: Option<&Value>) -> Option<f64> {
    let price = match price? {
        Value::String(text) if text.trim().is_empty() => 0.0,
        Value::String(text) => text.trim().parse().ok()?,
        price => price.as_f64()?,
    };
    (price.is_finite() && price >= 0.0).then(|| round(price * 1e6 * 1e6) / 1e6)
}

/// OpenRouter's public model list: no key, no query, nothing about this machine is sent
pub fn openrouter() -> Result<PriceList, String> {
    let url = env::filled("KYORA_OPENROUTER_MODELS_URL");
    let url = url.unwrap_or_else(|| "https://openrouter.ai/api/v1/models".into());
    let request = FOLLOWING.get(&url).header("accept", "application/json");
    let unread = |error: reqwest::Error| {
        let why = if error.is_timeout() {
            "no answer in time"
        } else {
            "could not reach it"
        };
        why.to_owned()
    };
    let response = request
        .timeout(Duration::from_secs(30))
        .send()
        .map_err(unread)?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        return Err(format!("OpenRouter's model list answered {status}"));
    }
    let answer = json::parse(&response.text().map_err(unread)?).ok_or("the answer is not JSON")?;
    let listed = answer.get("data").and_then(Value::as_array);
    let listed = listed.ok_or("OpenRouter's model list has no data array")?;
    let mut models = HashMap::new();
    for model in listed {
        let pricing = model.get("pricing").filter(|pricing| !pricing.is_null());
        let (Some(id), Some(pricing)) = (model.get("id").and_then(Value::as_str), pricing) else {
            continue;
        };
        let price = || Price {
            input: per_million(pricing.get("prompt")),
            output: per_million(pricing.get("completion")),
            cache_read: per_million(pricing.get("input_cache_read")),
            cache_write: per_million(pricing.get("input_cache_write")),
            id: id.to_owned(),
        };
        models.insert(id.to_lowercase(), price());
        if let Some(slug) = text(model.get("canonical_slug")) {
            models.entry(slug.to_lowercase()).or_insert_with(price);
        }
    }
    Ok(PriceList {
        url,
        checked_at: iso(env::now()),
        models,
    })
}

/// OpenRouter's name for each provider a model can come from
fn vendor(provider: &str) -> Option<&'static str> {
    Some(match provider {
        "anthropic" => "anthropic",
        "openai" => "openai",
        "google" => "google",
        "xai" | "x-ai" => "x-ai",
        "meta" => "meta-llama",
        _ => return None,
    })
}

fn is_number(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `claude-opus-4-5` is OpenRouter's `claude-opus-4.5`
fn dotted(name: &str) -> Option<String> {
    let (rest, minor) = name.rsplit_once('-')?;
    let (family, major) = rest.rsplit_once('-')?;
    let claude = name.starts_with("claude-");
    (claude && is_number(major) && is_number(minor)).then(|| format!("{family}-{major}.{minor}"))
}

/// the OpenRouter ids a model's name maps to, in order: the name as it is, without a release date, and without an effort
/// suffix, each under its provider's prefix. Only exact ids match: a model with no listed id has no price
fn ids(model: &str, provider: &str) -> Vec<String> {
    let name = model.to_lowercase();
    if name.contains('/') {
        return vec![name];
    }
    let Some(vendor) = vendor(provider) else {
        return Vec::new();
    };
    let undated = match name.rsplit_once('-') {
        Some((name, date)) if date.len() == 8 && is_number(date) => name,
        _ => &name,
    };
    let plain = match undated.rsplit_once('-') {
        Some((name, "minimal" | "low" | "medium" | "high" | "xhigh" | "max")) => {
            name.strip_suffix("-tiered").unwrap_or(name)
        }
        _ => undated,
    };
    let names = [&name, undated, plain];
    let dotted = names.into_iter().filter_map(dotted);
    let names = names.into_iter().map(str::to_owned).chain(dotted);
    names.map(|name| format!("{vendor}/{name}")).collect()
}

impl PriceList {
    pub fn of(&self, model: &str, provider: &str) -> Option<&Price> {
        ids(model, provider)
            .iter()
            .find_map(|id| self.models.get(id))
    }
}

impl Price {
    /// what these tokens cost, or None when a kind with tokens has no price
    pub fn cost(&self, tokens: &Tokens) -> Option<f64> {
        let kinds = [
            (tokens.0.input, self.input),
            (tokens.0.output, self.output),
            (tokens.0.cache_read, self.cache_read),
            (tokens.0.cache_write, self.cache_write),
        ];
        let used = kinds.into_iter().filter(|(tokens, _)| *tokens > 0);
        used.map(|(tokens, price)| Some(tokens as f64 * price? / 1e6))
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_model_maps_to_its_listed_ids() {
        for (model, provider, last) in [
            (
                "claude-opus-4-5-20251101",
                "anthropic",
                Some("anthropic/claude-opus-4.5"),
            ),
            ("claude-3-5-high", "anthropic", Some("anthropic/claude-3.5")),
            ("GPT-5.2-tiered-xhigh", "openai", Some("openai/gpt-5.2")),
            ("grok-4", "xai", Some("x-ai/grok-4")),
            ("moonshotai/Kimi-K2", "opencode", Some("moonshotai/kimi-k2")),
            ("something", "opencode", None),
        ] {
            assert_eq!(
                ids(model, provider).last().map(String::as_str),
                last,
                "{model}"
            );
        }
    }

    #[test]
    fn a_price_is_per_million() {
        for (price, million) in [
            (json::json!("0.000005"), Some(5.0)),
            (json::json!(0.0000001), Some(0.1)),
            (json::json!(""), Some(0.0)),
            (json::json!("-1"), None),
            (json::json!("free"), None),
            (json::json!(null), None),
        ] {
            assert_eq!(per_million(Some(&price)), million, "{price}");
        }
    }
}
