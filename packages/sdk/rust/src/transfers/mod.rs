//! Bulk uploads and downloads of a sandbox's files with bounded memory, for the kyora CLI.
//! Behind the `transfer` feature; it may change in any release.

mod feed;
mod plan;
mod push;
mod ranged;
mod spool;

pub use feed::Feed;
pub use plan::{AUTO_SHARDS, Item, MAX_SHARDS, SHARD_BYTES, Shard, auto_shards, plan};
pub use push::{
    Archive, Attempt, Hooks, PartProgress, PushOptions, Pushed, Route, Sent, Started, Step,
    parts_in_flight,
};
pub use ranged::{Download, DownloadOptions, Reader, UseRanges};

use crate::{Client, Error};
use std::time::Duration;

/// further tries for a part or a window that failed on the way
const RETRIES: u32 = 3;

#[derive(Clone, Copy, Debug)]
pub struct Transfers<'a>(&'a Client);

impl Client {
    pub fn transfers(&self) -> Transfers<'_> {
        Transfers(self)
    }
}

/// the wait before retry `attempt` (from 0) of a part or a window, if it gets one
fn again(error: &Error, attempt: u32) -> Option<Duration> {
    let worth = error.unanswered() || error.status >= 500 || matches!(error.status, 408 | 429);
    (worth && !error.refused && attempt < RETRIES).then(|| Duration::from_millis(500 << attempt))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CallOptions, ClientOptions, Input};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[tokio::test]
    async fn a_refusal_whose_body_never_comes_is_not_tried_again() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client::new(ClientOptions {
            base_url: format!("http://{}", listener.local_addr().unwrap()),
            retry: None,
            ..Default::default()
        });
        let client = client.unwrap();
        let call = || CallOptions {
            timeout: Some(Duration::from_millis(500)),
            ..Default::default()
        };
        for (head, lost) in [
            ("", true),
            ("HTTP/1.1 413 Too Large\r\ncontent-length: 9\r\n\r\n", false),
        ] {
            let asked = client.json::<serde_json::Value>("getMe", Input::default(), call());
            let serve = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                assert!(socket.read(&mut [0; 4096]).await.unwrap() > 0);
                socket.write_all(head.as_bytes()).await.unwrap();
                socket
            };
            let (asked, _socket) = tokio::join!(asked, serve);
            let error = asked.unwrap_err();
            assert_eq!(error.code, "timeout");
            assert_eq!((again(&error, 0).is_some(), error.cut_off()), (lost, lost));
            assert!(again(&error, RETRIES).is_none());
        }
    }
}
