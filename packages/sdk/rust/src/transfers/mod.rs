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

    #[test]
    fn a_refusal_whose_body_never_came_is_not_tried_again() {
        let lost = Error::timeout("uploadPart");
        assert!(again(&lost, 0).is_some() && again(&lost, RETRIES).is_none());
        let refused = Error {
            incomplete_body: true,
            ..lost
        };
        assert!(again(&refused, 0).is_none() && !refused.cut_off());
    }
}
