//! custom domains and public URLs

use super::tools::{Answer, Args, Context, refuse};
use crate::core::client::{Api, LONG, SHORT, encode, sandbox_path};
use crate::core::names::resolve_target;
use kyora_switch::json::filled;
use reqwest::Method;
use serde_json::{Value, json};

/// a hostname that is safe in a request's path: letters and digits at both ends, and at most two dots in a row
fn hostname(args: &Args) -> Answer<&str> {
    let name = args.required("hostname");
    let is_end = |byte: Option<&u8>| byte.is_some_and(u8::is_ascii_alphanumeric);
    let bytes = name.as_bytes();
    let is_hostname = bytes.len() <= 253
        && is_end(bytes.first())
        && is_end(bytes.last())
        && (bytes.iter()).all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(byte))
        && !name.contains("...");
    if is_hostname {
        Ok(name)
    } else {
        refuse("hostname must be a hostname, e.g. app.example.com")
    }
}

fn domain_path(hostname: &str) -> String {
    format!("/v1/domains/{}", encode(hostname))
}

pub async fn add(args: &Args, api: &Api) -> Answer {
    let (name, target) = match (args.text("to"), args.text("page")) {
        (Some(label), None) => ("label", label),
        (None, Some(page)) => ("page", page),
        _ => return refuse("give to (a public URL name) or page (a public page), one of them"),
    };
    let hostname = hostname(args)?;
    let mut body = json!({ "hostname": hostname, name: target });
    if let Some(dcv) = args.text("dcv") {
        body["dcv"] = dcv.into();
    }
    let request = api
        .request(format!("add {hostname}"), Method::POST, "/v1/domains")
        .body_json(body)
        .timeout(SHORT);
    Ok(request.json().await?)
}

pub async fn list(api: &Api) -> Answer {
    let answer: Value = api
        .request("list custom domains", Method::GET, "/v1/domains")
        .timeout(SHORT)
        .json()
        .await?;
    let domains = answer.get("domains").filter(|domains| !domains.is_null());
    Ok(json!({ "domains": domains.unwrap_or(&json!([])) }))
}

pub async fn status(args: &Args, api: &Api) -> Answer {
    let hostname = hostname(args)?;
    let action = format!("status of {hostname}");
    let request = api
        .request(action, Method::GET, domain_path(hostname))
        .timeout(SHORT);
    Ok(request.json().await?)
}

pub async fn remove(args: &Args, api: &Api) -> Answer {
    let hostname = hostname(args)?;
    let action = format!("remove {hostname}");
    api.request(action, Method::DELETE, domain_path(hostname))
        .timeout(SHORT)
        .send()
        .await?;
    Ok(json!({ "removed": true, "hostname": hostname }))
}

/// the ports of one VM, or of the whole account
async fn ports_path(api: &Api, sandbox: Option<&str>) -> Answer<String> {
    Ok(match sandbox {
        Some(sandbox) => {
            let id = resolve_target(api, sandbox).await?;
            format!("{}/ports", sandbox_path(&id))
        }
        None => "/v1/ports".into(),
    })
}

pub async fn expose(args: &Args, context: &Context) -> Answer {
    let path = ports_path(&context.api, args.text("sandbox")).await?;
    context.go_on()?;
    let mut body = json!({ "port": args.value("port") });
    if let Some(name) = filled(args.text("name")) {
        body["name"] = name.into();
    }
    for flag in ["public", "trusted"] {
        if args.is_on(flag) {
            body[flag] = true.into();
        }
    }
    let request = context
        .api
        .request("expose port", Method::POST, path)
        .body_json(body)
        .timeout(LONG);
    Ok(request.json().await?)
}

pub async fn ports(args: &Args, api: &Api) -> Answer {
    let path = ports_path(api, args.text("sandbox")).await?;
    let request = api
        .request("list exposed ports", Method::GET, path)
        .timeout(LONG);
    Ok(request.json().await?)
}

pub async fn unexpose(args: &Args, context: &Context) -> Answer {
    let label = args.required("label");
    let plain = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let is_label = (1..=63).contains(&label.len())
        && label.bytes().all(|byte| plain(byte) || byte == b'-')
        && !label.starts_with('-')
        && !label.ends_with('-');
    if !is_label {
        return refuse("label must be a public URL name: a-z, 0-9 and -");
    }
    let path = ports_path(&context.api, args.text("sandbox")).await?;
    context.go_on()?;
    context
        .api
        .request("unexpose port", Method::DELETE, format!("{path}/{label}"))
        .timeout(LONG)
        .send()
        .await?;
    Ok(json!({ "released": true, "label": label }))
}
