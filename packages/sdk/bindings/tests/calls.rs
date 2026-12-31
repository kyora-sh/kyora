//! The host in these tests sends the requests itself, so each answer comes exactly when a test says.

use bytes::Bytes;
use flate2::{
    Compression,
    write::{GzEncoder, ZlibEncoder},
};
use kyora_bindings::*;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc, OnceLock,
        mpsc::{Receiver, RecvTimeoutError, Sender, channel},
    },
    time::{Duration, Instant},
};

const TOKEN: &str = "kyora_test";
/// the number of a request's answer, as a source
const BODY: u64 = 100;
/// a caller's own source
const DATA: u64 = 5;

struct Inbox(Sender<Message>);
impl Host for Inbox {
    fn post(&self, message: Message) {
        let _ = self.0.send(message);
    }
}

struct Test {
    session: Session,
    host: Arc<Inbox>,
    messages: Receiver<Message>,
}

fn config(more: Value) -> Vec<u8> {
    let mut config = json!({
        "baseUrl": "http://kyora.test", "token": TOKEN, "userAgent": "test", "timeoutMs": 20000,
        "retry": false, "fetch": true,
    });
    config
        .as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    config.to_string().into()
}

impl Test {
    fn new(more: Value) -> Self {
        let (sender, messages) = channel();
        Self {
            session: Session::new(&config(more), None).unwrap(),
            host: Arc::new(Inbox(sender)),
            messages,
        }
    }
    fn start(&self, method: &str, args: Value, given: Given) -> Call {
        let args = args.to_string().into();
        let call = self.session.start(method, args, given, self.host.clone());
        call.unwrap()
    }
    fn next(&self) -> Message {
        self.messages.recv_timeout(Duration::from_secs(10)).unwrap()
    }
    /// names what comes within a moment, and answers nothing
    fn soon(&self) -> Vec<String> {
        let mut names = Vec::new();
        loop {
            match self.messages.recv_timeout(Duration::from_millis(30)) {
                Ok(message) => names.push(name(&message)),
                Err(error) => {
                    assert_eq!(error, RecvTimeoutError::Timeout);
                    return names;
                }
            }
        }
    }
    fn quiet(&self) {
        assert_eq!(self.soon(), [""; 0]);
    }
    fn asked(&self) -> (u64, Ask, Reply) {
        match self.next() {
            Message::Ask { id, ask, reply } => (id, ask, reply),
            other => panic!("{}", name(&other)),
        }
    }
    fn fetch(&self) -> (u64, Request, Reply) {
        match self.asked() {
            (id, Ask::Fetch(request), reply) => (id, request, reply),
            (_, ask, _) => panic!("{}", asks(&ask)),
        }
    }
    fn pull(&self, source: u64) -> (u64, Reply) {
        match self.asked() {
            (id, Ask::Pull(from), reply) if from == source => (id, reply),
            (_, ask, _) => panic!("{}", asks(&ask)),
        }
    }
    /// answers the next request and gives its target
    fn answer(&self, status: u16, body: &str) -> String {
        let (_, request, reply) = self.fetch();
        reply.answer(fetched(status, BODY));
        self.pull(BODY).1.answer(chunk(body));
        self.pull(BODY).1.answer(Answer::Chunk(None));
        target(&request)
    }
    fn ended(&self) -> Result<Output, Problem> {
        match self.next() {
            Message::Ended(ended) => ended,
            other => panic!("{}", name(&other)),
        }
    }
    /// names what comes until `last`, and answers cleanups
    fn until(&self, last: &str) -> Vec<String> {
        let mut names = Vec::new();
        loop {
            let message = self.next();
            let name = name(&message);
            if let Message::Ask { ask, reply, .. } = message {
                match ask {
                    Ask::Fetch(_) => reply.answer(fetched(204, BODY + 1)),
                    Ask::Pull(_) => reply.answer(Answer::Chunk(None)),
                    _ => reply.answer(Answer::Done),
                }
            }
            if name == last {
                return names;
            }
            names.push(name);
        }
    }
    /// what still comes until the cleanups are through, without the bodies of their answers
    fn rest(&self) -> Vec<String> {
        self.session.settled(self.host.clone());
        let mut names = self.until("settled");
        names.retain(|name| {
            !name.starts_with("withdrawn ") && !name.ends_with(&(BODY + 1).to_string())
        });
        names.sort();
        names
    }
}

fn target(request: &Request) -> String {
    let path = request.url.strip_prefix("http://kyora.test").unwrap();
    format!("{} {path}", request.method)
}

fn asks(ask: &Ask) -> String {
    match ask {
        Ask::Report(_) => "report".into(),
        Ask::Output(..) => "output".into(),
        Ask::Pull(id) => format!("pull {id}"),
        Ask::Close(id) => format!("close {id}"),
        Ask::Fetch(request) => target(request),
    }
}

fn name(message: &Message) -> String {
    match message {
        Message::Ask { ask, .. } => asks(ask),
        Message::Withdrawn(id) => format!("withdrawn {id}"),
        Message::Ended(Ok(_)) => "ended".into(),
        Message::Ended(Err(problem)) => problem.data["code"].as_str().unwrap().into(),
        Message::Settled => "settled".into(),
    }
}

fn fetched(status: u16, source: u64) -> Answer {
    Answer::Fetched {
        status,
        headers: Default::default(),
        source,
    }
}

fn chunk(data: &str) -> Answer {
    Answer::Chunk(Some(Bytes::copy_from_slice(data.as_bytes())))
}

fn code(ended: Result<Output, Problem>) -> String {
    let problem = ended.err().unwrap();
    problem.data["code"].as_str().unwrap().into()
}

fn me() -> Value {
    json!({"operation": "getMe"})
}

