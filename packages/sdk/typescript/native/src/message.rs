//! Messages as the TypeScript side gets them: the call, a kind and up to three things that go with it.

use bytes::Bytes;
use kyora_bindings::{Ask, Batch, Entry, Event, Output, Problem, Seen, Stdio};
use napi::{
    Env,
    bindgen_prelude::{Either7, ToNapiValue, TypeName, Uint8ArraySlice, Uint32Array, Undefined},
    sys,
};
use napi_derive::napi;
use serde_json::{Value, json};

pub(crate) type Thing = Either7<Undefined, f64, String, Own, Uint32Array, Vec<Own>, Vec<File>>;
pub(crate) type Things = Vec<Thing>;
pub(crate) type Told = [Thing; 5];

/// how an answer is wanted: 1 its body as text, 2 with its headers
#[derive(Clone, Copy)]
pub(crate) struct Wants(pub(crate) u32);

const NOTHING: Thing = Either7::A(());

/// chunks of this size on average go over one by one, because joining them would cost more
const LARGE: usize = 4096;

/// Bytes that JavaScript gets in memory of its own. It can hand them to another thread, where memory
/// of the addon's would be gone as soon as this environment ends.
pub struct Own(Bytes);

impl TypeName for Own {
    fn type_name() -> &'static str {
        "Uint8Array"
    }
    fn value_type() -> napi::ValueType {
        napi::ValueType::Object
    }
}

#[allow(unsafe_code)]
impl ToNapiValue for Own {
    unsafe fn to_napi_value(env: sys::napi_env, own: Self) -> napi::Result<sys::napi_value> {
        let array = Uint8ArraySlice::copy_from(&Env::from_raw(env), own.0)?;
        // SAFETY: the same environment, which the caller answers for
        unsafe { ToNapiValue::to_napi_value(env, array) }
    }
}

#[napi(object, object_from_js = false)]
pub struct File {
    pub name: String,
    pub kind: String,
    pub mode: u32,
    pub size: f64,
    pub mtime: f64,
    pub linkname: String,
    pub data: Own,
}

impl From<Entry> for File {
    fn from(entry: Entry) -> Self {
        Self {
            name: entry.name,
            kind: entry.kind.to_owned(),
            mode: entry.mode,
            size: entry.size as f64,
            mtime: entry.mtime as f64,
            linkname: entry.linkname,
            data: Own(entry.data.into()),
        }
    }
}

fn number(value: impl Into<f64>) -> Thing {
    Either7::B(value.into())
}

fn text(value: Value) -> Thing {
    Either7::C(value.to_string())
}

fn data(bytes: Bytes) -> Thing {
    Either7::D(Own(bytes))
}

/// as `Response.text()` reads it: without a mark at the start, and what is no UTF-8 replaced
fn read(bytes: Bytes) -> Thing {
    let mut bytes = Vec::from(bytes);
    if bytes.starts_with(b"\xef\xbb\xbf") {
        bytes.drain(..3);
    }
    Either7::C(match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => String::from_utf8_lossy(error.as_bytes()).into_owned(),
    })
}

fn told(call: u32, kind: u32, a: Thing, b: Thing, c: Thing) -> Told {
    [number(call), number(kind), a, b, c]
}

pub(crate) fn settled(call: u32) -> Told {
    told(call, 2, NOTHING, NOTHING, NOTHING)
}

pub(crate) fn withdrawn(call: u32, ask: u64) -> Told {
    told(call, 3, number(ask as f64), NOTHING, NOTHING)
}

pub(crate) fn asked(call: u32, id: u64, ask: Ask) -> Told {
    let id = number(id as f64);
    match ask {
        Ask::Report(event) => told(call, 4, id, text(report(event)), NOTHING),
        Ask::Output(batch) => {
            let (chunks, sizes) = packed(&batch);
            told(call, 5, id, chunks, sizes)
        }
        Ask::Pull(source) => told(call, 6, id, number(source as f64), NOTHING),
        Ask::Close(source) => told(call, 7, id, number(source as f64), NOTHING),
        Ask::Fetch(_) => told(call, 8, id, NOTHING, NOTHING),
    }
}

