#![doc = include_str!("../README.md")]

mod error;
mod exec;
mod files;
mod http;
mod resources;
mod sandbox;
mod storage;
mod transfer;
pub use files::*;
pub use resources::*;
use std::time::Duration;
pub use storage::*;
pub use transfer::{Upload, UploadOptions};

pub const CREATE_TIMEOUT: Duration = Duration::from_secs(120);
pub const QUEUE_GRACE: Duration = Duration::from_secs(60);
pub const POLL_TIMEOUT: Duration = Duration::from_secs(3600);
pub const TRANSFER_TIMEOUT: Duration = Duration::from_secs(600);
pub const STREAM_TIMEOUT: Option<Duration> = None;
pub const EXEC_START_TIMEOUT: Duration = Duration::from_secs(120);
pub const EXEC_ATTACH_TIMEOUT: Duration = Duration::from_secs(30);
pub const EXEC_IDLE: Duration = Duration::from_secs(60);
pub const REATTACH_WINDOW: Duration = Duration::from_secs(120);

#[rustfmt::skip]
pub mod wire;

pub use error::*;
pub use exec::*;
pub use http::*;
pub use sandbox::*;
pub use tokio_util::sync::CancellationToken;
pub use wire::{DEFAULT_BASE_URL, ERROR_CODES, OPERATIONS, SPEC_VERSION};

use serde::{Deserialize, Deserializer};

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub type Result<T, E = Error> = std::result::Result<T, E>;
