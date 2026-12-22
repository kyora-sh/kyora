//! stands in for the transfer lane's module until it is pushed, with its signatures

use std::path::Path;

use reqwest::Response;
use tokio_util::sync::CancellationToken;

use crate::core::client::Api;
use crate::core::output::{Error, Result};

fn missing<T>() -> Result<T> {
    Err(Error::not_native("moving a session"))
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
