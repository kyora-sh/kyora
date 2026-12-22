use reqwest::{Method, Response};
use serde_json::{Value, json};

use super::agents::Agent;
use crate::core::client::{Api, LONG, encode};
use crate::core::output::{Error, Result};

/// kyora cloud's sessions API

fn session(id: &str) -> String {
    format!("/v1/sessions/{}", encode(id))
}

async fn call(
    api: &Api,
    action: &str,
    method: Method,
    path: String,
    body: Option<Value>,
) -> Result<Value> {
    let mut request = api.request(action, method, path).timeout(LONG);
    if let Some(body) = body {
        request = request.body_json(body);
    }
    request.json().await
}

pub async fn create_session(api: &Api, body: Value) -> Result<Value> {
    let path = "/v1/sessions".into();
    call(api, "start the session", Method::POST, path, Some(body)).await
}

pub async fn get_session(api: &Api, id: &str) -> Result<Value> {
    call(api, "read the session", Method::GET, session(id), None).await
}

pub async fn update_session(api: &Api, id: &str, change: Value) -> Result<()> {
    api.request("update the session", Method::PATCH, session(id))
        .timeout(LONG)
        .body_json(change)
        .send()
        .await?;
    Ok(())
}

/// ends it, destroying its sandbox: the token stops working, and the slots it held are released
pub async fn end_session(api: &Api, id: &str, reason: &str) -> Result<Value> {
    let path = format!("{}/end", session(id));
    let body = json!({ "destroy": true, "reason": reason });
    call(api, "end the session", Method::POST, path, Some(body)).await
}

/// the last checkpoint the VM reported, as the tar it sent
pub async fn checkpoint(api: &Api, id: &str) -> Result<Response> {
    let path = format!("{}/checkpoint", session(id));
    api.request("fetch the session's last checkpoint", Method::GET, path)
        .send()
        .await
}

fn credential(provider: Agent, name: &str) -> String {
    format!("/v1/credentials/{}/{}", provider.id(), encode(name))
}

pub async fn list_credentials(api: &Api) -> Result<Vec<Value>> {
    let path = "/v1/credentials".into();
    let answer = call(api, "list credentials", Method::GET, path, None).await?;
    let credentials = answer["credentials"].as_array().cloned();
    credentials.ok_or_else(|| Error::failed("list credentials: the answer has no credentials"))
}

pub async fn put_credential(api: &Api, provider: Agent, name: &str, body: Value) -> Result<Value> {
    let action = format!("upload credential {}/{name}", provider.id());
    let path = credential(provider, name);
    call(api, &action, Method::PUT, path, Some(body)).await
}

pub async fn delete_credential(api: &Api, provider: Agent, name: &str) -> Result<()> {
    let action = format!("delete credential {}/{name}", provider.id());
    api.request(action, Method::DELETE, credential(provider, name))
        .timeout(LONG)
        .send()
        .await?;
    Ok(())
}

/// the hand-back: the latest login, and the broker stops using it
pub async fn return_credential(api: &Api, provider: Agent, name: &str) -> Result<Value> {
    let action = format!("take credential {}/{name} back", provider.id());
    let path = format!("{}/return", credential(provider, name));
    call(api, &action, Method::POST, path, None).await
}
