//! The addon of `@kyora-sh/sdk`: hands the calls of the TypeScript side to `kyora-bindings` and its
//! messages back, all through one function per environment. It never asks for the caller's `fetch`:
//! calls that need it stay in TypeScript.

use bytes::Bytes;
use kyora_bindings::{Answer, Ask, Event, Given, Host, Message, Output, Problem, Stdio};
use napi::{
    Either, Env, Status,
    bindgen_prelude::{Either7, FnArgs, Function, Uint8Array, Undefined},
    threadsafe_function::{ThreadsafeCallContext, ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use serde_json::json;
use std::sync::{Arc, Mutex};

type Thing = Either7<Undefined, String, Uint8Array, f64, Reply, Handle, Vec<Entry>>;
type Arguments = FnArgs<(u32, u32, Thing, Thing, Thing)>;
type Line = ThreadsafeFunction<(u32, Message), (), Arguments, Status, false, true>;

const NOTHING: Thing = Either7::A(());

fn text(value: impl ToString) -> Thing {
    Either7::B(value.to_string())
}

fn data(bytes: Bytes) -> Thing {
    Either7::C(Vec::from(bytes).into())
}

/// what the TypeScript side gets: a kind and up to three things that go with it
fn arguments(call: u32, message: Message) -> Arguments {
    let (kind, a, b, c) = match message {
        Message::Ended(Ok(output)) => ended(output),
        Message::Ended(Err(problem)) => failed(problem),
        Message::Settled => (2, NOTHING, NOTHING, NOTHING),
        Message::Withdrawn(id) => (3, Either7::D(id as f64), NOTHING, NOTHING),
        Message::Ask { id, ask, reply } => {
            let id = Either7::D(id as f64);
            let reply = Either7::E(Reply(Mutex::new(Some(reply))));
            match ask {
                Ask::Report(event) => (4, id, reply, text(report(event))),
                Ask::Output(batch) => (
                    5,
                    id,
                    reply,
                    Either7::F(Handle(Mutex::new(Held::Batch(batch)))),
                ),
                Ask::Pull(source) => (6, id, reply, Either7::D(source as f64)),
                Ask::Close(source) => (7, id, reply, Either7::D(source as f64)),
                Ask::Fetch(_) => (8, id, reply, NOTHING),
            }
        }
    };
    FnArgs::from((call, kind, a, b, c))
}

fn failed(problem: Problem) -> (u32, Thing, Thing, Thing) {
    (
        1,
        text(problem.data),
        problem.body.map_or(NOTHING, data),
        NOTHING,
    )
}

fn ended(output: Output) -> (u32, Thing, Thing, Thing) {
    let held = |held| Either7::F(Handle(Mutex::new(held)));
    match output {
        Output::Json(body) => (10, data(body), NOTHING, NOTHING),
        Output::Answer { status, body, .. } => (11, Either7::D(status.into()), data(body), NOTHING),
        Output::Stream { status, body, .. } => (
            12,
            Either7::D(status.into()),
            held(Held::Reading(body)),
            NOTHING,
        ),
        Output::Deleted(there) => (13, Either7::D(there.into()), NOTHING, NOTHING),
        Output::Sandbox(placed) => match placed.body().cloned() {
            Some(body) => (14, data(body), held(Held::Placed(placed)), NOTHING),
            None => failed_words("the sandbox was let go"),
        },
        Output::Exited {
            data: exit,
            stdout,
            stderr,
        } => (
            15,
            text(exit),
            Either7::C(stdout.into()),
            Either7::C(stderr.into()),
        ),
        Output::Entries(entries) => (
            16,
            Either7::G(entries.into_iter().map(Entry::from).collect()),
            NOTHING,
            NOTHING,
        ),
        Output::Chunk(chunk) => (17, chunk.map_or(NOTHING, data), NOTHING, NOTHING),
    }
}

fn failed_words(words: &str) -> (u32, Thing, Thing, Thing) {
    (
        1,
        text(
            json!({"code": "internal", "class": "invalid", "status": 0, "message": words, "reason": {"kind": "internal"}}),
        ),
        NOTHING,
        NOTHING,
    )
}

fn report(event: Event) -> serde_json::Value {
    let seen = |name: &str, seen: kyora_bindings::Seen| json!({"type": name, "id": seen.id, "body": String::from_utf8_lossy(&seen.body)});
    match event {
        Event::Replayed(replayed) => json!({"type": "replayed", "replayed": replayed}),
        Event::Queued(ticket) => seen("queued", ticket),
        Event::Sandbox(sandbox) => seen("sandbox", sandbox),
        Event::Snapshot(snapshot) => seen("snapshot", snapshot),
    }
}

/// posts the messages of one call, under the number the TypeScript side gave it
struct Numbered {
    call: u32,
    line: Arc<Line>,
}

impl Host for Numbered {
    fn post(&self, message: Message) {
        self.line.call(
            (self.call, message),
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }
}

/// a host for what nobody waits for any more
struct Nobody;

impl Host for Nobody {
    fn post(&self, _: Message) {}
}

#[napi(object)]
pub struct Entry {
    pub name: String,
    pub kind: String,
    pub mode: u32,
    pub size: f64,
    pub mtime: f64,
    pub linkname: String,
    pub data: Uint8Array,
}

impl From<kyora_bindings::Entry> for Entry {
    fn from(entry: kyora_bindings::Entry) -> Self {
        Self {
            name: entry.name,
            kind: entry.kind.to_owned(),
            mode: entry.mode,
            size: entry.size as f64,
            mtime: entry.mtime as f64,
            linkname: entry.linkname,
            data: entry.data.into(),
        }
    }
}

#[napi]
pub struct Reply(Mutex<Option<kyora_bindings::Reply>>);

#[napi]
impl Reply {
    fn answer(&self, answer: Answer) {
        if let Some(reply) = self
            .0
            .lock()
            .unwrap_or_else(|held| held.into_inner())
            .take()
        {
            reply.answer(answer);
        }
    }
    #[napi]
    pub fn done(&self) {
        self.answer(Answer::Done);
    }
    #[napi]
    pub fn failed(&self) {
        self.answer(Answer::Failed);
    }
    #[napi]
    pub fn chunk(&self, chunk: Option<Uint8Array>) {
        self.answer(Answer::Chunk(
            chunk.map(|chunk| Bytes::copy_from_slice(&chunk)),
        ));
    }
}

enum Held {
    Batch(kyora_bindings::Batch),
    Reading(kyora_bindings::Reading),
    Placed(kyora_bindings::Placed),
}

/// something the crate made that the TypeScript side holds
#[napi]
pub struct Handle(Mutex<Held>);

#[napi]
impl Handle {
    fn held<T>(&self, work: impl FnOnce(&mut Held) -> T) -> T {
        work(&mut self.0.lock().unwrap_or_else(|held| held.into_inner()))
    }
    /// the next chunk of a batch, true for stderr
    #[napi(ts_return_type = "[boolean, Uint8Array] | null")]
    pub fn output(&self) -> Option<(bool, Uint8Array)> {
        self.held(|held| match held {
            Held::Batch(batch) => batch
                .next()
                .map(|(stdio, chunk)| (matches!(stdio, Stdio::Stderr), Vec::from(chunk).into())),
            _ => None,
        })
    }
    /// asks a stream for its next chunk, which comes as the end of call `call`
    #[napi]
    pub fn next(&self, call: u32, engine: &Engine) {
        self.held(|held| {
            if let Held::Reading(reading) = held {
                reading.next(engine.host(call));
            }
        });
    }
    #[napi]
    pub fn keep(&self) {
        self.held(|held| {
            if let Held::Placed(placed) = held {
                placed.keep();
            }
        });
    }
    /// lets go of a stream, or of a sandbox nobody took
    #[napi]
    pub fn release(&self) {
        self.held(|held| match held {
            Held::Reading(reading) => reading.close(),
            Held::Placed(placed) => placed.release(),
            Held::Batch(_) => {}
        });
    }
}

#[napi]
pub struct Call(kyora_bindings::Call);

#[napi]
impl Call {
    #[napi]
    pub fn cancel(&self) {
        self.0.cancel();
    }
    #[napi]
    pub fn release(&self) {
        self.0.release();
    }
    #[napi]
    pub fn settled(&self) {
        self.0.settled();
    }
}

/// one session and the function its messages go to
#[napi]
pub struct Engine {
    session: Arc<kyora_bindings::Session>,
    line: Arc<Line>,
}

#[napi]
impl Engine {
    #[napi(constructor)]
    pub fn new(
        env: Env,
        config: String,
        roots: Option<Uint8Array>,
        post: Function<Arguments, ()>,
    ) -> napi::Result<Self> {
        let session = kyora_bindings::Session::new(config.as_bytes(), roots.as_deref())
            .map_err(|problem| napi::Error::from_reason(problem.data.to_string()))?;
        let line = post
            .build_threadsafe_function::<(u32, Message)>()
            .weak::<true>()
            .build_callback(|context: ThreadsafeCallContext<(u32, Message)>| {
                Ok(arguments(context.value.0, context.value.1))
            })?;
        let session = Arc::new(session);
        let last = session.clone();
        env.add_env_cleanup_hook((), move |()| last.close(Arc::new(Nobody)))?;
        Ok(Self {
            session,
            line: Arc::new(line),
        })
    }
    fn host(&self, call: u32) -> Arc<dyn Host> {
        Arc::new(Numbered {
            call,
            line: self.line.clone(),
        })
    }
    /// starts a call, or answers at once what is wrong with its arguments
    #[napi]
    pub fn start(
        &self,
        call: u32,
        method: String,
        arguments: String,
        given: Option<Either<Uint8Array, f64>>,
    ) -> Either<Call, String> {
        let given = match given {
            None => Given::Nothing,
            Some(Either::A(bytes)) => Given::Bytes(Bytes::copy_from_slice(&bytes)),
            Some(Either::B(source)) => Given::Source(source as u64),
        };
        match self
            .session
            .start(&method, arguments.into(), given, self.host(call))
        {
            Ok(call) => Either::A(Call(call)),
            Err(problem) => Either::B(problem.data.to_string()),
        }
    }
    #[napi]
    pub fn settled(&self, call: u32) {
        self.session.settled(self.host(call));
    }
}
