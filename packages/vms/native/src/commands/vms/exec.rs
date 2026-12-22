use super::Ctx;
use crate::core::output::{Error, Result};

pub async fn exec(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms exec"))
}
