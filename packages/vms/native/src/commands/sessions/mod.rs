use crate::core::output::{Error, Result};

pub async fn main(group: &str, _args: &[String]) -> Result<i32> {
    Err(Error::not_native(&format!("kyora {group}")))
}
