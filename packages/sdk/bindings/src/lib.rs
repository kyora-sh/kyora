//! What the Python and Node packages share on top of the Rust SDK. It knows neither language: a
//! package implements [`Host`], passes JSON and bytes in and gets [`Message`]s back.
//!
//! | method | arguments besides `timeoutMs`, `endsInMs`, `retry` and `headers` | ends with |
//! |---|---|---|
//! | `request` | `operation`, `path`, `query`, `contentType`, `body` or [`Given`] | [`Output::Answer`] |
//! | `open` | the same | [`Output::Stream`] |
//! | `fetch` | the same, over the host's own client | [`Output::Fetched`] |
//! | `delete` | `operation`, `path`, `query` | [`Output::Deleted`] |
//! | `create` | `body`, `seconds`, `idempotencyKey`, `report` | [`Output::Sandbox`] |
//! | `restore` | the same, `intervalMs`, `wait` | [`Output::Sandbox`] |
//! | `snapshot` | `sandbox`, `body`, `intervalMs`, `wait`, `report` | [`Output::Json`] |
//! | `wait` | `id` or `seen`, `intervalMs`, `report` | [`Output::Json`] |
//! | `exec` | `sandbox`, `run` or `attach`, `from`, `maxOutputBytes`, `reattachWindowMs`, `idleMs`, `cancelOnAbort`, `output` | [`Output::Exited`] |
//! | `upload` | `sandbox` and `dest`, or `bucket` and `key`, `contentType`, [`Given`] | [`Output::Json`] |
//! | `download` | `sandbox`, `paths` | [`Output::Entries`] |
//!
//! `Ended` comes at once, except for these cleanups, which it waits for. All others go on in the
//! background: [`Call::settled`], [`Reading::settled`] and [`Session::settled`] tell when they are
//! through.
//!
//! | what a call still owes | an error | the deadline | a cancel | the host failed |
//! |---|---|---|---|---|
//! | a ticket of its own | 5 s, up to the deadline | no | 5 s, up to the deadline | 5 s, up to the deadline |
//! | a sandbox of its own | 30 s, up to the deadline | no | 30 s, up to the deadline | no |
//! | a command to cancel | | | 5 s, up to the deadline | |
//! | an upload to abort | 5 s, up to the deadline | no | no | 5 s, up to the deadline |
//! | a source to close, a callback to end | no | no | no | no |
//!
//! A call that is released, or that ends with its session, waits for none of them, and its command
//! goes on. From a cancel, a release or a close until its `Ended`, a call counts as a cleanup itself.
//!
//! `Ended` is not always the last message of a call: a host answers what it is asked until `Settled`,
//! because cleanups use the caller's own client and close its sources too.
//!
//! A host keeps its process alive from `start` and `Reading::next` until their `Ended`, and from
//! `settled` until `Settled`. When the process ends by itself, it calls [`exit`] first.
//!
//! In a fork's child nothing that the parent made can be used, and dropping it there does nothing.
//! Only a [`Session`] goes on, with connections of its own. A host makes sessions and starts calls
//! only while no other thread can fork the process without an exec after it: a child that is forked
//! while the threads are being started may wait for them for ever. On macOS a thread that has
//! waited in a channel of `std` or in `thread::park` before the fork crashes when it does so again
//! in the child, so a host that blocks waits on a `Condvar`.

mod args;
mod host;
mod output;
mod problem;
mod process;
mod session;

pub use host::{Answer, Ask, Batch, Host, Message, Payload, Reply, Request};
pub use kyora::{
    Entry,
    bindings::{Event, Seen, Stdio},
};
pub use output::{Output, Placed, Reading, Returned};
pub use problem::Problem;
pub use process::exit;
pub use session::{Call, Given, Session};
