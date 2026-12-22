use super::config::env;
use regex_lite::Regex;
use std::sync::{LazyLock, Mutex, PoisonError};

/// anything shaped like a kyora token
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(kyora|kvms|kysk|kshare|kys)_[A-Za-z0-9_-]{12,}").expect("a valid pattern")
});

/// the credentials this process has loaded, such as a stored login's token
static LOADED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// a shorter value is no credential, and would take ordinary words out
fn is_secret(value: &str) -> bool {
    value.encode_utf16().count() >= 8
}

/// keeps a credential out of everything [`redact`] sees from now on
pub fn remember(value: Option<&str>) {
    let mut loaded = LOADED.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(value) = value.filter(|value| is_secret(value))
        && !loaded.iter().any(|known| known == value)
    {
        loaded.push(value.to_owned());
    }
}

fn without(text: &str, secrets: impl IntoIterator<Item = String>) -> String {
    let mut text = text.to_owned();
    for secret in secrets.into_iter().filter(|secret| is_secret(secret)) {
        text = text.replace(&secret, "[redacted]");
    }
    TOKEN.replace_all(&text, "${1}_[redacted]").into_owned()
}

/// the text without the credentials in the environment, the ones that were loaded, and anything shaped like a token
pub fn redact(text: &str) -> String {
    let given = ["KYORA_TOKEN", "KYORA_VMS_KEY", "KYORA_STORAGE_KEY"];
    let loaded = LOADED.lock().unwrap_or_else(PoisonError::into_inner);
    let known = given.into_iter().filter_map(env);
    without(text, known.chain(loaded.iter().cloned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_and_tokens_are_taken_out() {
        let secret = "planted-secret-1".to_owned();
        for (text, clean) in [
            ("a planted-secret-1 b", "a [redacted] b"),
            (
                "x kyora_abcdefghijklmnop kvms_abcdefghijklmnop y",
                "x kyora_[redacted] kvms_[redacted] y",
            ),
            (
                "kysk_0123456789ab kshare_0123456789ab kys_0123456789ab.",
                "kysk_[redacted] kshare_[redacted] kys_[redacted].",
            ),
            ("kyora_vms is a word", "kyora_vms is a word"),
            ("short stays", "short stays"),
        ] {
            assert_eq!(without(text, [secret.clone(), "short".into()]), clean);
        }
    }
}
