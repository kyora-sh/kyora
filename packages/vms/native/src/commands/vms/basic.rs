use super::Ctx;
use crate::core::output::{Error, Result};

pub async fn create(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms create"))
}

pub async fn ls(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms ls"))
}

pub async fn rm(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms rm"))
}

pub async fn rename(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms rename"))
}

pub async fn ttl(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms ttl"))
}

pub async fn resize(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms resize"))
}

pub async fn health(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms health"))
}

pub async fn nodes(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms nodes"))
}

pub async fn regions(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms regions"))
}

pub async fn usage(_ctx: &Ctx) -> Result<i32> {
    Err(Error::not_native("kyora vms usage"))
}
