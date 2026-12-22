use super::tail::Tail;
use super::tools::{Answer, Args, Context, refuse};
use crate::commands::publish::{Unlinked, cut_off, is_word, linked_project, listed};
use crate::core::client::{Api, Request, SHORT, encode};
use crate::core::output::{Error, Result};
use kyora_switch::json::filled;
use reqwest::Method;
use serde_json::{Value, json};

/// its errors say what the server said, without a hint
fn request(api: &Api, method: Method, path: String) -> Request<'_> {
    api.request("projects", method, format!("/v1/projects{path}"))
        .no_hint()
        .timeout(SHORT)
}

async fn get(api: &Api, path: String) -> Result<Value> {
    request(api, Method::GET, path).json().await
}

pub async fn projects(api: &Api) -> Result<Value> {
    get(api, String::new()).await
}

fn deployments_path(project: &str) -> String {
    format!("/{}/deployments", encode(project))
}

/// the project given, or the one this checkout is linked to
async fn project(args: &Args) -> Answer<String> {
    match args.text("project") {
        Some(project) if is_word(project) => Ok(project.to_owned()),
        Some(_) => refuse("project must be a project's name or id"),
        None => Ok(linked_project().await.map_err(|unlinked| match unlinked {
            Unlinked::Usage(message) => {
                let what = message.split([';', '\n']).next().unwrap_or_default();
                Error::failed(format!("{what}; pass project (projects_list names them), or run `kyora link` in the checkout"))
            }
            Unlinked::Failed(error) => error,
        })?),
    }
}

pub async fn deploy(args: &Args, context: &Context) -> Answer {
    let [reference, sha] = ["ref", "sha"].map(|name| args.text(name));
    if reference.is_some() && sha.is_some() {
        return refuse("give ref or sha, not both");
    }
    let is_sha = |sha: &str| {
        sha.len() == 40
            && sha
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    };
    if sha.is_some_and(|sha| !is_sha(sha)) {
        return refuse("sha must be a full commit SHA");
    }
    let project = project(args).await?;
    context.go_on()?;
    let mut body = json!({ "environment": "production" });
    for (name, value) in [("ref", filled(reference)), ("sha", sha)] {
        if let Some(value) = value {
            body[name] = value.into();
        }
    }
    let path = deployments_path(&project);
    let request = request(&context.api, Method::POST, path).body_json(body);
    Ok(request.json().await?)
}

pub async fn list(args: &Args, api: &Api) -> Answer {
    Ok(get(api, deployments_path(&project(args).await?)).await?)
}

pub async fn logs(args: &Args, api: &Api) -> Answer {
    let deployments = deployments_path(&project(args).await?);
    let id = match args.text("deployment") {
        Some(id) if id.strip_prefix("dpl_").is_some_and(is_word) => id.to_owned(),
        Some(_) => return refuse("deployment must be a deployment id, dpl_…"),
        None => {
            let answer = get(api, deployments.clone()).await?;
            let newest = listed(&answer, "deployments")?.first();
            filled(newest.and_then(|newest| newest["id"].as_str()))
                .ok_or_else(|| Error::failed("this project has no deployments"))?
                .to_owned()
        }
    };
    let deployment = format!("{deployments}/{}", encode(&id));
    let mut tail = Tail::new(args.whole("limit_bytes").unwrap_or(20_000) as usize);
    let mut logs = request(api, Method::GET, format!("{deployment}/logs"))
        .send()
        .await?;
    while let Some(part) = logs.chunk().await.map_err(cut_off)? {
        tail.push(&part);
    }
    let mut answer = json!({ "deployment": get(api, deployment).await?, "logs": tail.text() });
    if tail.is_truncated() {
        answer["truncated"] = true.into();
    }
    Ok(answer)
}
