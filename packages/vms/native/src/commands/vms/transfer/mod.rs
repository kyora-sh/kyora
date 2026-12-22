use super::Ctx;
use crate::core::output::{Error, Result};

pub async fn push(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms push"))
}

pub async fn pull(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms pull"))
}
