use crate::{
    Host, Message, Problem,
    host::{Line, hidden},
    process::Local,
};
use bytes::Bytes;
use futures::{Stream, StreamExt, stream::BoxStream};
use http::HeaderMap;
use kyora::{Entry, bindings::Owed};
use serde_json::Value;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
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

/// A sandbox that the caller has not taken yet. When it is dropped or released and this call made
/// it, it is deleted.
pub struct Placed(Local<Owed>);

impl Placed {
    pub(crate) fn new(owed: Owed) -> Self {
        Self(Local::new(owed))
    }
    /// the sandbox as the server sent it, nothing once it is kept or released
    pub fn body(&self) -> Option<&Bytes> {
        Some(&self.0.get()?.sandbox().body)
    }
    /// the caller has it now
    pub fn keep(&mut self) {
        if let Some(owed) = self.0.take() {
            owed.keep();
        }
    }
    pub fn release(&mut self) {
        drop(self.0.take());
    }
}

enum Chunks {
    Idle(BoxStream<'static, Result<Bytes, Problem>>),
    Reading,
    /// closed before its end, which the next reader has to hear
    Closed,
    Over,
}

struct Open {
    chunks: Mutex<Chunks>,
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
            chunks: Mutex::new(Chunks::Idle(chunks.boxed())),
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

    /// Posts `Settled` once the cleanups of the stream and of its call are through. After a cancel
    /// call `close` first, and after either ask when no `next` runs any more.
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

impl Open {
    fn lock(&self) -> MutexGuard<'_, Chunks> {
        self.chunks.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn next(self: Arc<Self>, host: Arc<dyn Host>) {
        let scope = self.line.scope();
        // before it takes the chunks: a session that closes in between waits for this read
        let (handle, counted) = (scope.handle.clone(), scope.running.count());
        let chunks = std::mem::replace(&mut *self.lock(), Chunks::Reading);
        handle.spawn(async move {
            host.post(Message::Ended(self.read(chunks).await));
            drop(counted);
        });
    }

    async fn read(&self, chunks: Chunks) -> Result<Output, Problem> {
        let mut chunks = match chunks {
            Chunks::Idle(chunks) => chunks,
            Chunks::Reading => return Err(Problem::internal("the stream is being read already")),
            ended @ (Chunks::Closed | Chunks::Over) => {
                *self.lock() = Chunks::Over;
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
            *state = Chunks::Idle(chunks);
        } else {
            // a chunk that came with the close is not the end, and the next reader hears so
            *state = if more { Chunks::Closed } else { Chunks::Over };
            drop(state);
            drop(chunks);
            self.line.owe_sources();
        }
        next.transpose().map(Output::Chunk)
    }

    fn close(&self) {
        // a session that closes meanwhile waits for what follows, and so does `settled`
        let _counted = self.line.scope().running.count();
        let _owed = self.line.cleanups().count();
        self.closed.cancel();
        let mut state = self.lock();
        if let Chunks::Idle(chunks) = &mut *state {
            let _runtime = self.line.scope().handle.enter();
            let chunks = std::mem::replace(chunks, futures::stream::empty().boxed());
            *state = Chunks::Closed;
            drop(state);
            drop(chunks);
            self.line.owe_sources();
        }
    }
}

hidden!(Output, Placed, Reading);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::Scope;
    use futures::FutureExt;
    use kyora::bindings::Cleanups;
    use std::{sync::Barrier, thread, time::Duration};

    struct Nobody;
    impl Host for Nobody {
        fn post(&self, _: Message) {}
    }

    /// says that it is being dropped, and is only through once it may go on
    struct Slow(Arc<Barrier>);
    impl Drop for Slow {
        fn drop(&mut self) {
            self.0.wait();
            self.0.wait();
        }
    }

    fn busy(cleanups: &Cleanups) -> bool {
        cleanups.idle().now_or_never().is_none()
    }

    /// a stream that no session watches, so nothing else is counted
    fn alone(chunks: BoxStream<'static, Result<Bytes, Problem>>, scope: &Arc<Scope>) -> Arc<Open> {
        Arc::new(Open {
            chunks: Mutex::new(Chunks::Idle(chunks)),
            closed: CancellationToken::new(),
            line: Line::new(Arc::new(Nobody), scope),
        })
    }

    #[test]
    fn a_read_and_a_close_are_counted_before_the_stream_changes() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let scope = Arc::new(Scope {
            handle: runtime.handle().clone(),
            cleanups: Cleanups::default(),
            running: Cleanups::default(),
            closed: Default::default(),
            patience: Duration::from_secs(1),
        });

        let open = alone(futures::stream::pending().boxed(), &scope);
        thread::scope(|threads| {
            let held = open.lock();
            threads.spawn(|| open.clone().next(Arc::new(Nobody)));
            // it waits for the chunks now
            let counted = (0..500).any(|_| {
                thread::sleep(Duration::from_millis(2));
                busy(&scope.running)
            });
            drop(held);
            assert!(counted);
        });
        open.close();
        runtime.block_on(scope.running.idle());

        let steps = Arc::new(Barrier::new(2));
        let slow = Slow(steps.clone());
        let chunks = futures::stream::pending().inspect(move |_| {
            let _ = &slow;
        });
        let open = alone(chunks.boxed(), &scope);
        let owed = open.line.cleanups();
        assert!(!busy(&scope.running) && !busy(owed));
        thread::scope(|threads| {
            threads.spawn(|| open.close());
            steps.wait();
            let counted = (busy(&scope.running), busy(owed));
            steps.wait();
            assert_eq!(counted, (true, true));
        });
        assert!(!busy(&scope.running) && !busy(owed));
    }
}
