use crate::Problem;
use futures::FutureExt;
use kyora::{Client, bindings::Cleanups};
use once_cell::race::OnceBox;
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex, PoisonError},
    time::Duration,
};
use tokio::runtime::{Builder, Handle, Runtime};

/// which process of a line of forks this is; a pid would come back
#[cfg(unix)]
mod generation {
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};

    static GENERATION: AtomicU32 = AtomicU32::new(0);
    static WATCHED: AtomicBool = AtomicBool::new(false);

    pub(super) extern "C" fn forked() {
        GENERATION.fetch_add(1, Relaxed);
    }

    /// two threads that get here at once count each fork twice, which is as good
    #[allow(unsafe_code)]
    pub(super) fn watch() -> Result<(), std::io::Error> {
        if WATCHED.load(Relaxed) {
            return Ok(());
        }
        // the handler only adds to a number, which is safe in a child
        match unsafe { libc::pthread_atfork(None, None, Some(forked)) } {
            0 => {
                WATCHED.store(true, Relaxed);
                Ok(())
            }
            code => Err(std::io::Error::from_raw_os_error(code)),
        }
    }
    pub(super) fn now() -> u32 {
        GENERATION.load(Relaxed)
    }
}

#[cfg(not(unix))]
mod generation {
    pub(super) fn watch() -> Result<(), std::io::Error> {
        Ok(())
    }
    pub(super) fn now() -> u32 {
        0
    }
}

/// What belongs to the process that made it. In a fork's child it is neither used nor dropped, so
/// that dropping it there does nothing at all: the threads behind it did not come along, its locks
/// may be held for ever, and what it stands for is still the parent's.
pub(crate) struct Local<T> {
    made: u32,
    value: Option<T>,
}

impl<T> Local<T> {
    pub(crate) fn new(value: T) -> Self {
        Self {
            made: generation::now(),
            value: Some(value),
        }
    }
    fn here(&self) -> bool {
        self.made == generation::now()
    }
    pub(crate) fn get(&self) -> Option<&T> {
        self.value.as_ref().filter(|_| self.here())
    }
    pub(crate) fn take(&mut self) -> Option<T> {
        self.here().then(|| self.value.take())?
    }
}

impl<T> Drop for Local<T> {
    fn drop(&mut self) {
        if !self.here() {
            std::mem::forget(self.value.take());
        }
    }
}

struct Node<T> {
    value: Local<T>,
    next: OnceBox<Node<T>>,
}

/// One value for each process. A list that only grows by one atomic step, because a lock could be
/// held by a thread that a fork leaves behind.
pub(crate) struct PerProcess<T>(OnceBox<Node<T>>);

impl<T> PerProcess<T> {
    pub(crate) const fn new() -> Self {
        Self(OnceBox::new())
    }
    pub(crate) fn get(&self) -> Option<&T> {
        let mut slot = &self.0;
        while let Some(node) = slot.get() {
            if let Some(value) = node.value.get() {
                return Some(value);
            }
            slot = &node.next;
        }
        None
    }
    pub(crate) fn get_or_try_init<E>(&self, make: impl Fn() -> Result<T, E>) -> Result<&T, E> {
        let mut slot = &self.0;
        loop {
            let node = slot.get_or_try_init(|| {
                Ok(Box::new(Node {
                    value: Local::new(make()?),
                    next: OnceBox::new(),
                }))
            })?;
            if let Some(value) = node.value.get() {
                return Ok(value);
            }
            slot = &node.next;
        }
    }
}

/// what connections depend on besides the server: the proxy, which certificates are trusted, the time they get
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) struct Route {
    pub(crate) proxy: Option<String>,
    pub(crate) built_in_roots: bool,
    pub(crate) roots: Option<Vec<u8>>,
    pub(crate) connect: Option<std::time::Duration>,
}

/// the one runtime of a process, and the cleanups that go on in it
pub(crate) struct Process {
    pub(crate) handle: Handle,
    pub(crate) cleanups: Cleanups,
    /// clients without a token, for the connections that sessions share
    shared: Mutex<HashMap<Route, Client>>,
    runtime: Option<Runtime>,
}

impl Process {
    fn new() -> Result<Self, Problem> {
        let build = || {
            Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("kyora")
                .enable_all()
                .build()
        };
        // without a thread tokio panics and never closes the files it has opened, so one is tried first
        let refused = |_| Err(std::io::Error::other("the system refuses a new thread"));
        let started = generation::watch()
            .and_then(|()| std::thread::Builder::new().spawn(|| ()))
            .and_then(|tried| {
                let _ = tried.join();
                std::panic::catch_unwind(build).unwrap_or_else(refused)
            });
        let runtime = started.map_err(|error| {
            Problem::internal(&format!("cannot start kyora's threads: {error}"))
        })?;
        Ok(Self {
            handle: runtime.handle().clone(),
            cleanups: Cleanups::default(),
            shared: Mutex::default(),
            runtime: Some(runtime),
        })
    }

    /// the client whose connections all sessions of this route share
    pub(crate) fn shared(
        &self,
        route: &Route,
        make: impl FnOnce() -> Result<Client, Problem>,
    ) -> Result<Client, Problem> {
        let mut shared = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(client) = shared.get(route) {
            return Ok(client.clone());
        }
        let client = make()?;
        shared.insert(route.clone(), client.clone());
        Ok(client)
    }
}

/// only one that lost the race to be the first is ever dropped
impl Drop for Process {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

static PROCESS: PerProcess<Process> = PerProcess::new();

pub(crate) fn process() -> Result<&'static Process, Problem> {
    PROCESS.get_or_try_init(Process::new)
}

/// For the end of the process: waits for the cleanups that ended calls of all sessions have left
/// behind, and for calls that were cancelled, released or closed, at most this long. A sandbox that
/// still waits in the host's queue is nobody's cleanup yet, so the host drops it first. A session
/// that has cleanups is waited for until it has none. Calls that nobody stopped just end with the
/// process, and nothing is sent for them. Blocks, so a host that answers on this thread waits for
/// [`crate::Session::settled`] first.
pub fn exit(limit: Duration) {
    let Some(process) = PROCESS.get() else { return };
    let mut settled = Box::pin(process.cleanups.settled());
    if settled.as_mut().now_or_never().is_some() {
        return;
    }
    // the limit is this thread's own, because a host can hold up the runtime and its clock
    let through = Arc::new((Mutex::new(false), Condvar::new()));
    let told = through.clone();
    process.handle.spawn(async move {
        settled.await;
        *told.0.lock().unwrap_or_else(PoisonError::into_inner) = true;
        told.1.notify_one();
    });
    let waits = through.0.lock().unwrap_or_else(PoisonError::into_inner);
    let _ = through
        .1
        .wait_timeout_while(waits, limit, |through| !*through);
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_child_neither_uses_nor_drops_what_is_its_parents() {
        let value = Arc::new(());
        let [mut taken, dropped] = [0, 1].map(|_| Local::new(value.clone()));
        let each = PerProcess::<u32>::new();
        assert_eq!(each.get_or_try_init(|| Ok::<_, ()>(1)), Ok(&1));
        assert!(taken.get().is_some());

        generation::forked();
        assert!(taken.get().is_none() && taken.take().is_none());
        drop((taken, dropped));
        assert_eq!(Arc::strong_count(&value), 3);
        assert_eq!(each.get(), None);
        assert_eq!(each.get_or_try_init(|| Ok::<_, ()>(2)), Ok(&2));
        assert_eq!(each.get(), Some(&2));
    }
}
