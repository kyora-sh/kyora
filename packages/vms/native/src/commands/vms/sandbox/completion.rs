use crate::commands::vms::transfer::file_error;
use crate::commands::vms::{Ctx, usage};
use crate::core::client::Api;
use crate::core::names::is_full_id;
use crate::core::output::{Error, Result, print, println};
use crate::core::units::now_ms;
use kyora_switch::json::stringify;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use tokio::fs::OpenOptions;
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

/// how long the names of one listing answer the presses of a tab key
const FRESH_MS: i64 = 5000;

/// the script a shell sources
pub async fn completion(args: &[String]) -> Result<i32> {
    let [shell] = args else {
        return Err(usage("completion takes bash, zsh or fish"));
    };
    print(match shell.as_str() {
        "bash" => include_str!("completion/bash.txt"),
        "zsh" => include_str!("completion/zsh.txt"),
        "fish" => include_str!("completion/fish.txt"),
        _ => return Err(Error::failed("completion takes bash, zsh or fish")),
    });
    Ok(0)
}

/// what the scripts complete a sandbox argument with
pub async fn complete(ctx: &Ctx) -> Result<i32> {
    let config = &ctx.config;
    let key = config.key.as_deref().unwrap_or_default();
    let names = names(&ctx.api, &format!("{}:{key}", config.url)).await?;
    println(names.join("\n"));
    Ok(0)
}

fn is_safe_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// the name a sandbox goes by, when a shell can take it unquoted
fn candidate(sandbox: &Value) -> Option<String> {
    let text = |name: &str| sandbox[name].as_str().filter(|text| !text.is_empty());
    match text("name") {
        Some(name) => Some(name).filter(|name| is_safe_name(name)),
        None => text("id").filter(|id| is_full_id(id)),
    }
    .map(str::to_owned)
}

async fn cached(path: &Path) -> Option<Vec<String>> {
    let cached: Value = serde_json::from_slice(&tokio::fs::read(path).await.ok()?).ok()?;
    let age = now_ms().checked_sub(cached["at"].as_i64()?)?;
    if !(0..FRESH_MS).contains(&age) {
        return None;
    }
    let name = |name: &Value| {
        name.as_str()
            .filter(|name| is_safe_name(name) || is_full_id(name))
            .map(str::to_owned)
    };
    cached["names"].as_array()?.iter().map(name).collect()
}

#[cfg(unix)]
fn user() -> String {
    rustix::process::getuid().as_raw().to_string()
}

#[cfg(not(unix))]
fn user() -> String {
    "user".into()
}

/// `path` with `data`, readable by its owner only and never half written
async fn replace(path: &Path, staging: &Path, data: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(staging)
        .await
        .map_err(file_error("open", staging))?;
    let written = async {
        file.write_all(data).await?;
        file.flush().await
    };
    written.await.map_err(file_error("write", staging))?;
    tokio::fs::rename(staging, path)
        .await
        .map_err(file_error("rename", staging))
}

async fn names(api: &Api, key: &str) -> Result<Vec<String>> {
    let path = std::env::temp_dir().join(format!(
        "kyora-vms-completion-{}-{:x}.json",
        user(),
        Sha256::digest(key)
    ));
    if let Some(names) = cached(&path).await {
        return Ok(names);
    }
    let names: Vec<String> = api.list().await?.iter().filter_map(candidate).collect();
    let staging = path.with_extension(format!("json.{}", Uuid::new_v4()));
    let entry = stringify(&json!({ "at": now_ms(), "names": names }), 0);
    let written = replace(&path, &staging, entry.as_bytes()).await;
    if written.is_err() {
        let _ = tokio::fs::remove_file(&staging).await;
    }
    written.map(|()| names)
}
