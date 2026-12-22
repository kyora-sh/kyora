use super::vms::Ctx;
use crate::core::output::{Error, Result};

pub async fn login(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora login"))
}

pub async fn logout(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora logout"))
}

pub async fn whoami(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora whoami"))
}

pub async fn org(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora org"))
}
