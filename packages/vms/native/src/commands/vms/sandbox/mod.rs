use super::Ctx;
use crate::core::output::{Error, Result};

pub async fn expose(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms expose"))
}

pub async fn unexpose(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms unexpose"))
}

pub async fn domain(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms domain"))
}

/// snapshot, snapshots and restore
pub async fn snapshot(ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native(&format!("kyora vms {}", ctx.verb)))
}

pub async fn network(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms network"))
}

pub async fn networks(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms networks"))
}

pub async fn share(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms share"))
}

pub async fn desktop(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms desktop"))
}

pub async fn screenshot(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms screenshot"))
}

pub async fn computer(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms computer"))
}

pub async fn completion(_positionals: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora vms completion"))
}

pub async fn complete(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms __complete"))
}

pub async fn storage(_args: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora vms storage"))
}

pub async fn tokens(_args: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora vms tokens"))
}

pub async fn top(_args: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora top"))
}
