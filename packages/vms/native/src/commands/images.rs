use super::vms::Ctx;
use crate::core::output::{Error, Result};

/// `kyora image …`
pub async fn main(_args: &[String]) -> Result<i32> {
    Err(Error::not_native("kyora image"))
}

/// `kyora vms images`, the fleet's list and rebuilds, and `kyora vms image …`
pub async fn vms(ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native(&format!("kyora vms {}", ctx.verb)))
}
