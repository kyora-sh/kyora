//! stands in for the exec and transfer lanes' modules until they are on main, with their signatures

use std::path::Path;
use std::time::Instant;

use reqwest::Response;
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;

use crate::core::client::Api;
use crate::core::output::{Error, Result};

fn missing<T>() -> Result<T> {
    Err(Error::not_native("moving a session"))
}

pub mod stream {
    use super::*;

    #[derive(Clone, Default)]
    pub struct Command {
        pub cmd: Vec<String>,
        pub cwd: Option<String>,
        pub env: Option<Map<String, Value>>,
        pub timeout_seconds: Option<u64>,
    }

    pub struct Collected {
        pub code: i32,
        pub error: Option<String>,
        pub stdout: String,
        pub stderr: String,
    }

    #[derive(Clone, Copy, Default)]
    pub struct Offsets {
        pub stdout: u64,
        pub stderr: u64,
    }

    pub async fn collect(_api: &Api, _id: &str, _command: Command) -> Result<Collected> {
        missing()
    }

    pub async fn start(
        _api: &Api,
        _id: &str,
        _command: &mut Command,
        _start_by: Option<Instant>,
    ) -> Result<Response> {
        missing()
    }

    pub async fn attach(_api: &Api, _id: &str, _exec: &str, _from: Offsets) -> Result<Response> {
        missing()
    }
}

pub mod transfer {
    use super::*;

    pub struct Listing;

    impl Listing {
        pub fn retain(&mut self, _keep: impl FnMut(&str) -> bool) {}
    }

    pub async fn list_files(_dir: &Path, _git: bool) -> Result<Listing> {
        missing()
    }

    #[derive(Default)]
    pub struct UploadOptions;

    pub async fn push(
        _api: &Api,
        _id: &str,
        _listing: &Listing,
        _dest: &str,
        _options: &UploadOptions,
        _cancel: Option<&CancellationToken>,
    ) -> Result<()> {
        missing()
    }

    pub async fn pull(_api: &Api, _id: &str, _path: &str, _to: &Path) -> Result<()> {
        missing()
    }

    pub async fn extract_tar(
        _response: Response,
        _to: &Path,
        _cancel: Option<&CancellationToken>,
    ) -> Result<()> {
        missing()
    }

    pub mod history {
        use super::*;

        pub struct At {
            pub commit: String,
            pub branch: String,
        }

        pub struct HistoryOptions {
            pub depth: Option<u64>,
            pub base: Option<String>,
            pub max_bytes: u64,
            pub at: Option<At>,
        }

        pub struct History;

        pub fn git_max() -> Result<u64> {
            missing()
        }

        pub async fn prepare(
            _dir: &Path,
            _listing: &mut Listing,
            _options: &HistoryOptions,
            _cancel: Option<&CancellationToken>,
        ) -> Result<History> {
            missing()
        }

        pub async fn install(
            _api: &Api,
            _id: &str,
            _history: &History,
            _cwd: &str,
            _cancel: Option<&CancellationToken>,
        ) -> Result<()> {
            missing()
        }
    }
}
