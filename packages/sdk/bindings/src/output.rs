use crate::{
    Host, Message, Problem,
    host::{Line, Source, hidden},
    process::Local,
};
use bytes::Bytes;
use futures::{Stream, StreamExt, stream::BoxStream};
use http::HeaderMap;
use kyora::{
    Entry,
    bindings::{Counted, Owed},
};
use serde_json::Value;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

/// What a call ends with. One that is not taken has only to be dropped.
pub enum Output {
    /// JSON as the server sent it
    Json(Bytes),
    Answer {
        status: u16,
        headers: HeaderMap,
        body: Bytes,
    },
    Stream {
        status: u16,
        headers: HeaderMap,
        body: Reading,
    },
    /// an answer of the host's own client, whose body the host reads and closes on its own
    Fetched {
        status: u16,
        headers: HeaderMap,
        body: Returned,
    },
    /// false when there was nothing to delete
    Deleted(bool),
    Sandbox(Placed),
    Exited {
        /// `exit`, the exit frame as the server sent it, `truncated`, `execId` and `key`
        data: Value,
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
    Entries(Vec<Entry>),
    /// what `Reading::next` gives, nothing at the end
    Chunk(Option<Bytes>),
}

/// A source that the host gets back. One that is not taken has only to be dropped: the host is asked
/// to close it.
pub struct Returned(Local<Source>);

impl Returned {
    pub(crate) fn new(source: Source) -> Self {
        Self(Local::new(source))
    }
    /// its number, once: from then on the host closes it
    pub fn take(&mut self) -> Option<u64> {
        self.0.take().map(Source::give_back)
    }
}

/// A sandbox that the caller has not taken yet. When it is dropped or released and this call made
/// it, it is deleted.
pub struct Placed(Local<(Owed, Handle)>);

impl Placed {
    pub(crate) fn new(owed: Owed, handle: Handle) -> Self {
        Self(Local::new((owed, handle)))
    }
    /// the sandbox as the server sent it, nothing once it is kept or released
    pub fn body(&self) -> Option<&Bytes> {
        Some(&self.0.get()?.0.sandbox().body)
    }
    /// the caller has it now
    pub fn keep(&mut self) {
        if let Some((owed, _)) = self.0.take() {
            owed.keep();
        }
    }
    /// the delete runs on this crate's threads, also when the caller has a runtime of its own
    pub fn release(&mut self) {
        if let Some((owed, handle)) = self.0.take() {
            let _runtime = handle.enter();
            drop(owed);
        }
    }
}

impl Drop for Placed {
    fn drop(&mut self) {
        self.release();
    }
}

enum Chunks {
    Idle(BoxStream<'static, Result<Bytes, Problem>>),
    Reading,
    /// closed before its end, which the next reader has to hear
    Closed,
    Over,
}

struct State {
    chunks: Chunks,
    /// the reads whose `Ended` has not been posted yet
    reads: usize,
    /// what a close leaves to them, so that `settled` waits for their ends
    owed: Option<Counted>,
}

struct Open {
    state: Mutex<State>,
    closed: CancellationToken,
    line: Line,
}

/// A stream for the host, which asks for each chunk. A cancel or the deadline of the call that opened
/// it holds for it too, and it ends with its session.
pub struct Reading(Local<Arc<Open>>);

impl Reading {
    pub(crate) fn new(
        chunks: impl Stream<Item = Result<Bytes, Problem>> + Send + 'static,
        line: &Line,
    ) -> Self {
        let open = Arc::new(Open {
            state: State::new(chunks.boxed()),
            closed: line.scope().closed.child_token(),
            line: line.clone(),
        });
        let (closed, watched) = (open.closed.clone(), Arc::downgrade(&open));
        let counted = line.scope().running.count();
        line.scope().handle.spawn(async move {
            closed.cancelled().await;
            if let Some(open) = watched.upgrade() {
                open.close();
            }
            drop(counted);
        });
        Self(Local::new(open))
    }

    /// The host gets one `Ended` with a chunk. One at a time.
    pub fn next(&self, host: Arc<dyn Host>) {
        match self.0.get() {
            Some(open) => open.clone().next(host),
            None => host.post(Message::Ended(Err(Problem::elsewhere()))),
        }
    }

    /// Lets go of the connection. A `next` that runs, or the next one, ends as cancelled with the reason
    /// "released".
    pub fn close(&self) {
        if let Some(open) = self.0.get() {
            open.close();
        }
    }

    /// Posts `Settled` once the cleanups of the stream and of its call are through. Call `close` first,
    /// also after a cancel: a `next` that still runs then has its `Ended` before it.
    pub fn settled(&self, host: Arc<dyn Host>) {
        match self.0.get() {
            Some(open) => open.line.settled(host),
            None => host.post(Message::Settled),
        }
    }
}

impl Drop for Reading {
    fn drop(&mut self) {
        self.close();
    }
}

impl State {
    fn new(chunks: BoxStream<'static, Result<Bytes, Problem>>) -> Mutex<Self> {
        Mutex::new(Self {
            chunks: Chunks::Idle(chunks),
            reads: 0,
            owed: None,
        })
    }
}

impl Open {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn next(self: Arc<Self>, host: Arc<dyn Host>) {
        let scope = self.line.scope();
        // before it takes the chunks: a session that closes in between waits for this read
        let (handle, counted) = (scope.handle.clone(), scope.running.count());
        let mut state = self.lock();
        state.reads += 1;
        let chunks = std::mem::replace(&mut state.chunks, Chunks::Reading);
        drop(state);
        handle.spawn(async move {
            host.post(Message::Ended(self.read(chunks).await));
            let mut state = self.lock();
            state.reads -= 1;
            let last = state.reads == 0;
            let owed = state.owed.take_if(|_| last);
            drop(state);
            drop((owed, counted));
        });
    }

