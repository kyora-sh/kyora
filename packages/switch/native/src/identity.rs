use crate::history::sha256;
use crate::json::{self, Object, Value, text};
use crate::types::Identity;
use base64::Engine;
use base64::alphabet::STANDARD;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};

const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// `Buffer.from(text, "base64")`, either alphabet
pub fn base64_text(text: &str) -> Option<String> {
    let standard: String = text
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            c => c,
        })
        .collect();
    let bytes = LENIENT.decode(standard.trim_end_matches('=')).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// a JWT's payload without verifying the signature: this is display only
pub fn jwt_payload(token: &str) -> Option<Object> {
    json::parse_object(&base64_text(token.split('.').nth(1)?)?)
}

/// an object's field that is an object itself
pub fn record<'a>(object: Option<&'a Object>, key: &str) -> Option<&'a Object> {
    object?.get(key)?.as_object()
}

fn owned(value: Option<&str>) -> Option<String> {
    value.map(str::to_owned)
}

const OPENAI_CLAIMS: &str = "https://api.openai.com/auth";

/// the account out of ~/.codex/auth.json: the id_token carries it, an API key does not
pub fn codex_identity(auth: Option<&Object>) -> Identity {
    let tokens = record(auth, "tokens");
    let field = |key: &str| text(tokens?.get(key));
    let payload = field("id_token").and_then(jwt_payload);
    let claims = record(payload.as_ref(), OPENAI_CLAIMS);
    let claim = |key: &str| text(claims?.get(key));
    let email = text(payload.as_ref().and_then(|payload| payload.get("email")));
    let account = email
        .or(claim("chatgpt_account_id"))
        .or(field("account_id"));
    let key = text(auth.and_then(|auth| auth.get("OPENAI_API_KEY"))).map(|_| "api key");
    Identity::new([
        ("account", owned(account)),
        ("plan", owned(claim("chatgpt_plan_type").or(key))),
    ])
}

/// the credential an opencode auth entry stands for: the API key, or an oauth entry's account id
pub fn opencode_credential(entry: Option<&Value>) -> Option<&str> {
    let auth = entry?.as_object()?;
    text(auth.get("key")).or(text(auth.get("accountId")))
}

/// a login named by its key: the last four characters for the eye, and a short hash of the whole key to
/// keep every credential distinct
pub fn key_account(credential: &str) -> String {
    let units: Vec<u16> = credential.encode_utf16().collect();
    let tail = String::from_utf16_lossy(&units[units.len().saturating_sub(4)..]);
    format!("key …{tail} #{}", &sha256(credential)[..8])
}

/// Go and Zen logins are bare API keys with no email behind them: the Go key names the login when there
/// is one, Zen's otherwise
pub fn opencode_identity(auth: &Object) -> Identity {
    let go = auth.get("opencode-go").filter(|entry| entry.is_object());
    let zen = auth.get("opencode").filter(|entry| entry.is_object());
    let credential = opencode_credential(go).or(opencode_credential(zen));
    let plan = match (go, zen) {
        (Some(_), Some(_)) => Some("Go + Zen"),
        (Some(_), None) => Some("Go"),
        (None, Some(_)) => Some("Zen"),
        (None, None) => None,
    };
    Identity::new([
        ("account", credential.map(key_account)),
        ("plan", owned(plan)),
    ])
}

/// the account out of the `oauthAccount` slice of ~/.claude.json
pub fn claude_identity(account: &Object) -> Identity {
    let oauth = record(Some(account), "oauthAccount");
    let field = |key: &str| text(oauth?.get(key));
    Identity::new([
        (
            "account",
            owned(field("emailAddress").or(field("accountUuid"))),
        ),
        ("org", owned(field("organizationName"))),
        ("plan", owned(field("seatTier").or(field("billingType")))),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_payload_is_read_in_either_alphabet_and_a_broken_one_is_none() {
        let payload = r#"{"email":"é?~>@x.dev"}"#;
        for engine in [
            base64::engine::general_purpose::URL_SAFE_NO_PAD,
            base64::engine::general_purpose::STANDARD,
        ] {
            let token = format!("h.{}.s", engine.encode(payload));
            assert_eq!(
                text(jwt_payload(&token).unwrap().get("email")),
                Some("é?~>@x.dev")
            );
        }
        for token in ["", "one", "h..s", "h.!!.s", "h.bm8.s"] {
            assert_eq!(jwt_payload(token), None);
        }
    }

    #[test]
    fn a_key_is_named_by_its_end_and_a_hash() {
        assert_eq!(
            key_account("fixture-go"),
            format!("key …e-go #{}", &sha256("fixture-go")[..8])
        );
        assert!(key_account("abc").starts_with("key …abc #"));
    }
}