fn pull_files() -> Value {
    json!({"operation": "pullFiles", "path": {"id": "s"}, "query": {"path": ["a"]}})
}

fn command() -> Value {
    let run = json!({"key": "k", "body": {"cmd": ["true"], "key": "k", "resumable": true}});
    json!({"sandbox": "s", "run": run, "output": "taken"})
}

const SANDBOX: &str = r#"{"id":"s","status":"starting","n":123456789012345678901234567890}"#;
const DELETE: &str = "DELETE /v1/sandboxes/s";
const STOP: &str = "POST /v1/sandboxes/s/execs/e/cancel";

#[test]
fn a_call_asks_its_host_for_everything_and_closes_each_source_once() {
    let test = Test::new(json!({}));
    let args = json!({"sandbox": "s", "headers": {"x-own": "1"}});
    let _call = test.start("upload", args, Given::Source(DATA));
    test.pull(DATA).1.answer(chunk("ta"));
    test.pull(DATA).1.answer(chunk("r"));
    test.pull(DATA).1.answer(Answer::Chunk(None));
    // the source may be closed as soon as it is read
    let mut closes = 0;
    let (request, reply) = loop {
        match test.asked() {
            (_, Ask::Fetch(request), reply) => break (request, reply),
            (_, Ask::Close(DATA), reply) => reply.answer(Answer::Done),
            (_, ask, _) => panic!("{}", asks(&ask)),
        }
        closes += 1;
    };
    assert_eq!(request.headers["authorization"], "Bearer kyora_test");
    assert_eq!(request.headers["x-own"], "1");
    assert!(matches!(request.body, Payload::Bytes(tar) if tar == "tar"));
    reply.answer(fetched(200, BODY));
    let mut answers = [Some(r#"{"entries":1}"#), None].into_iter();
    let ended = loop {
        match test.next() {
            Message::Ask { ask, reply, .. } => match ask {
                Ask::Pull(BODY) => {
                    reply.answer(answers.next().unwrap().map_or(Answer::Chunk(None), chunk))
                }
                Ask::Close(BODY | DATA) => {
                    closes += 1;
                    reply.answer(Answer::Done);
                }
                ask => panic!("{}", asks(&ask)),
            },
            Message::Ended(ended) => break ended.unwrap(),
            other => panic!("{}", name(&other)),
        }
    };
    assert!(matches!(ended, Output::Json(body) if body == r#"{"entries":1}"#));
    let rest = test.rest();
    assert!(rest.iter().all(|name| name.starts_with("close ")));
    assert_eq!(closes + rest.len(), 2);
}

#[test]
fn an_answer_that_comes_too_late_is_closed_and_waited_for() {
    let test = Test::new(json!({}));
    let call = test.start("request", me(), Given::Nothing);
    let (id, _, reply) = test.fetch();
    call.cancel();
    call.cancel();
    assert_eq!(name(&test.next()), format!("withdrawn {id}"));
    assert_eq!(code(test.ended()), "cancelled");
    call.settled();
    test.quiet();
    reply.answer(fetched(200, BODY));
    let (_, ask, closed) = test.asked();
    assert_eq!(asks(&ask), format!("close {BODY}"));
    test.quiet();
    closed.answer(Answer::Done);
    assert_eq!(name(&test.next()), "settled");
    test.quiet();
}

#[test]
fn an_answer_is_handed_back_unread_and_closed_only_if_nobody_takes_it() {
    for taken in [true, false] {
        let test = Test::new(json!({}));
        let _call = test.start("fetch", pull_files(), Given::Nothing);
        test.fetch().2.answer(fetched(200, BODY));
        let Ok(Output::Fetched {
            status: 200,
            mut body,
            ..
        }) = test.ended()
        else {
            panic!("no answer")
        };
        test.quiet();
        let mut closes = vec![format!("close {BODY}")];
        if taken {
            assert_eq!((body.take(), body.take()), (Some(BODY), None));
            closes.clear();
        }
        drop(body);
        assert_eq!(test.rest(), closes);
    }
}

#[test]
fn a_refusal_is_read_also_when_its_answer_would_be_handed_back() {
    let test = Test::new(json!({}));
    let _call = test.start("fetch", pull_files(), Given::Nothing);
    test.answer(404, r#"{"error":"not_found","message":"gone"}"#);
    // the close may come before the end of the call or after it
    let mut names = test.until("not_found");
    names.extend(test.rest());
    assert_eq!(names, [format!("close {BODY}")]);
}

#[test]
fn a_source_is_closed_only_when_its_last_chunk_has_come() {
    let test = Test::new(json!({}));
    let call = test.start("upload", json!({"sandbox": "s"}), Given::Source(DATA));
    let (id, reply) = test.pull(DATA);
    call.cancel();
    assert_eq!(name(&test.next()), format!("withdrawn {id}"));
    assert_eq!(code(test.ended()), "cancelled");
    test.quiet();
    drop(reply);
    assert_eq!(test.rest(), [format!("close {DATA}")]);
    test.quiet();
}

#[test]
fn a_chunk_that_never_comes_holds_up_nobody_and_its_source_is_still_closed() {
    let test = Test::new(json!({"limits": {"cleanupMs": 100}}));
    let call = test.start("upload", json!({"sandbox": "s"}), Given::Source(DATA));
    let (_, reply) = test.pull(DATA);
    let begun = Instant::now();
    call.cancel();
    assert!(test.until("cancelled")[0].starts_with("withdrawn "));
    assert_eq!(test.rest(), [""; 0]);
    assert!(begun.elapsed() >= Duration::from_millis(100));
    drop(reply);
    let (_, ask, _) = test.asked();
    assert_eq!(asks(&ask), format!("close {DATA}"));
}

#[test]
fn a_limit_and_an_end_withdraw_what_is_asked() {
    for limit in [json!({"timeoutMs": 1000}), json!({"endsInMs": 1000})] {
        let test = Test::new(json!({}));
        let mut args = me();
        args.as_object_mut()
            .unwrap()
            .extend(limit.as_object().unwrap().clone());
        let _call = test.start("request", args, Given::Nothing);
        let (id, _, _reply) = test.fetch();
        assert_eq!(name(&test.next()), format!("withdrawn {id}"));
        assert_eq!(code(test.ended()), "timeout");
    }
}

#[test]
fn a_report_that_fails_ends_the_call_and_the_sandbox_is_deleted_behind_it() {
    // an answer that says so, and none at all
    for says in [true, false] {
        let test = Test::new(json!({}));
        let args = json!({"body": {}, "report": true});
        let _call = test.start("create", args, Given::Nothing);
        assert_eq!(test.answer(201, SANDBOX), "POST /v1/sandboxes");
        let (ask, reply) = loop {
            match test.asked() {
                (_, Ask::Close(BODY), reply) => reply.answer(Answer::Done),
                (_, ask, reply) => break (ask, reply),
            }
        };
        assert!(matches!(ask, Ask::Report(Event::Replayed(None))));
        if says {
            reply.answer(Answer::Failed);
        } else {
            drop(reply);
        }
        // the delete is answered only after the end, which does not wait for it
        let (mut names, mut left) = (Vec::new(), Vec::new());
        let problem = loop {
            match test.next() {
                Message::Ended(ended) => break ended.err().unwrap(),
                Message::Ask { ask, reply, .. } => {
                    names.push(asks(&ask));
                    left.push(reply);
                }
                other => panic!("{}", name(&other)),
            }
        };
        assert_eq!(problem.kind(), "failed");
        // the delete has only begun
        assert_eq!(problem.data["sandboxId"], "s");
        for reply in left {
            reply.answer(fetched(204, BODY + 1));
        }
        names.extend(test.rest());
        let deletes = names.iter().filter(|name| *name == DELETE);
        assert_eq!(deletes.count(), 1, "{names:?}");
    }
}

#[test]
fn a_sandbox_is_deleted_unless_the_host_keeps_it() {
    for way in ["dropped", "released", "kept", "never taken"] {
        let test = Test::new(json!({}));
        let _call = test.start("create", json!({"body": {}}), Given::Nothing);
        test.answer(201, SANDBOX);
        let ended = loop {
            match test.next() {
                Message::Ask { reply, .. } => reply.answer(Answer::Done),
                Message::Ended(ended) => break ended,
                other => panic!("{}", name(&other)),
            }
        };
        if way == "never taken" {
            drop(ended);
        } else {
            let Ok(Output::Sandbox(mut placed)) = ended else {
                panic!("no sandbox")
            };
            assert_eq!(placed.body().unwrap(), SANDBOX);
            match way {
                "released" => {
                    placed.release();
                    assert!(placed.body().is_none());
                    placed.keep();
                }
                "kept" => {
                    placed.keep();
                    placed.release();
                }
                _ => {}
            }
        }
        let mut rest = test.rest();
        rest.retain(|name| !name.starts_with("close "));
        let expected = if way == "kept" { &[][..] } else { &[DELETE] };
        assert_eq!(rest, expected, "{way}");
    }
}

/// a stream whose first chunk was read, with the next one asked for already
fn opened(test: &Test) -> (Call, Reading, Reply) {
    let call = test.start("open", pull_files(), Given::Nothing);
    let (_, _, reply) = test.fetch();
    reply.answer(fetched(200, BODY));
    // the stream reads one chunk ahead
    let (mut body, mut first) = (None, Some("a"));
    let reply = loop {
        match test.next() {
            Message::Ask { ask, reply, .. } => {
                assert_eq!(asks(&ask), format!("pull {BODY}"));
                match first.take() {
                    Some(data) => reply.answer(chunk(data)),
                    None => break reply,
                }
            }
            Message::Ended(Ok(Output::Stream {
                status: 200,
                body: b,
                ..
            })) => body = Some(b),
            other => panic!("{}", name(&other)),
        }
    };
    let body = body.unwrap_or_else(|| match test.ended() {
        Ok(Output::Stream { body, .. }) => body,
        _ => panic!("no stream"),
    });
    body.next(test.host.clone());
    assert!(matches!(test.ended(), Ok(Output::Chunk(Some(data))) if data == "a"));
    (call, body, reply)
}

#[test]
fn a_stream_ends_once_however_it_ends() {
    let test = || Test::new(json!({}));
    let close = format!("close {BODY}");
    let over = |test: &Test, body: &Reading, ends: &str| {
        let mut names = test.until(ends);
        names.retain(|name| !name.starts_with("withdrawn ") && *name != close);
        assert_eq!(names, [""; 0]);
        // nothing more comes out of it
        body.next(test.host.clone());
        let next = loop {
            match test.next() {
                Message::Ended(ended) => break ended,
                Message::Ask { ask, reply, .. } if asks(&ask) == close => {
                    reply.answer(Answer::Done)
                }
                Message::Withdrawn(_) => {}
                other => panic!("{}", name(&other)),
            }
        };
        assert!(matches!(next, Ok(Output::Chunk(None))));
    };

    let t = test();
    let (_call, body, reply) = opened(&t);
    body.next(t.host.clone());
    reply.answer(Answer::Chunk(None));
    over(&t, &body, "ended");

    let t = test();
    let (_call, body, reply) = opened(&t);
    body.next(t.host.clone());
    reply.answer(Answer::Lost("reset".into()));
    over(&t, &body, "network_error");

    // closed by its reader, then cancelled by its call, while a chunk is waited for
    for closes in [true, false] {
        let t = test();
        let (call, body, reply) = opened(&t);
        body.next(t.host.clone());
        t.quiet();
        if closes {
            body.close();
        } else {
            call.cancel();
        }
        let mut names = t.until("cancelled");
        body.settled(t.host.clone());
        names.extend(t.soon());
        assert!(names.iter().all(|name| name.starts_with("withdrawn ")));
        drop(reply);
        let names = t.until("settled");
        assert_eq!(
            names.iter().filter(|n| **n == close).count(),
            1,
            "{names:?}"
        );
    }

    // dropped while nobody reads, its call released before it
    let t = test();
    let (call, body, reply) = opened(&t);
    call.release();
    drop(call);
    t.quiet();
    drop(body);
    drop(reply);
    let names = t.rest();
    assert_eq!(
        names.iter().filter(|n| **n == close).count(),
        1,
        "{names:?}"
    );
}

#[test]
fn a_second_reader_is_refused_and_the_first_goes_on() {
    let test = Test::new(json!({}));
    let (_call, body, reply) = opened(&test);
    body.next(test.host.clone());
    test.quiet();
    body.next(test.host.clone());
    assert_eq!(test.ended().err().unwrap().kind(), "internal");
    reply.answer(chunk("b"));
    loop {
        match test.next() {
            Message::Ended(ended) => {
                break assert!(matches!(ended, Ok(Output::Chunk(Some(data))) if data == "b"));
            }
            // the source ends and is closed while its last chunk is on the way
            Message::Ask { ask, reply, .. } => reply.answer(match ask {
                Ask::Pull(BODY) => Answer::Chunk(None),
                ask => {
                    assert_eq!(asks(&ask), format!("close {BODY}"));
                    Answer::Done
                }
            }),
            other => panic!("{}", name(&other)),
        }
    }
}

#[test]
fn a_call_waits_for_its_own_cleanups_only() {
    let test = Test::new(json!({}));
    let first = test.start("create", json!({"body": {}}), Given::Nothing);
    test.answer(201, SANDBOX);
    test.until("ended");
    let (_, request, delete) = loop {
        match test.asked() {
            (id, Ask::Fetch(request), reply) => break (id, request, reply),
            (_, _, reply) => reply.answer(Answer::Done),
        }
    };
    assert_eq!(target(&request), DELETE);

    let second = test.start("request", me(), Given::Nothing);
    test.until("ended");
    second.settled();
    test.until("settled");
    first.settled();
    assert!(!test.soon().contains(&"settled".into()));
    delete.answer(Answer::Lost("gone".into()));
    test.until("settled");
}

#[test]
fn only_a_cancel_stops_a_command() {
    for way in ["cancelled", "released", "closed", "failed"] {
        let test = Test::new(json!({}));
        let call = test.start("exec", command(), Given::Nothing);
        let (_, _, reply) = test.fetch();
        reply.answer(fetched(200, BODY));
        let output = "{\"type\":\"stdout\",\"data\":\"a\"}\n".repeat(2);
        let frames = format!("{{\"type\":\"started\",\"id\":\"e\",\"resumable\":true}}\n{output}");
        test.pull(BODY).1.answer(chunk(&frames));
        let (_, ask, reply) = test.asked();
        let Ask::Output(batch) = ask else {
            panic!("{}", asks(&ask))
        };
        assert_eq!(batch.next().unwrap(), (Stdio::Stdout, "a".into()));
        let mut kept = Some(reply);
        match way {
            "cancelled" => call.cancel(),
            "released" => call.release(),
            "closed" => test.session.close(Arc::new(Inbox(channel().0))),
            _ => kept.take().unwrap().answer(Answer::Failed),
        }
        let mut stops = 0;
        let problem = loop {
            match test.next() {
                Message::Ended(ended) => break ended.err().unwrap(),
                Message::Ask {
                    ask: Ask::Fetch(request),
                    reply,
                    ..
                } => {
                    assert_eq!(target(&request), STOP);
                    stops += 1;
                    reply.answer(fetched(204, BODY + 1));
                }
                Message::Ask { ask, reply, .. } => {
                    assert!(asks(&ask).starts_with("close ") || asks(&ask).starts_with("pull "));
                    reply.answer(Answer::Chunk(None));
                }
                _ => {}
            }
        };
        assert_eq!(stops, usize::from(way == "cancelled"), "{way}");
        assert_eq!(problem.data["stopped"] == true, stops == 1, "{way}");
        assert!(batch.next().is_none());
        match way {
            "failed" => assert_eq!(problem.kind(), "failed"),
            _ => {
                assert_eq!(problem.data["code"], "cancelled");
                let kind = if way == "cancelled" { "" } else { way };
                assert_eq!(problem.kind(), kind);
            }
        }
        if way == "cancelled" {
            // nobody took the chunk
            assert_eq!(problem.data["offsets"]["stdout"], 0);
        }
        drop(kept);
        let rest = test.rest();
        assert!(
            rest.iter().all(|n| n.starts_with("close ")),
            "{way} {rest:?}"
        );
        test.quiet();
    }
}

#[test]
fn a_call_goes_on_without_its_handle() {
    let test = Test::new(json!({}));
    drop(test.start("request", me(), Given::Nothing));
    test.answer(200, "{}");
    test.until("ended");
}

#[test]
fn a_session_that_is_closed_ends_all_it_has_open_and_waits_for_the_cleanups() {
    let test = Test::new(json!({}));
    let (_opened, body, ahead) = opened(&test);
    let _create = test.start("create", json!({"body": {}}), Given::Nothing);
    let queued = r#"{"ticket":"t","status":"queued","ahead":1}"#;
    assert_eq!(test.answer(202, queued), "POST /v1/sandboxes");
    let _poll = loop {
        match test.asked() {
            (_, Ask::Fetch(request), reply) => {
                assert!(target(&request).starts_with("GET /v1/queue/t"));
                break reply;
            }
            (_, Ask::Close(_), reply) => reply.answer(Answer::Done),
            (_, ask, _) => panic!("{}", asks(&ask)),
        }
    };

    test.session.close(test.host.clone());
    let (mut ends, mut delete) = (0, None);
    while ends == 0 || delete.is_none() {
        match test.next() {
            Message::Ended(ended) => {
                assert_eq!(ended.err().unwrap().kind(), "closed");
                ends += 1;
            }
            Message::Ask {
                ask: Ask::Close(_),
                reply,
                ..
            } => reply.answer(Answer::Done),
            Message::Ask {
                ask: Ask::Fetch(request),
                reply,
                ..
            } => {
                assert_eq!(target(&request), "DELETE /v1/queue/t");
                delete = Some(reply);
            }
            Message::Withdrawn(_) => {}
            other => panic!("{}", name(&other)),
        }
    }
    let args = me().to_string().into();
    let late = test
        .session
        .start("request", args, Given::Nothing, test.host.clone());
    assert_eq!(late.err().unwrap().kind(), "internal");
    drop(ahead);
    // the ticket is still being taken back
    assert!(!test.soon().contains(&"settled".into()));
    delete.unwrap().answer(Answer::Lost("gone".into()));
    drop(_poll);

    // the stream was cut before its end, which its reader hears once
    let mut names = Vec::new();
    for expected in ["cancelled", "ended"] {
        body.next(test.host.clone());
        names.extend(test.until(expected));
    }
    assert_eq!(ends, 1);
    assert!(!names.contains(&"cancelled".into()) && !names.contains(&"ended".into()));
    if !names.contains(&"settled".into()) {
        test.until("settled");
    }
}

#[test]
fn wrong_arguments_are_told_at_once_and_quote_nothing() {
    let test = Test::new(json!({}));
    let secret = "a_secret";
    for (method, args) in [
        ("nothing", json!({})),
        ("request", json!({"path": {}})),
        (
            "request",
            json!({"operation": "getMe", "timeoutMs": secret}),
        ),
        ("wait", json!({})),
        ("exec", json!({"sandbox": "s"})),
        ("upload", json!({"sandbox": "s", "bucket": "b"})),
    ] {
        let args = args.to_string().into();
        let started = test
            .session
            .start(method, args, Given::Source(DATA), test.host.clone());
        let problem = started.err().unwrap();
        assert_eq!(problem.kind(), "internal", "{method}");
        assert!(!format!("{problem:?}").contains(secret));
    }
    test.quiet();
    let error = Session::new(&config(json!({"tokens": secret})), None)
        .err()
        .unwrap();
    assert!(!format!("{error:?}").contains(secret));
    assert!(!format!("{:?}", test.session).contains(TOKEN));
}

struct Broken(Sender<Message>);
impl Host for Broken {
    fn post(&self, message: Message) {
        if matches!(message, Message::Ask { .. }) {
            panic!("with {TOKEN}");
        }
        let _ = self.0.send(message);
    }
}

#[test]
fn a_panic_ends_the_call_without_its_words() {
    let test = Test::new(json!({}));
    let (sender, messages) = channel();
    let host = Arc::new(Broken(sender));
    let args = me().to_string().into();
    let _call = test
        .session
        .start("request", args, Given::Nothing, host)
        .unwrap();
    let ended = loop {
        match messages.recv_timeout(Duration::from_secs(10)).unwrap() {
            Message::Ended(ended) => break ended,
            other => assert!(name(&other).starts_with("withdrawn ")),
        }
    };
    let problem = ended.err().unwrap();
    assert_eq!(problem.kind(), "internal");
    assert!(!format!("{problem:?}").contains(TOKEN));
}

/// a server for one request: what it was sent, up to the end of the headers, and its connection
fn served(listener: TcpListener, answer: &'static str) -> Receiver<(Vec<String>, TcpStream)> {
    let (sender, served) = channel();
    std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let lines = BufReader::new(socket.try_clone().unwrap()).lines();
        let head = lines
            .map_while(Result::ok)
            .take_while(|line| !line.is_empty());
        let head = head.collect();
        socket.write_all(answer.as_bytes()).unwrap();
        let _ = sender.send((head, socket));
    });
    served
}

/// a session with the crate's own client, and the server of its one request
fn direct() -> (Test, Receiver<(Vec<String>, TcpStream)>) {
    direct_and(false)
}

fn direct_and(shared: bool) -> (Test, Receiver<(Vec<String>, TcpStream)>) {
    direct_with(json!({"shared": shared}))
}

fn direct_with(mut config: Value) -> (Test, Receiver<(Vec<String>, TcpStream)>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    config["baseUrl"] = format!("http://{}", listener.local_addr().unwrap()).into();
    config["fetch"] = false.into();
    let test = Test::new(config);
    (test, served(listener, ""))
}

fn encoded(encoding: &str, data: &[u8]) -> Vec<u8> {
    match encoding {
        "gzip" => {
            let mut to = GzEncoder::new(Vec::new(), Compression::none());
            to.write_all(data).unwrap();
            to.finish().unwrap()
        }
        "deflate" => {
            let mut to = ZlibEncoder::new(Vec::new(), Compression::none());
            to.write_all(data).unwrap();
            to.finish().unwrap()
        }
        _ => data.into(),
    }
}

fn answer_head(encoding: &str) -> String {
    format!("HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-encoding: {encoding}\r\n\r\n")
}

#[test]
fn a_compressed_command_comes_line_by_line() {
    let (test, served) = direct();
    let _call = test.start("exec", command(), Given::Nothing);
    let (head, mut socket) = served.recv().unwrap();
    let asked = "accept-encoding: gzip";
    assert!(
        head.iter().any(|line| line.to_lowercase() == asked),
        "{head:?}"
    );
    socket.write_all(answer_head("gzip").as_bytes()).unwrap();
    let mut lines = GzEncoder::new(socket, Compression::default());
    lines
        .write_all(b"{\"type\":\"started\",\"id\":\"e\"}\n")
        .unwrap();
    // each line is sent only when the one before has come
    for data in ["a", "b", "c"] {
        writeln!(lines, "{}", json!({"type": "stdout", "data": data})).unwrap();
        lines.flush().unwrap();
        let (_, ask, reply) = test.asked();
        let Ask::Output(batch) = ask else {
            panic!("{}", asks(&ask))
        };
        assert_eq!(batch.next().unwrap(), (Stdio::Stdout, data.into()));
        reply.answer(Answer::Done);
    }
    writeln!(
        lines,
        "{}",
        json!({"type": "exit", "code": 0, "durationMs": 1})
    )
    .unwrap();
    drop(lines.finish().unwrap());
    assert!(matches!(test.ended(), Ok(Output::Exited { .. })));
}

#[test]
fn a_compressed_answer_comes_decoded_and_never_short() {
    let data: Vec<u8> = (0..200_000_u32).map(|n| ((n * 7919) >> 5) as u8).collect();
    for (encoding, cut) in [
        ("gzip", false),
        ("gzip", true),
        // nobody has asked for these. a deflate can be the raw one, which the host tells apart
        ("deflate", false),
        ("br", false),
    ] {
        let sent = encoded(encoding, &data);
        let sent = &sent[..if cut { sent.len() / 2 } else { sent.len() }];
        let files =
            json!({"operation": "pullFiles", "path": {"id": "s"}, "query": {"path": ["a"]}});
        for method in ["request", "open"] {
            let (test, served) = direct();
            let _call = test.start(method, files.clone(), Given::Nothing);
            let (_, mut socket) = served.recv().unwrap();
            socket.write_all(answer_head(encoding).as_bytes()).unwrap();
            let _ = socket.write_all(sent);
            drop(socket);
            let (mut read, mut names) = (Vec::new(), None);
            let ended = match test.ended() {
                Ok(Output::Answer { headers, body, .. }) => {
                    names = Some(headers);
                    read.extend_from_slice(&body);
                    Ok(())
                }
                Ok(Output::Stream { headers, body, .. }) => {
                    names = Some(headers);
                    loop {
                        body.next(test.host.clone());
                        match test.ended() {
                            Ok(Output::Chunk(Some(chunk))) => read.extend_from_slice(&chunk),
                            Ok(_) => break Ok(()),
                            Err(problem) => break Err(problem),
                        }
                    }
                }
                Ok(_) => panic!("{method}"),
                Err(problem) => Err(problem),
            };
            if cut {
                assert_eq!(
                    ended.unwrap_err().data["code"],
                    "network_error",
                    "{encoding} {method}"
                );
                assert!(data.starts_with(&read));
            } else {
                ended.unwrap();
                let decoded = encoding == "gzip";
                let whole = if decoded { &data } else { sent };
                assert!(read == whole, "{encoding} {method}");
                let kept = names.unwrap().contains_key("content-encoding");
                assert_eq!(kept, !decoded);
            }
        }
    }
}

#[test]
fn a_host_with_a_fallback_hears_of_an_encoding_before_the_first_byte() {
    let object = json!({"operation": "getObject", "path": {"name": "b", "objectKey": "k"}});
    let bucket = json!({"operation": "createBucket", "body": {"name": "b"}});
    for encoding in ["gzip", "br", "deflate", "GZIP", "x-gzip", "gzip, br"] {
        for (method, args) in [
            ("request", object.clone()),
            ("open", object.clone()),
            ("download", json!({"sandbox": "s", "paths": ["a"]})),
            ("request", bucket.clone()),
            ("exec", command()),
        ] {
            if encoding == "gzip" && args["operation"] != "getObject" {
                continue;
            }
            let (test, served) =
                direct_with(json!({"fallback": true, "retry": {"baseDelayMs": 1}}));
            let _call = test.start(method, args, Given::Nothing);
            let (_, mut socket) = served.recv().unwrap();
            let attempt = if method == "open" { 2 } else { 1 };
            if attempt == 2 {
                let busy = b"HTTP/1.1 503 Busy\r\ncontent-length: 0\r\n\r\n";
                socket.write_all(busy).unwrap();
                let lines = BufReader::new(&socket).lines().map_while(Result::ok);
                assert!(lines.take_while(|line| !line.is_empty()).count() > 0);
            }
            // the body never comes
            socket.write_all(answer_head(encoding).as_bytes()).unwrap();
            let Err(problem) = test.ended() else {
                panic!("{method} {encoding}")
            };
            assert_eq!(problem.data["code"], "bad_response");
            assert_eq!(problem.data["status"], 200);
            let reason = json!({"kind": "encoded", "name": encoding, "attempt": attempt});
            assert_eq!(problem.data["reason"], reason);
        }
    }
}

#[test]
fn a_stream_gives_small_pieces_at_once_and_many_together() {
    let files = json!({"operation": "pullFiles", "path": {"id": "s"}, "query": {"path": ["a"]}});
    for compressed in [false, true] {
        let (test, served) = direct();
        let _call = test.start("open", files.clone(), Given::Nothing);
        let (_, mut socket) = served.recv().unwrap();
        let head = answer_head(if compressed { "gzip" } else { "identity" });
        socket.write_all(head.as_bytes()).unwrap();
        let mut body: Box<dyn Write + Send> = match compressed {
            true => Box::new(GzEncoder::new(socket, Compression::default())),
            false => Box::new(socket),
        };
        let Ok(Output::Stream { body: reading, .. }) = test.ended() else {
            panic!("no stream")
        };
        let next = || {
            reading.next(test.host.clone());
            match test.ended() {
                Ok(Output::Chunk(chunk)) => chunk,
                _ => panic!("no chunk"),
            }
        };
        // each is sent only when the one before has come
        for data in ["a", "b", "c"] {
            body.write_all(data.as_bytes()).unwrap();
            body.flush().unwrap();
            assert_eq!(next().unwrap(), data);
        }
        let zeros = vec![0; 1 << 20];
        std::thread::scope(|threads| {
            // it closes the connection too
            threads.spawn(move || body.write_all(&zeros).unwrap());
            let sizes: Vec<_> = std::iter::from_fn(next).map(|chunk| chunk.len()).collect();
            assert_eq!(sizes.iter().sum::<usize>(), 1 << 20);
            // the decoder gives 4 KiB at a time
            assert!(!compressed || sizes.len() <= 16, "{sizes:?}");
        });
    }
}

#[test]
fn an_object_comes_as_it_is_stored() {
    let stored = [encoded("gzip", b"one"), encoded("gzip", b"two")].concat();
    let object = json!({"operation": "getObject", "path": {"name": "b", "objectKey": "k"}});
    for method in ["request", "open"] {
        let (test, served) = direct();
        let _call = test.start(method, object.clone(), Given::Nothing);
        let (head, mut socket) = served.recv().unwrap();
        let asks = |line: &String| line.to_lowercase().starts_with("accept-encoding");
        assert!(!head.iter().any(asks), "{head:?}");
        let length = format!("\r\ncontent-length: {}\r\n\r\n", stored.len());
        let sent = answer_head("gzip").replace("\r\n\r\n", &length);
        socket.write_all(sent.as_bytes()).unwrap();
        socket.write_all(&stored).unwrap();
        let (names, read) = match test.ended() {
            Ok(Output::Answer { headers, body, .. }) => (headers, body.to_vec()),
            Ok(Output::Stream { headers, body, .. }) => {
                let mut read = Vec::new();
                loop {
                    body.next(test.host.clone());
                    let Ok(Output::Chunk(Some(chunk))) = test.ended() else {
                        break (headers, read);
                    };
                    read.extend_from_slice(&chunk);
                }
            }
            _ => panic!("{method}"),
        };
        assert_eq!(read, stored);
        assert_eq!(names["content-encoding"], "gzip");
        assert_eq!(names["content-length"], stored.len().to_string());
    }
}

#[test]
fn an_answer_without_a_body_has_nothing_to_decode() {
    for (operation, encoding, length, shared) in [
        ("headObject", "gzip", "5", false),
        ("headObject", "br", "5", true),
        ("getObject", "gzip", "0", false),
        ("getObject", "br", "0", false),
    ] {
        let (test, served) = direct_and(shared);
        let object = json!({"operation": operation, "path": {"name": "b", "objectKey": "k"}});
        let _call = test.start("request", object, Given::Nothing);
        let (head, mut socket) = served.recv().unwrap();
        let sent = format!("content-length: {length}\r\n\r\n");
        let sent = answer_head(encoding).replace("\r\n\r\n", &format!("\r\n{sent}"));
        socket.write_all(sent.as_bytes()).unwrap();
        let Ok(Output::Answer { headers, body, .. }) = test.ended() else {
            panic!("{operation}")
        };
        assert!(body.is_empty());
        if operation == "headObject" {
            assert_eq!(headers["content-length"], length);
            assert_eq!(headers["content-encoding"], encoding);
            let asks = |line: &String| line.to_lowercase().starts_with("accept-encoding");
            assert!(!head.iter().any(asks), "{head:?}");
        }
    }
}

/// a server that keeps its connections: the number of the one that a request came on, and its token
fn kept() -> (String, Receiver<(usize, String)>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (sender, seen) = channel();
    std::thread::spawn(move || {
        for (number, socket) in listener.incoming().enumerate() {
            let (mut socket, sender) = (socket.unwrap(), sender.clone());
            std::thread::spawn(move || {
                let mut token = String::new();
                let lines = BufReader::new(socket.try_clone().unwrap()).lines();
                for line in lines.map_while(Result::ok) {
                    if let Some((_, given)) = line.split_once("Bearer ") {
                        token = given.into();
                    }
                    if line.is_empty() {
                        let _ = sender.send((number, token.clone()));
                        let answer = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}";
                        socket.write_all(answer).unwrap();
                    }
                }
            });
        }
    });
    (url, seen)
}

#[test]
fn sessions_share_their_connections_only_when_they_are_told_to() {
    for shared in [true, false] {
        let (url, seen) = kept();
        let mut last = 0;
        let mut ask = |token: &str, roots: bool| {
            let config = json!({"baseUrl": url, "token": token, "shared": shared, "fetch": false, "builtInRoots": roots});
            let test = Test::new(config);
            let _call = test.start("request", me(), Given::Nothing);
            assert!(matches!(
                test.ended(),
                Ok(Output::Answer { status: 200, .. })
            ));
            let (number, carried) = seen.recv().unwrap();
            assert_eq!(carried, token);
            let new = number > last;
            last = last.max(number);
            test.session.close(test.host.clone());
            test.until("settled");
            new
        };
        ask("first", true);
        // a connection may not be back yet when the next session needs one
        let new = (0..20).filter(|n| ask(&format!("t{n}"), true)).count();
        assert_eq!(new == 20, !shared, "{new}");
        assert!(ask("other", false));
    }
}

#[test]
fn a_session_that_shares_keeps_its_own_limits() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let refusal = r#"{"error":"invalid_request","message":"not kyora_test"}"#;
    let head = format!(
        "HTTP/1.1 400 X\r\ncontent-length: {}\r\n\r\n",
        refusal.len()
    );
    let _served = served(listener, (head + refusal).leak());
    let test = Test::new(json!({"baseUrl": url, "shared": true, "fetch": false}));
    let _call = test.start("create", json!({"body": {}}), Given::Nothing);
    // the word for a token is one of them
    let said = test.ended().err().unwrap().data["message"].to_string();
    assert!(said.contains("not [token]"), "{said}");
}

#[test]
fn a_proxy_that_was_given_is_used() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = format!("http://u:p@{}", listener.local_addr().unwrap());
    let served = served(listener, "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}");
    let test = Test::new(json!({"proxy": proxy, "fetch": false}));
    let _call = test.start("request", me(), Given::Nothing);
    let ended = test.ended();
    assert!(matches!(ended, Ok(Output::Answer { status: 200, body, .. }) if body == "{}"));
    let (head, _) = served.recv().unwrap();
    assert_eq!(head[0], "GET http://kyora.test/v1/me HTTP/1.1");
    let login = "proxy-authorization: basic dtpw";
    assert!(head.iter().any(|line| line.to_lowercase() == login));
}