/// All chunks of a batch at once. The sizes have the stream in their lowest bit, 1 for stderr.
fn packed(batch: &Batch) -> (Thing, Thing) {
    let mut chunks = Vec::new();
    let (mut sizes, mut total) = (Vec::new(), 0);
    while let Some((stdio, chunk)) = batch.next() {
        total += chunk.len();
        sizes.push((chunk.len() as u32) << 1 | u32::from(stdio == Stdio::Stderr));
        chunks.push(chunk);
    }
    let packed = if total / chunks.len().max(1) >= LARGE {
        Either7::F(chunks.into_iter().map(Own).collect())
    } else {
        data(chunks.concat().into())
    };
    (packed, Either7::E(sizes.into()))
}

fn report(event: Event) -> Value {
    let seen = |name: &str, seen: Seen| json!({"type": name, "id": seen.id, "body": String::from_utf8_lossy(&seen.body)});
    match event {
        Event::Replayed(replayed) => json!({"type": "replayed", "replayed": replayed}),
        Event::Queued(ticket) => seen("queued", ticket),
        Event::Sandbox(sandbox) => seen("sandbox", sandbox),
        Event::Snapshot(snapshot) => seen("snapshot", snapshot),
    }
}

/// a stream, which the TypeScript side asks for under the same number
pub(crate) fn opened(call: u32, status: u16) -> Told {
    told(call, 12, number(status), NOTHING, NOTHING)
}

/// as `fetch` reads them, where each byte is a character
fn heads<'a>(headers: impl Iterator<Item = (&'a str, &'a [u8])>) -> Thing {
    let read = |value: &[u8]| -> String { value.iter().map(|byte| char::from(*byte)).collect() };
    text(
        headers
            .map(|(name, value)| json!([name, read(value)]))
            .collect(),
    )
}

pub(crate) fn ended(call: u32, ended: Result<Output, Problem>, Wants(wants): Wants) -> Told {
    let body = |bytes| {
        if wants & 1 != 0 {
            read(bytes)
        } else {
            data(bytes)
        }
    };
    match ended {
        Err(problem) => {
            let body = problem.body.map_or(NOTHING, data);
            told(call, 1, text(problem.data), body, NOTHING)
        }
        Ok(Output::Json(json)) => told(call, 10, body(json), NOTHING, NOTHING),
        Ok(Output::Answer {
            status,
            headers,
            body: answer,
        }) => {
            let pairs = headers
                .iter()
                .map(|(name, value)| (name.as_str(), value.as_bytes()));
            let heads = if wants & 2 != 0 {
                heads(pairs)
            } else {
                NOTHING
            };
            told(call, 11, number(status), body(answer), heads)
        }
        Ok(Output::Stream { status, .. } | Output::Fetched { status, .. }) => opened(call, status),
        Ok(Output::Deleted(there)) => told(call, 13, number(there), NOTHING, NOTHING),
        Ok(Output::Sandbox(mut placed)) => {
            let sandbox = placed.body().cloned().unwrap_or_default();
            // this thread hands it to the caller next
            placed.keep();
            told(call, 14, body(sandbox), NOTHING, NOTHING)
        }
        Ok(Output::Exited {
            data: exit,
            stdout,
            stderr,
        }) => told(
            call,
            15,
            text(exit),
            data(stdout.into()),
            data(stderr.into()),
        ),
        Ok(Output::Entries(entries)) => {
            let files = entries.into_iter().map(File::from).collect();
            told(call, 16, Either7::G(files), NOTHING, NOTHING)
        }
        Ok(Output::Chunk(chunk)) => told(call, 17, chunk.map_or(NOTHING, data), NOTHING, NOTHING),
    }
}
