#![doc = include_str!("../README.md")]

use serde::{Deserialize, Deserializer};
use std::time::Duration;

macro_rules! redacted_debug {
    ($($name:ty),+ $(,)?) => {$(
        impl std::fmt::Debug for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.debug_struct(stringify!($name)).finish_non_exhaustive()
            }
        }
    )+};
}

#[cfg(any(feature = "cli", feature = "terminal"))]
#[macro_use]
mod answers;
#[cfg(feature = "bindings")]
pub mod bindings;
#[cfg(feature = "cli")]
mod cause;
#[cfg(feature = "cli")]
pub mod cli;
mod error;
mod exec;
mod files;
mod http;
mod resources;
mod sandbox;
mod storage;
#[cfg(feature = "terminal")]
pub mod terminal;
mod transfer;
#[cfg(feature = "transfer")]
pub mod transfers;

#[rustfmt::skip]
pub mod wire;
#[cfg(feature = "zstd")]
pub mod zstd;

pub use self::http::{
    Answer, Body, ByteStream, CallOptions, CancellationToken, Client, ClientOptions, Headers,
    Input, Retry, RetryOptions, UsageOptions,
};
#[cfg(feature = "cli")]
pub use cause::{Transport, TransportKind};
pub use error::{Class, Detached, Error};
pub use exec::{Exec, ExecEvent, ExecOptions, ExecResult, ExecStream, Offsets, Truncated};
pub use files::{Entry, File, Files};
pub use resources::{Domains, Networks, Pages, Ports, Scope, Secrets, Tokens};
pub use sandbox::{
    ListOptions, ListPage, Placement, Progress, ProgressCallback, SandboxRef, Sandboxes, Snapshots,
    TicketOptions, WaitOptions,
};
pub use storage::{
    AuditOptions, Buckets, CreateBucketOptions, DeleteBucketOptions, ObjectInfo, ObjectListOptions,
    ObjectPage, Objects, Storage, StorageKeys,
};
pub use transfer::{Upload, UploadOptions};
pub use wire::{DEFAULT_BASE_URL, SPEC_VERSION};

pub const CREATE_TIMEOUT: Duration = Duration::from_secs(120);
pub const QUEUE_GRACE: Duration = Duration::from_secs(60);
pub const POLL_TIMEOUT: Duration = Duration::from_secs(3600);
pub const TRANSFER_TIMEOUT: Duration = Duration::from_secs(600);
pub const STREAM_TIMEOUT: Option<Duration> = None;
pub const EXEC_START_TIMEOUT: Duration = Duration::from_secs(120);
pub const EXEC_ATTACH_TIMEOUT: Duration = Duration::from_secs(30);
pub const EXEC_IDLE: Duration = Duration::from_secs(60);
pub const REATTACH_WINDOW: Duration = Duration::from_secs(120);

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub type Result<T, E = Error> = std::result::Result<T, E>;
