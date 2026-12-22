use super::Ctx;
use crate::core::output::{Error, Result};

pub async fn shell(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms shell"))
}

pub async fn attach(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms attach"))
}

pub async fn new(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms new"))
}
