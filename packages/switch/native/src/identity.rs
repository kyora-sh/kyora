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

/// who a Codex login is, by ids that don't change: the ChatGPT account (workspace) it acts in, and the user within it when
/// a token names one. The email is not one: it can change, and two users of one workspace are two people
pub fn codex_principal(auth: Option<&Object>) -> Option<(String, Option<String>)> {
    let tokens = record(auth, "tokens")?;
    let account = text(tokens.get("account_id"))?;
    let user = |token: &str| {
        let payload = jwt_payload(text(tokens.get(token))?)?;
        let claims = record(Some(&payload), OPENAI_CLAIMS)?;
        let claim = |key: &str| text(claims.get(key));
        let same = claim("chatgpt_account_id").is_none_or(|of| of == account);
        // the membership id only belongs to the account it names
        let member = claim("chatgpt_account_user_id").filter(|_| same);
        owned(claim("chatgpt_user_id").or(claim("user_id")).or(member))
    };
    Some((
        account.into(),
        user("id_token").or_else(|| user("access_token")),
    ))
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

/// the `providers.meta` entry of a Muse auth.json, or the document itself when it is a bare credential, as the
/// keychain holds one
pub fn muse_meta(auth: &Object) -> Option<&Object> {
    let nested = record(record(Some(auth), "providers"), "meta").or(record(Some(auth), "meta"));
    let fields = ["access_token", "refresh_token", "api_key", "mechanism"];
    nested.or_else(|| {
        fields
            .iter()
            .any(|field| auth.contains_key(*field))
            .then_some(auth)
    })
}

/// a Muse login stored as an API key rather than an account login
pub fn muse_api_key(meta: &Object) -> bool {
    let mechanism = text(meta.get("mechanism"));
    mechanism == Some("api_key")
        || (mechanism != Some("oauth") && text(meta.get("api_key")).is_some())
}

/// the account email; the full name only as a display name when there is none, since names are not unique
pub fn muse_identity(meta: Option<&Object>) -> Identity {
    let field = |key: &str| text(meta?.get(key));
    let on = |key: &str| meta.and_then(|meta| meta.get(key)) == Some(&Value::Bool(true));
    let account = field("user_email");
    let name = field("user_full_name").filter(|_| account.is_none());
    let tier = ["subs_tier_name", "subs_tier_id", "tier"]
        .into_iter()
        .find_map(field);
    let plan = tier.or_else(|| {
        if on("is_subs_active") || on("subs_active") {
            Some("subscription")
        } else {
            meta.is_some_and(muse_api_key).then_some("api key")
        }
    });
    Identity::new([
        ("account", owned(account)),
        ("name", owned(name)),
        ("plan", owned(plan)),
    ])
}

/// a Grok Build login: the account email, else the full name to show, and the team or organization it acts for. A
/// login without an email is matched by its sign-in scope and user id, and one acting for a team (or, without an
/// email, an organization) by its scope and that principal alone: grok rewrites such a login's user id. A stored API
/// key is named by the key, like an OpenCode one
pub fn grok_identity(entry: Option<&Object>, scope: Option<&str>) -> Identity {
    let field = |key: &str| text(entry?.get(key));
    if field("auth_mode") == Some("api_key") {
        let plan = Some("api key".to_owned());
        return Identity::new([("account", field("key").map(key_account)), ("plan", plan)]);
    }
    let account = field("email");
    let names: Vec<&str> = ["first_name", "last_name"]
        .into_iter()
        .filter_map(field)
        .collect();
    let name = Some(names.join(" ")).filter(|name| account.is_none() && !name.is_empty());
    let kind = field("principal_type");
    let team = kind == Some("Team");
    let key = match kind {
        // without its principal such a login has no stable id at all
        Some(kind) if team || (kind == "Organization" && account.is_none()) => {
            let own = if team { "team_id" } else { "organization_id" };
            let principal = field("principal_id").or(field(own));
            principal.map(|principal| format!("{kind} {principal}"))
        }
        _ if account.is_none() => owned(field("user_id")),
        _ => None,
    };
    let id = scope.zip(key).map(|(scope, key)| format!("{scope} {key}"));
    Identity::new([
        ("account", owned(account)),
        ("name", name),
        ("id", id),
        (
            "org",
            owned(field("team_name").or(field("organization_name"))),
        ),
        ("plan", team.then(|| "team".into())),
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
