//! The addon of `@kyora-sh/sdk`: hands the calls of the TypeScript side to `kyora-bindings` and its
//! messages back, all through one function per environment. It never asks for the caller's `fetch`:
//! calls that need it stay in TypeScript.

mod message;

use bytes::Bytes;
use kyora_bindings::{Answer, Call, Given, Host, Message, Output};
use message::Things;
use napi::{
    Either, Env, Status,
    bindgen_prelude::{Function, Uint8Array},
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError, Weak},
};

type Wake = ThreadsafeFunction<(), (), Things, Status, false, true>;

fn lock<T>(held: &Mutex<T>) -> MutexGuard<'_, T> {
    held.lock().unwrap_or_else(PoisonError::into_inner)
}

/// what the crate has said and the environment has not heard yet
#[derive(Default)]
struct Unheard {
    messages: Vec<(u32, Message)>,
    /// the environment was woken and will come for them
    woken: bool,
    /// the environment is gone
    closed: bool,
}

struct Started {
    call: Call,
    /// its answer is wanted as text
    text: bool,
    /// it leaves nothing behind, so its end is its last message
    last: bool,
}

/// what only the environment's own thread touches
#[derive(Default)]
struct Held {
    calls: HashMap<u32, Started>,
    replies: HashMap<(u32, u64), kyora_bindings::Reply>,
    /// opened, and not asked for yet
    streams: HashMap<u32, kyora_bindings::Reading>,
    sessions: HashMap<u32, Weak<kyora_bindings::Session>>,
    last: u32,
}

#[derive(Default)]
struct Inbox {
    unheard: Mutex<Unheard>,
    held: Mutex<Held>,
}

impl Inbox {
    fn take(&self) -> Things {
        let messages = {
            let mut unheard = lock(&self.unheard);
            unheard.woken = false;
            std::mem::take(&mut unheard.messages)
        };
        let mut held = lock(&self.held);
        let mut all = Vec::with_capacity(messages.len() * 5);
        for (call, message) in messages {
            all.extend(match message {
                Message::Ended(ended) => {
                    let started = held.calls.get(&call);
                    let text = started.is_some_and(|started| started.text);
                    if started.is_some_and(|started| started.last) {
                        held.calls.remove(&call);
                    }
                    match ended {
                        Ok(Output::Stream { status, body, .. }) => {
                            held.streams.insert(call, body);
                            message::opened(call, status)
                        }
                        ended => message::ended(call, ended, text),
                    }
                }
                Message::Ask { id, ask, reply } => {
                    held.replies.insert((call, id), reply);
                    message::asked(call, id, ask)
                }
                Message::Withdrawn(id) => message::withdrawn(call, id),
                Message::Settled => message::settled(call),
            });
        }
        all
    }

    /// The environment ends: nobody hears anything any more, and what was not heard is dropped.
    fn close(&self) {
        let messages = {
            let mut unheard = lock(&self.unheard);
            unheard.closed = true;
            std::mem::take(&mut unheard.messages)
        };
        let held = std::mem::take(&mut *lock(&self.held));
        for session in held.sessions.values().filter_map(Weak::upgrade) {
            session.close(Arc::new(Nobody));
        }
        drop((messages, held));
    }
}

struct Line {
    inbox: Arc<Inbox>,
    wake: Wake,
}

/// posts the messages of one call, under the number the TypeScript side gave it
struct Numbered {
    call: u32,
    line: Arc<Line>,
}

impl Host for Numbered {
    fn post(&self, message: Message) {
        {
            let mut unheard = lock(&self.line.inbox.unheard);
            if unheard.closed {
                drop(unheard);
                return drop(message);
            }
            unheard.messages.push((self.call, message));
            if std::mem::replace(&mut unheard.woken, true) {
                return;
            }
        }
        let wake = &self.line.wake;
        wake.call((), ThreadsafeFunctionCallMode::NonBlocking);
    }
}

/// a host for what nobody waits for any more
struct Nobody;

impl Host for Nobody {
    fn post(&self, _: Message) {}
}

/// A stream the crate opened. One that nobody holds any more is closed.
#[napi]
pub struct Reading {
    reading: kyora_bindings::Reading,
    line: Arc<Line>,
}

#[napi]
impl Reading {
    /// asks for the next chunk, which comes as the end of call `call`
    #[napi]
    pub fn next(&self, call: u32) {
        let line = self.line.clone();
        self.reading.next(Arc::new(Numbered { call, line }));
    }
    #[napi]
    pub fn close(&self) {
        self.reading.close();
    }
}

/// what one environment has of the addon
#[napi]
pub struct Bridge {
    line: Arc<Line>,
}

