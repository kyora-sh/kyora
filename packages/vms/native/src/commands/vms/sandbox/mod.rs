mod completion;
mod computer;
mod desktop;
mod domains;
mod networks;
mod ports;
mod shares;
mod snapshots;
pub mod storage;
mod tokens;

pub use completion::{complete, completion};
pub use computer::{computer, screenshot};
pub use desktop::desktop;
pub use domains::domain;
pub use networks::{network, networks};
pub use ports::{expose, unexpose};
pub use shares::share;
pub use snapshots::snapshot;
pub use storage::storage;
pub use tokens::tokens;

use super::transfer::file_error;
use crate::core::output::{Error, Result};
use crate::core::units::json_number;
use serde_json::Value;
use std::path::Path;

pub async fn top(_args: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora top"))
}

/// an empty argument counts as one that was not given
fn filled(text: Option<&str>) -> Option<&str> {
    text.filter(|text| !text.is_empty())
}

fn text<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    filled(value[name].as_str())
}

fn is(value: &Value, name: &str) -> bool {
    value[name] == true
}

/// a value as JavaScript puts it into a string
fn plain(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.as_f64().filter(|_| number.is_f64()).map_or_else(
            || number.to_string(),
            |value| json_number(value).to_string(),
        ),
        other => other.to_string(),
    }
}

/// a field the same way, also when the server left it out
pub fn shown(value: &Value, name: &str) -> String {
    value
        .get(name)
        .map_or_else(|| "undefined".to_owned(), plain)
}

/// what an answer lists under `name`, nothing when it left that out
pub fn rows(answer: &Value, name: &str) -> Vec<Value> {
    answer[name].as_array().cloned().unwrap_or_default()
}

/// as JavaScript counts a string's length
fn width(text: &str) -> usize {
    text.encode_utf16().count()
}

fn padded(text: &str, to: usize) -> String {
    format!("{text}{}", " ".repeat(to.saturating_sub(width(text))))
}

/// a file with all of `data`, its directory made first
async fn write_file(path: &Path, data: &[u8]) -> Result<()> {
    make_parent(path).await?;
    tokio::fs::write(path, data)
        .await
        .map_err(file_error("open", path))
}

async fn make_parent(path: &Path) -> Result<()> {
    match path.parent() {
        Some(dir) => tokio::fs::create_dir_all(dir)
            .await
            .map_err(file_error("mkdir", dir)),
        None => Ok(()),
    }
}
