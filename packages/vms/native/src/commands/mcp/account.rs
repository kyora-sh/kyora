use super::tools::{Answer, Args, Context};
use crate::commands::sessions;
use crate::core::client::{Api, SHORT};
use crate::core::output::Error;
use kyora_switch::json::object;
use reqwest::Method;
use serde_json::Value;

pub async fn get(api: &Api, action: &str, path: &str) -> Answer {
    let request = api.request(action, Method::GET, path).timeout(SHORT);
    Ok(request.json().await?)
}

/// what JavaScript takes for false, other than null
fn is_empty(value: &Value) -> bool {
    *value == false || value.as_f64() == Some(0.0) || value.as_str() == Some("")
}

/// the account a call acts as, and where its login comes from; never the token itself
pub async fn whoami(context: &Context) -> Answer {
    let me = get(&context.api, "whoami", "/v1/me").await?;
    if me.is_null() {
        return Err(Error::failed("whoami: the answer is empty").into());
    }
    let field = |name: &str| me.get(name).filter(|value| !value.is_null()).cloned();
    let filled = |name: &str| field(name).filter(|value| !is_empty(value));
    let token = filled("token").map(|token| {
        let field = |name: &str| token.get(name).cloned();
        let known = object([
            ("name", field("name")),
            ("scopes", field("scopes")),
            ("expiresAt", field("expiresAt")),
        ]);
        Value::Object(known)
    });
    let config = &context.config;
    let account = object([
        ("login", me.get("login").cloned()),
        ("kind", Some(field("kind").unwrap_or("user".into()))),
        ("actor", filled("actor")),
        ("role", filled("role")),
        ("url", Some(config.url.clone().into())),
        ("org", Some(config.org.clone().into())),
        ("source", Some(config.key_source.clone().into())),
        ("token", token),
    ]);
    Ok(account.into())
}

pub async fn session_status(args: &Args, context: &Context) -> Answer {
    let cwd = context.cwd.to_string_lossy();
    Ok(sessions::view(&context.api, args.text("name"), &cwd).await?)
}