    async fn read(&self, chunks: Chunks) -> Result<Output, Problem> {
        let mut chunks = match chunks {
            Chunks::Idle(chunks) => chunks,
            Chunks::Reading => return Err(Problem::internal("the stream is being read already")),
            ended @ (Chunks::Closed | Chunks::Over) => {
                self.lock().chunks = Chunks::Over;
                return match ended {
                    Chunks::Closed => Err(self.line.scope().cut("released")),
                    _ => Ok(Output::Chunk(None)),
                };
            }
        };
        let next = tokio::select! {
            biased;
            _ = self.closed.cancelled() => Some(Err(self.line.scope().cut("released"))),
            next = chunks.next() => next,
        };
        let mut state = self.lock();
        let (more, closed) = (matches!(next, Some(Ok(_))), self.closed.is_cancelled());
        if more && !closed {
            state.chunks = Chunks::Idle(chunks);
        } else {
            // a chunk that came with the close is not the end, and the next reader hears so
            state.chunks = if more { Chunks::Closed } else { Chunks::Over };
            drop(state);
            drop(chunks);
            self.line.owe_sources();
        }
        next.transpose().map(Output::Chunk)
    }

    fn close(&self) {
        // a session that closes meanwhile waits for what follows, and so does `settled`
        let _counted = self.line.scope().running.count();
        let mut owed = Some(self.line.cleanups().count());
        self.closed.cancel();
        let mut state = self.lock();
        if state.reads > 0 && state.owed.is_none() {
            state.owed = owed.take();
        }
        if let Chunks::Idle(chunks) = &mut state.chunks {
            let _runtime = self.line.scope().handle.enter();
            let chunks = std::mem::replace(chunks, futures::stream::empty().boxed());
            state.chunks = Chunks::Closed;
            drop(state);
            drop(chunks);
            self.line.owe_sources();
        }
    }
}

hidden!(Output, Placed, Reading, Returned);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::Scope;
    use futures::{FutureExt, stream};
    use kyora::bindings::Cleanups;
    use std::{sync::Barrier, thread, time::Duration};
    use tokio::runtime::Runtime;

    /// says that it is being told of an end, and is only through once it may go on
    struct Slow(Barrier);
    impl Host for Slow {
        fn post(&self, _: Message) {
            self.0.wait();
            self.0.wait();
        }
    }

    fn slow() -> Arc<Slow> {
        Arc::new(Slow(Barrier::new(2)))
    }

    fn busy(cleanups: &Cleanups) -> bool {
        cleanups.idle().now_or_never().is_none()
    }

    fn soon(check: impl Fn() -> bool) -> bool {
        (0..5000).any(|_| {
            thread::sleep(Duration::from_millis(2));
            check()
        })
    }

    fn scope(runtime: &Runtime) -> Arc<Scope> {
        Arc::new(Scope {
            handle: runtime.handle().clone(),
            cleanups: Cleanups::default(),
            running: Cleanups::default(),
            closed: Default::default(),
            patience: Duration::from_secs(1),
        })
    }

    /// a stream that no session watches, so nothing else is counted
    fn alone(chunks: BoxStream<'static, Result<Bytes, Problem>>, scope: &Arc<Scope>) -> Arc<Open> {
        Arc::new(Open {
            state: State::new(chunks),
            closed: CancellationToken::new(),
            line: Line::new(slow(), scope),
        })
    }

    #[test]
    fn a_read_and_a_close_are_counted_before_the_stream_changes() {
        let runtime = Runtime::new().unwrap();
        let scope = scope(&runtime);
        for closes in [false, true] {
            let (open, host) = (alone(stream::pending().boxed(), &scope), slow());
            let owed = open.line.cleanups();
            thread::scope(|threads| {
                let held = open.lock();
                threads.spawn(|| match closes {
                    true => open.close(),
                    false => open.clone().next(host.clone()),
                });
                // it waits for the lock now
                let counted = soon(|| busy(&scope.running) && busy(owed) == closes);
                drop(held);
                assert!(counted);
            });
            if !closes {
                open.close();
                host.0.wait();
                host.0.wait();
            }
            runtime.block_on(async { tokio::join!(scope.running.idle(), owed.idle()) });
        }
    }

    #[test]
    fn a_closed_stream_is_settled_only_after_the_end_of_a_read_that_ran() {
        let runtime = Runtime::new().unwrap();
        let scope = scope(&runtime);
        let chunk = || stream::iter([Ok(Bytes::from("a"))]).boxed();
        // the read ends by the close, or has its chunk already and has not said so
        for (chunks, before) in [(stream::pending().boxed(), true), (chunk(), false)] {
            let (open, host) = (alone(chunks, &scope), slow());
            let owed = open.line.cleanups();
            open.clone().next(host.clone());
            if before {
                open.close();
            }
            host.0.wait();
            if !before {
                assert!(!busy(owed));
                open.close();
            }
            let waits = busy(owed);
            host.0.wait();
            assert!(waits);
            runtime.block_on(owed.idle());
        }
    }

    #[test]
    fn a_reader_that_is_refused_leaves_the_close_to_the_first() {
        let runtime = Runtime::new().unwrap();
        let scope = scope(&runtime);
        let open = alone(stream::pending().boxed(), &scope);
        let hosts = [slow(), slow()];
        for host in &hosts {
            open.clone().next(host.clone());
        }
        open.close();
        let [first, refused] = hosts;
        refused.0.wait();
        refused.0.wait();
        assert!(soon(|| open.lock().reads == 1));
        let waits = busy(open.line.cleanups());
        first.0.wait();
        first.0.wait();
        assert!(waits);
        runtime.block_on(open.line.cleanups().idle());
    }
}
