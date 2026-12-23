//! `kyora._native`, the native module of the Python package `kyora`: `kyora_bindings` with Python as
//! the host. A host is a callable that gets each message as its arguments, the first one its name.

use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue};
use kyora_bindings::{
    Answer, Ask, Call, Event, Given, Host, Message, Output, Payload, Placed, Problem, Reading,
    Reply, Session, Stdio,
};
use pyo3::{
    exceptions::{PyRuntimeError, PyValueError},
    prelude::*,
    pybacked::PyBackedBytes,
    types::{PyBytes, PyList},
};
use std::{
    mem::ManuallyDrop,
    sync::{
        Arc, Condvar, Mutex, MutexGuard, PoisonError,
        mpsc::{Receiver, Sender, channel},
    },
    thread::{self, ThreadId},
    time::Duration,
};

type Pairs<'py> = Bound<'py, PyList>;

struct Item(Arc<Py<PyAny>>, Box<Message>);

/// Whether the pump may be in the interpreter, and whether it is.
#[derive(Default)]
struct Gate {
    state: Mutex<Passing>,
    changed: Condvar,
}

#[derive(Default)]
struct Passing {
    closed: bool,
    inside: bool,
}

impl Gate {
    fn state(&self) -> MutexGuard<'_, Passing> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn set(&self, change: impl FnOnce(&mut Passing)) {
        change(&mut self.state());
        self.changed.notify_all();
    }
    fn enter(&self) {
        let open = self.changed.wait_while(self.state(), |gate| gate.closed);
        open.unwrap_or_else(PoisonError::into_inner).inside = true;
    }
    fn close(&self, limit: Duration) {
        self.set(|gate| gate.closed = true);
        let inside = |gate: &mut Passing| gate.inside;
        drop(self.changed.wait_timeout_while(self.state(), limit, inside));
    }
}

/// The one thread that hands messages to Python, so that the runtime's threads never wait for the
/// interpreter. A fork's child makes its own and never drops its parent's.
///
/// On macOS a thread that has waited in a channel or in `thread::park` dies when it does so again in
/// a fork's child. So the caller's code never runs on this thread, and a thread of Python waits
/// here only with a `Condvar`, never with a channel.
#[pyclass(frozen, module = "kyora._native")]
struct Pump {
    items: ManuallyDrop<Sender<Item>>,
    gate: Arc<Gate>,
    thread: ThreadId,
}

#[pymethods]
impl Pump {
    #[new]
    fn new() -> PyResult<Self> {
        let (send, receive) = channel();
        let gate = Arc::new(Gate::default());
        let own = gate.clone();
        let started = thread::Builder::new()
            .name("kyora-python".into())
            .spawn(move || deliver(&receive, &own))
            .map_err(|error| PyRuntimeError::new_err(format!("cannot start a thread: {error}")))?;
        Ok(Self {
            items: ManuallyDrop::new(send),
            gate,
            thread: started.thread().id(),
        })
    }
    /// No message comes any more. A thread that is in the interpreter when that ends can crash the
    /// process, so this waits until the pump is out of it.
    fn pause(&self, py: Python<'_>, seconds: f64) {
        py.detach(|| self.gate.close(limit(seconds)));
    }
    /// whether the caller is on the pump's own thread, which can't wait for a message
    fn here(&self) -> bool {
        thread::current().id() == self.thread
    }
}

fn limit(seconds: f64) -> Duration {
    Duration::try_from_secs_f64(seconds).unwrap_or_default()
}

fn deliver(items: &Receiver<Item>, gate: &Gate) {
    while let Ok(first) = items.recv() {
        gate.enter();
        let attached = Python::try_attach(|py| {
            let mut next = Some(first);
            while let Some(Item(host, message)) = next {
                let host = host.bind(py);
                if let Err(error) = tell(host, *message) {
                    error.write_unraisable(py, Some(host));
                }
                next = (!gate.state().closed)
                    .then(|| items.try_recv().ok())
                    .flatten();
            }
        });
        gate.set(|gate| gate.inside = false);
        if attached.is_none() {
            break;
        }
    }
}

struct Teller {
    host: Arc<Py<PyAny>>,
    items: Sender<Item>,
}

impl Host for Teller {
    fn post(&self, message: Message) {
        let told = Item(self.host.clone(), Box::new(message));
        let _ = self.items.send(told);
    }
}

fn teller(host: Py<PyAny>, pump: &Pump) -> Arc<dyn Host> {
    let (host, items) = (Arc::new(host), Sender::clone(&pump.items));
    Arc::new(Teller { host, items })
}