#[test]
fn a_source_that_the_connection_reads_is_closed_before_settled() {
    for _ in 0..20 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let served = served(listener, "");
        let test = Test::new(json!({"baseUrl": url, "fetch": false}));
        let call = test.start("request", put_object(), Given::Source(DATA));
        test.pull(DATA).1.answer(chunk("a"));
        let (_, reply) = test.pull(DATA);
        let _connection = served.recv().unwrap();
        call.cancel();
        let mut names = Vec::new();
        while names.last().is_none_or(|last| last != "cancelled") {
            names.push(name(&test.next()));
        }
        call.settled();
        drop(reply);
        names.extend(test.until("settled"));
        let close = format!("close {DATA}");
        assert_eq!(
            names.iter().filter(|name| **name == close).count(),
            1,
            "{names:?}"
        );
    }
}

fn put_object() -> Value {
    json!({"operation": "putObject", "path": {"name": "b", "objectKey": "k"}})
}

#[test]
fn a_source_that_fails_ends_its_call_as_the_hosts_failure() {
    let failed = |test: &Test| loop {
        match test.next() {
            Message::Ended(ended) => break assert_eq!(ended.err().unwrap().kind(), "failed"),
            Message::Ask { reply, .. } => reply.answer(Answer::Done),
            _ => {}
        }
    };
    let test = Test::new(json!({}));
    let _call = test.start("upload", json!({"sandbox": "s"}), Given::Source(DATA));
    test.pull(DATA).1.answer(Answer::Failed);
    failed(&test);

    // the caller's client reads the source, and only knows that its request broke off
    let test = Test::new(json!({}));
    let _call = test.start("request", put_object(), Given::Source(DATA));
    let (_, request, reply) = test.fetch();
    let Payload::Stream(body) = request.body else {
        panic!("no stream")
    };
    let reader = Test::new(json!({}));
    body.next(reader.host.clone());
    test.pull(DATA).1.answer(Answer::Failed);
    assert_eq!(reader.ended().err().unwrap().kind(), "internal");
    reply.answer(Answer::Lost("broke off".into()));
    failed(&test);

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let _served = served(listener, "");
    let test = Test::new(json!({"baseUrl": url, "fetch": false}));
    let _call = test.start("request", put_object(), Given::Source(DATA));
    test.pull(DATA).1.answer(Answer::Failed);
    failed(&test);
}

