use crate::core::output::{Error, Result};

pub async fn deploys(group: &str, _args: &[String]) -> Result<i32> {
    Err(Error::not_native(&format!("kyora {group}")))
}

pub async fn support(_args: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora support"))
}

pub async fn pages(group: &str, _args: &[String]) -> Result<i32> {
    Err(Error::not_native(&format!("kyora {group}")))
}

pub async fn mcp(_args: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora mcp"))
}