fn failed(problem: &Problem) -> PyErr {
    let message = problem.data["message"].as_str().unwrap_or_default();
    PyRuntimeError::new_err(message.to_owned())
}

fn pairs<'py>(py: Python<'py>, headers: &HeaderMap) -> PyResult<Pairs<'py>> {
    let pair = |(name, value): (&HeaderName, &HeaderValue)| {
        let name = PyBytes::new(py, name.as_str().as_bytes());
        (name, PyBytes::new(py, value.as_bytes()))
    };
    PyList::new(py, headers.iter().map(pair).collect::<Vec<_>>())
}

/// Calls the host with what a message has in it:
/// `report id reply name value`, `output id reply batch`, `pull id reply source`,
/// `close id reply source`, `fetch id reply (method, url, headers, body)`, `withdrawn id`,
/// `ended output`, `failed data body` and `settled`.
fn tell(host: &Bound<'_, PyAny>, message: Message) -> PyResult<()> {
    let py = host.py();
    let bytes = |bytes: &[u8]| PyBytes::new(py, bytes);
    match message {
        Message::Ask { id, ask, reply } => {
            let reply = Replying(Mutex::new(Some(reply)));
            match ask {
                Ask::Report(Event::Replayed(value)) => {
                    host.call1(("report", id, reply, "replayed", value))
                }
                Ask::Report(event) => {
                    let (name, seen) = match &event {
                        Event::Queued(seen) => ("queued", seen),
                        Event::Snapshot(seen) => ("snapshot", seen),
                        Event::Sandbox(seen) => ("sandbox", seen),
                        Event::Replayed(_) => unreachable!("matched above"),
                    };
                    host.call1(("report", id, reply, name, bytes(&seen.body)))
                }
                Ask::Output(batch) => host.call1(("output", id, reply, Batch(batch))),
                Ask::Pull(source) => host.call1(("pull", id, reply, source)),
                Ask::Close(source) => host.call1(("close", id, reply, source)),
                Ask::Fetch(request) => {
                    let headers = pairs(py, &request.headers)?;
                    let body = match request.body {
                        Payload::Nothing => py.None(),
                        Payload::Bytes(body) => bytes(&body).into_any().unbind(),
                        Payload::Stream(body) => Py::new(py, Body(body))?.into_any(),
                    };
                    let request = (request.method, request.url, headers, body);
                    host.call1(("fetch", id, reply, request))
                }
            }
        }
        Message::Withdrawn(id) => host.call1(("withdrawn", id)),
        Message::Settled => host.call1(("settled",)),
        Message::Ended(Err(problem)) => {
            let data = problem.data.to_string();
            host.call1(("failed", data, problem.body.as_deref().map(bytes)))
        }
        Message::Ended(Ok(output)) => match output {
            Output::Json(body) => host.call1(("ended", bytes(&body))),
            Output::Answer {
                status,
                headers,
                body,
            } => host.call1(("ended", (status, pairs(py, &headers)?, bytes(&body)))),
            Output::Stream {
                status,
                headers,
                body,
            } => host.call1(("ended", (status, pairs(py, &headers)?, Body(body)))),
            Output::Deleted(deleted) => host.call1(("ended", deleted)),
            Output::Sandbox(placed) => host.call1(("ended", Owed(Mutex::new(placed)))),
            Output::Exited {
                data,
                stdout,
                stderr,
            } => host.call1(("ended", (data.to_string(), bytes(&stdout), bytes(&stderr)))),
            Output::Entries(entries) => {
                let entry = |e: kyora_bindings::Entry| {
                    let data = bytes(&e.data);
                    (e.name, e.kind, e.mode, e.size, e.mtime, e.linkname, data)
                };
                host.call1(("ended", entries.into_iter().map(entry).collect::<Vec<_>>()))
            }
            Output::Chunk(chunk) => host.call1(("ended", chunk.as_deref().map(bytes))),
        },
    }
    .map(drop)
}

/// what a host answers to one question; dropped without an answer, it has failed
#[pyclass(frozen, module = "kyora._native", name = "Reply")]
struct Replying(Mutex<Option<Reply>>);

impl Replying {
    fn answer(&self, answer: Answer) {
        let reply = self.0.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(reply) = reply {
            reply.answer(answer);
        }
    }
}