/// closes the body of its request between the question for a chunk and the look at the answer
struct Closer {
    body: OnceLock<Reading>,
    others: Sender<Message>,
}
impl Host for Closer {
    fn post(&self, message: Message) {
        match message {
            Message::Ask {
                ask: Ask::Pull(DATA),
                reply,
                ..
            } => {
                reply.answer(chunk("a"));
                self.body.get().unwrap().close();
            }
            other => drop(self.others.send(other)),
        }
    }
}

#[test]
fn a_stream_that_is_closed_as_a_chunk_comes_does_not_look_complete() {
    let test = Test::new(json!({}));
    let host = Arc::new(Closer {
        body: OnceLock::new(),
        others: test.host.0.clone(),
    });
    let args = put_object().to_string().into();
    let source = Given::Source(DATA);
    let call = test.session.start("request", args, source, host.clone());
    let (_, request, _reply) = test.fetch();
    let Payload::Stream(body) = request.body else {
        panic!("no stream")
    };
    let body = host.body.get_or_init(|| body);
    let reader = Test::new(json!({}));
    body.next(reader.host.clone());
    assert!(matches!(reader.ended(), Ok(Output::Chunk(Some(data))) if data == "a"));
    body.next(reader.host.clone());
    assert_eq!(reader.ended().err().unwrap().kind(), "released");
    body.next(reader.host.clone());
    assert!(matches!(reader.ended(), Ok(Output::Chunk(None))));
    drop(call);
}

#[test]
fn a_close_waits_for_the_end_of_every_call() {
    for _ in 0..20 {
        let test = Test::new(json!({}));
        let calls = [(); 20].map(|()| test.start("request", me(), Given::Nothing));
        let asked = calls.each_ref().map(|_| test.fetch());
        drop(asked);
        let calls = [(); 20].map(|()| test.start("request", me(), Given::Nothing));
        test.session.close(test.host.clone());
        let mut names = test.until("settled");
        let ends = ["callback_failed", "cancelled", "ended"];
        names.retain(|name| ends.contains(&name.as_str()));
        assert_eq!(names.len(), 2 * calls.len());
    }
}