#[napi]
impl Bridge {
    /// `post` gets five things for each message: the call, the kind and what goes with it
    #[napi(constructor)]
    pub fn new(env: Env, post: Function<Things, ()>) -> napi::Result<Self> {
        let inbox = Arc::new(Inbox::default());
        let (heard, last) = (inbox.clone(), inbox.clone());
        let wake = post
            .build_threadsafe_function::<()>()
            .weak::<true>()
            .build_callback(move |_| Ok(heard.take()))?;
        env.add_env_cleanup_hook((), move |()| last.close())?;
        let line = Arc::new(Line { inbox, wake });
        Ok(Self { line })
    }
    #[napi]
    pub fn session(&self, config: String, roots: Option<Uint8Array>) -> napi::Result<Session> {
        let session = kyora_bindings::Session::new(config.as_bytes(), roots.as_deref())
            .map_err(|problem| napi::Error::from_reason(problem.data.to_string()))?;
        let session = Arc::new(session);
        let mut held = lock(&self.line.inbox.held);
        while held.sessions.contains_key(&held.last) {
            held.last = held.last.wrapping_add(1);
        }
        let id = held.last;
        held.sessions.insert(id, Arc::downgrade(&session));
        let line = self.line.clone();
        Ok(Session { id, session, line })
    }
    /// whether the process has to stay alive for what runs here
    #[allow(unsafe_code)]
    #[napi]
    pub fn hold(&self, env: Env, held: bool) -> napi::Result<()> {
        let wake = self.line.wake.raw();
        // SAFETY: this is the thread of the environment that made the function, and it lives as long as `line`
        let status = unsafe {
            if held {
                napi::sys::napi_ref_threadsafe_function(env.raw(), wake)
            } else {
                napi::sys::napi_unref_threadsafe_function(env.raw(), wake)
            }
        };
        napi::check_status!(status)
    }
    /// what `post` has not been given yet
    #[napi]
    pub fn take(&self) -> Things {
        self.line.inbox.take()
    }
    #[napi]
    pub fn cancel(&self, call: u32) {
        if let Some(started) = lock(&self.line.inbox.held).calls.get(&call) {
            started.call.cancel();
        }
    }
    #[napi]
    pub fn settled(&self, call: u32) {
        if let Some(started) = lock(&self.line.inbox.held).calls.remove(&call) {
            started.call.settled();
        }
    }
    #[napi]
    pub fn done(&self, call: u32, ask: f64) {
        self.answer(call, ask, Answer::Done);
    }
    #[napi]
    pub fn failed(&self, call: u32, ask: f64) {
        self.answer(call, ask, Answer::Failed);
    }
    #[napi]
    pub fn chunk(&self, call: u32, ask: f64, chunk: Option<Uint8Array>) {
        let chunk = chunk.map(|chunk| Bytes::copy_from_slice(&chunk));
        self.answer(call, ask, Answer::Chunk(chunk));
    }
    fn answer(&self, call: u32, ask: f64, answer: Answer) {
        let reply = lock(&self.line.inbox.held)
            .replies
            .remove(&(call, ask as u64));
        if let Some(reply) = reply {
            reply.answer(answer);
        }
    }
}

/// One client. Its calls hold it on the TypeScript side until they have ended.
#[napi]
pub struct Session {
    id: u32,
    session: Arc<kyora_bindings::Session>,
    line: Arc<Line>,
}

#[napi]
impl Session {
    /// starts a call, or answers at once what is wrong with its arguments
    #[napi]
    pub fn start(
        &self,
        call: u32,
        method: String,
        arguments: String,
        given: Option<Either<Uint8Array, f64>>,
        text: bool,
        last: bool,
    ) -> Option<String> {
        let given = match given {
            None => Given::Nothing,
            Some(Either::A(bytes)) => Given::Bytes(Bytes::copy_from_slice(&bytes)),
            Some(Either::B(source)) => Given::Source(source as u64),
        };
        let line = self.line.clone();
        let host = Arc::new(Numbered { call, line });
        match self.session.start(&method, arguments.into(), given, host) {
            Ok(started) => {
                let started = Started {
                    call: started,
                    text,
                    last,
                };
                lock(&self.line.inbox.held).calls.insert(call, started);
                None
            }
            Err(problem) => Some(problem.data.to_string()),
        }
    }
    /// a stream that a call has opened
    #[napi]
    pub fn reading(&self, call: u32) -> Option<Reading> {
        let reading = lock(&self.line.inbox.held).streams.remove(&call)?;
        let line = self.line.clone();
        Some(Reading { reading, line })
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        lock(&self.line.inbox.held).sessions.remove(&self.id);
    }
}