#[pymethods]
impl Replying {
    fn done(&self) {
        self.answer(Answer::Done);
    }
    fn failed(&self) {
        self.answer(Answer::Failed);
    }
    fn lost(&self, words: String) {
        self.answer(Answer::Lost(words));
    }
    fn chunk(&self, chunk: Option<PyBackedBytes>) {
        self.answer(Answer::Chunk(chunk.map(Bytes::from_owner)));
    }
    fn fetched(
        &self,
        status: u16,
        headers: Vec<(PyBackedBytes, PyBackedBytes)>,
        source: u64,
    ) -> PyResult<()> {
        let mut map = HeaderMap::new();
        for (name, value) in &headers {
            let name = HeaderName::from_bytes(name);
            let name = name.map_err(|_| PyValueError::new_err("invalid header name"))?;
            let value = HeaderValue::from_bytes(value);
            let value = value.map_err(|_| PyValueError::new_err("invalid header value"))?;
            map.append(name, value);
        }
        self.answer(Answer::Fetched {
            status,
            headers: map,
            source,
        });
        Ok(())
    }
}

#[pyclass(frozen, module = "kyora._native")]
struct Batch(kyora_bindings::Batch);

#[pymethods]
impl Batch {
    fn next<'py>(&self, py: Python<'py>) -> Option<(&'static str, Bound<'py, PyBytes>)> {
        let (stdio, data) = self.0.next()?;
        let name = match stdio {
            Stdio::Stdout => "stdout",
            Stdio::Stderr => "stderr",
        };
        Some((name, PyBytes::new(py, &data)))
    }
}

/// a sandbox that is deleted if it was made here and nobody keeps it
#[pyclass(frozen, module = "kyora._native", name = "Placed")]
struct Owed(Mutex<Placed>);

#[pymethods]
impl Owed {
    fn body<'py>(&self, py: Python<'py>) -> Option<Bound<'py, PyBytes>> {
        let placed = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        placed.body().map(|body| PyBytes::new(py, body))
    }
    fn keep(&self) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).keep();
    }
    fn release(&self) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .release();
    }
}

/// a stream that is read chunk by chunk, each one an `ended`
#[pyclass(frozen, module = "kyora._native", name = "Reading")]
struct Body(Reading);

#[pymethods]
impl Body {
    fn next(&self, host: Py<PyAny>, pump: &Pump) {
        self.0.next(teller(host, pump));
    }
    fn close(&self) {
        self.0.close();
    }
    fn settled(&self, host: Py<PyAny>, pump: &Pump) {
        self.0.settled(teller(host, pump));
    }
}

#[pyclass(frozen, module = "kyora._native", name = "Call")]
struct Started(Call);

#[pymethods]
impl Started {
    fn cancel(&self) {
        self.0.cancel();
    }
    fn settled(&self) {
        self.0.settled();
    }
}

/// bytes, or the number of a source that is asked chunk by chunk
#[derive(FromPyObject)]
enum Data {
    Bytes(PyBackedBytes),
    Source(u64),
}

#[pyclass(frozen, module = "kyora._native", name = "Session")]
struct Client(Session);

#[pymethods]
impl Client {
    #[new]
    fn new(config: &[u8], roots: Option<&[u8]>) -> PyResult<Self> {
        let session = Session::new(config, roots);
        session.map(Self).map_err(|problem| failed(&problem))
    }
    fn start(
        &self,
        method: &str,
        args: &[u8],
        data: Option<Data>,
        host: Py<PyAny>,
        pump: &Pump,
    ) -> PyResult<Started> {
        let given = match data {
            None => Given::Nothing,
            Some(Data::Bytes(bytes)) => Given::Bytes(Bytes::from_owner(bytes)),
            Some(Data::Source(id)) => Given::Source(id),
        };
        let args = Bytes::copy_from_slice(args);
        let call = self.0.start(method, args, given, teller(host, pump));
        call.map(Started).map_err(|problem| failed(&problem))
    }
    fn settled(&self, host: Py<PyAny>, pump: &Pump) {
        self.0.settled(teller(host, pump));
    }
    fn close(&self, host: Py<PyAny>, pump: &Pump) {
        self.0.close(teller(host, pump));
    }
}

/// waits for what ended calls still clean up, at most this long
#[pyfunction]
fn exit(py: Python<'_>, seconds: f64) {
    py.detach(|| kyora_bindings::exit(limit(seconds)));
}

#[pymodule]
fn _native(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add("__version__", env!("KYORA_PYTHON_VERSION"))?;
    module.add_function(wrap_pyfunction!(exit, module)?)?;
    module.add_class::<Pump>()?;
    module.add_class::<Client>()?;
    module.add_class::<Started>()?;
    module.add_class::<Replying>()?;
    module.add_class::<Batch>()?;
    module.add_class::<Owed>()?;
    module.add_class::<Body>()
}
