#![cfg(feature = "bindings")]

use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use futures::{FutureExt, StreamExt, TryStreamExt, stream};
use kyora::{bindings::*, wire::ExecRequest, *};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::ErrorKind,
    sync::{Arc, Mutex},
    task::Poll,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::Instant,
};

const TOKEN: &str = "kyora_test";
const PART: usize = 65536;

type Answered = Result<Fetched, Broken>;
type Sent = Arc<Mutex<Vec<(String, Vec<u8>)>>>;

fn lost(detail: &str) -> Broken {
    Broken::Lost(detail.into())
}

fn answer(status: u16, body: Vec<Result<Vec<u8>, Broken>>) -> Answered {
    Ok(Fetched {
        status,
        headers: Default::default(),
        extensions: Default::default(),
        body: stream::iter(body).map_ok(Into::into).boxed(),
    })
}

fn replayed(answered: Answered, value: &'static str) -> Answered {
    let mut fetched = answered?;
    let value = value.parse().unwrap();
    fetched.headers.insert("idempotent-replayed", value);
    Ok(fetched)
}

fn json_answer(status: u16, body: Value) -> Answered {
    answer(status, vec![Ok(body.to_string().into())])
}

/// a client that gets these answers in turn and then none at all, and what it sent
fn scripted(answers: Vec<Answered>, limits: Limits) -> (Client, Sent) {
    let answers = Mutex::new(VecDeque::from(answers));
    let sent = Sent::default();
    let seen = sent.clone();
    let fetch: Fetch = Arc::new(move |request: reqwest::Request| {
        let target = format!("{} {}", request.method(), request.url().path());
        let body = request.body().and_then(|body| body.as_bytes());
        let body = body.unwrap_or_default().to_vec();
        seen.lock().unwrap().push((target, body));
        let next = answers.lock().unwrap().pop_front();
        Box::pin(async move {
            match next {
                Some(answer) => answer,
                None => std::future::pending().await,
            }
        })
    });
    (hosted(fetch, limits), sent)
}

/// a client that sends its requests through `fetch`
fn hosted(fetch: Fetch, limits: Limits) -> Client {
    let config = ClientOptions {
        base_url: "http://example.test".into(),
        token: Some(TOKEN.into()),
        ..Default::default()
    };
    let setup = Setup {
        fetch: Some(fetch),
        limits: Limits {
            redacted: "[token]",
            ..limits
        },
        ..Default::default()
    };
    Client::with_setup(config, setup).unwrap()
}

fn client(answers: Vec<Answered>) -> (Client, Sent) {
    scripted(answers, Limits::default())
}

fn once() -> CallOptions {
    CallOptions {
        retry: Some(RetryOptions::DISABLED),
        ..Default::default()
    }
}

fn targets(sent: &Sent) -> Vec<String> {
    let sent = sent.lock().unwrap();
    sent.iter().map(|(target, _)| target.clone()).collect()
}

/// what a call answers, or a failure when it never ends: on a paused clock at once
async fn ends<T>(call: impl Future<Output = T>) -> T {
    let day = Duration::from_secs(24 * 3600);
    let ended = tokio::time::timeout(day, call).await;
    ended.expect("the call never ends")
}

async fn settled(kyora: &Client) {
    ends(kyora.bindings().settled()).await;
}

/// timers count whole milliseconds
fn took(begun: Instant, limit: Duration) -> bool {
    (limit..limit + Duration::from_millis(5)).contains(&begun.elapsed())
}

fn command() -> ExecRequest {
    ExecRequest {
        cmd: vec!["true".into()],
        ..Default::default()
    }
}

fn started() -> Vec<u8> {
    b"{\"type\":\"started\",\"id\":\"e\",\"resumable\":true}\n".to_vec()
}

#[tokio::test(start_paused = true)]
async fn a_lost_connection_is_tried_again_and_keeps_the_callers_words() {
    let words = "reset by kyora_test";
    let broken = || {
        vec![
            Err(lost(words)),
            answer(200, vec![Ok(b"{\"a\":".to_vec()), Err(lost(words))]),
        ]
    };
    let mut answers = broken();
    answers.push(json_answer(200, json!({})));
    let (kyora, sent) = client(answers);
    let reply = kyora
        .bindings()
        .reply("getMe", Input::default(), Default::default());
    assert_eq!(reply.await.unwrap().body, "{}");
    assert_eq!(sent.lock().unwrap().len(), 3);

    let (kyora, _) = client(broken());
    for reason in [
        Reason::Unreachable("reset by [token]".into()),
        Reason::BrokeOff("reset by [token]".into()),
    ] {
        let reply = kyora.bindings().reply("getMe", Input::default(), once());
        let error = reply.await.err().unwrap();
        assert_eq!((error.code.as_str(), error.status), ("network_error", 0));
        assert_eq!(error.reason(), Some(&reason));
        assert!(!format!("{error:?}").contains(TOKEN));
    }
}

#[tokio::test(start_paused = true)]
async fn a_failure_of_the_caller_ends_the_call_wherever_it_happens() {
    let failed = || Broken::Failed(Failed);
    let cases = [
        ("getMe", Err(failed())),
        ("getMe", answer(200, vec![Ok(b"{".to_vec()), Err(failed())])),
        ("getMe", answer(503, vec![Ok(b"{".to_vec()), Err(failed())])),
        ("pullFiles", answer(200, vec![Err(failed())])),
        ("exec", answer(200, vec![Ok(started()), Err(failed())])),
        ("exec at once", Err(failed())),
        ("exec at once", answer(503, vec![Err(failed())])),
    ];
    for (place, first) in cases {
        let (kyora, sent) = client(vec![first, json_answer(200, json!({}))]);
        let input = Input::default().path("id", "s");
        let error = match place {
            "exec" => {
                let exec = kyora.exec();
                let error = exec.run("s", command(), Default::default()).await.err();
                let detached = error.as_ref().unwrap().detached.as_ref().unwrap();
                assert_eq!(detached.exec_id.as_deref(), Some("e"));
                error
            }
            "exec at once" => {
                let exec = kyora.exec();
                exec.run("s", command(), Default::default()).await.err()
            }
            "pullFiles" => match kyora.call(place, input, Default::default()).await {
                Ok(Answer::Stream { body, .. }) => body.try_collect::<Vec<_>>().await.err(),
                _ => panic!("expected a stream"),
            },
            _ => kyora
                .bindings()
                .reply(place, input, Default::default())
                .await
                .err(),
        }
        .unwrap();
        assert_eq!(error.reason(), Some(&Reason::Failed), "{place}");
        assert!(!error.retryable);
        assert_eq!(sent.lock().unwrap().len(), 1, "{place}");
    }
}

#[tokio::test(start_paused = true)]
async fn an_exec_whose_connection_is_lost_is_attached_again() {
    let exit =
        "{\"type\":\"attached\",\"id\":\"e\"}\n{\"type\":\"exit\",\"code\":3,\"durationMs\":1}\n";
    let (kyora, sent) = client(vec![
        answer(200, vec![Ok(started()), Err(lost("reset"))]),
        answer(200, vec![Ok(exit.into())]),
    ]);
    let exec = kyora.exec();
    let result = exec.run("s", command(), Default::default()).await.unwrap();
    assert_eq!(result.exit_code, Some(3));
    assert_eq!(
        targets(&sent),
        [
            "POST /v1/sandboxes/s/exec",
            "GET /v1/sandboxes/s/execs/e/stream"
        ]
    );
}

#[tokio::test]
async fn bodies_go_out_and_come_back_byte_for_byte() {
    let body = r#"{"z":1,"a":123456789012345678901234567890,"f":1.10}"#;
    let (kyora, sent) = client(vec![answer(201, vec![Ok(body.into())])]);
    let input = Input::default().bytes(body.into(), "application/json");
    let reply = kyora
        .bindings()
        .reply("createSandbox", input, Default::default());
    let reply = reply.await.unwrap();
    assert_eq!((reply.status, &reply.body[..]), (201, body.as_bytes()));
    assert_eq!(sent.lock().unwrap()[0].1, body.as_bytes());
}

#[tokio::test]
async fn a_refusals_body_stays_as_it_came_unless_it_shows_the_token() {
    let plain = r#"{"error":"nope","n":123456789012345678901234567890,"a":1.10}"#;
    let shown = r#"{"error":"nope","n":123456789012345678901234567890,"t":"kyora_test"}"#;
    let escaped = r#"{"error":"nope","message":"key \"kyora_test\" at a%20b"}"#;
    let encoded = json!({"error":"nope","t":STANDARD_NO_PAD.encode(TOKEN)}).to_string();
    let no_text = b"\xff\xfe not text".to_vec();
    for (body, code, expected) in [
        (plain.into(), "nope", plain.into()),
        (shown.into(), "nope", shown.replace(TOKEN, "[token]").into()),
        (
            escaped.into(),
            "nope",
            escaped.replace(TOKEN, "[token]").into(),
        ),
        (encoded.into(), "nope", b"[token]".to_vec()),
        (no_text.clone(), "http_400", no_text),
    ] {
        let (kyora, _) = client(vec![answer(400, vec![Ok(body)])]);
        let reply = kyora.bindings().reply("getMe", Input::default(), once());
        let error = reply.await.err().unwrap();
        assert_eq!((error.code.as_str(), error.status), (code, 400));
        assert_eq!(error.reason(), Some(&Reason::Refused(expected.into())));
    }
}

#[tokio::test]
async fn a_refusal_whose_body_is_lost_keeps_its_status() {
    let (kyora, _) = client(vec![answer(409, vec![Err(lost("reset"))])]);
    let reply = kyora
        .bindings()
        .reply("getMe", Input::default(), once())
        .await;
    let error = reply.err().unwrap();
    assert_eq!((error.code.as_str(), error.status), ("http_409", 409));
    assert_eq!(error.reason(), Some(&Reason::Refused(Default::default())));
}

#[tokio::test]
async fn the_callers_builder_is_used_but_never_follows_redirects() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let config = ClientOptions {
        base_url: format!("http://example.test:{}", address.port()),
        ..Default::default()
    };
    let http = reqwest::Client::builder()
        .no_proxy()
        .resolve("example.test", address)
        .redirect(reqwest::redirect::Policy::limited(5));
    let setup = Setup {
        http,
        ..Default::default()
    };
    let kyora = Client::with_setup(config, setup).unwrap();
    let _served = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(socket.read(&mut [0; 4096]).await.unwrap() > 0);
        let head = "HTTP/1.1 302 Found\r\nlocation: /elsewhere\r\ncontent-length: 0\r\n\r\n";
        socket.write_all(head.as_bytes()).await.unwrap();
        socket
    });
    let call = CallOptions {
        timeout: Some(Duration::from_secs(10)),
        ..once()
    };
    let reply = kyora
        .bindings()
        .reply("getMe", Input::default(), call)
        .await;
    let error = reply.err().unwrap();
    assert_eq!((error.code.as_str(), error.status), ("bad_response", 302));
    assert_eq!(error.reason(), Some(&Reason::Redirect));
}

#[tokio::test]
async fn a_path_parameter_that_cannot_be_sent_is_named() {
    let (kyora, sent) = client(vec![]);
    for (id, reason) in [
        ("", Reason::Missing("id".into())),
        ("..", Reason::Dots("id".into())),
    ] {
        let input = Input::default().path("id", id);
        let reply = kyora
            .bindings()
            .reply("getSandbox", input, Default::default());
        let error = reply.await.err().unwrap();
        assert_eq!(error.code, "invalid_request");
        assert_eq!(error.reason(), Some(&reason));
    }
    assert!(sent.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn the_limits_of_the_caller_hold() {
    let limit = Duration::from_millis(700);
    let limits = Limits {
        single_upload: PART,
        exec_start: limit,
        error_body: limit,
        cleanup: limit,
        ..Default::default()
    };

    let (kyora, _) = scripted(vec![], limits);
    let begun = Instant::now();
    let options = ExecOptions {
        reattach_window: Some(Duration::ZERO),
        ..Default::default()
    };
    let result = kyora.exec().run("s", command(), options).await;
    assert_eq!(result.err().unwrap().code, "stream_lost");
    assert!(took(begun, limit));

    let silent = Ok(Fetched {
        status: 500,
        headers: Default::default(),
        extensions: Default::default(),
        body: stream::pending().boxed(),
    });
    let (kyora, _) = scripted(vec![silent], limits);
    let begun = Instant::now();
    let input = Input::default().path("id", "s");
    let error = kyora.bindings().reply("pullFiles", input, once()).await;
    let error = error.err().unwrap();
    assert_eq!(error.code, "timeout");
    assert_eq!(error.reason(), Some(&Reason::RefusalTimeout));
    assert!(took(begun, limit));

    let silent = Ok(Fetched {
        status: 503,
        headers: Default::default(),
        extensions: Default::default(),
        body: stream::pending().boxed(),
    });
    let (kyora, _) = scripted(vec![silent], limits);
    let bindings = kyora.bindings();
    let result = bindings.exec("s", run("{}"), Default::default(), None);
    let error = ends(result).await.err().unwrap();
    assert_eq!(error.code, "timeout");
    assert_eq!(error.reason(), Some(&Reason::RefusalTimeout));

    let (kyora, sent) = scripted(vec![json_answer(200, json!({"uploadId":"u"}))], limits);
    let begun = Instant::now();
    let files = kyora.files();
    let upload = files.upload_tar("s", vec![0; PART + 1], Default::default());
    assert!(upload.await.is_err());
    assert_eq!(targets(&sent).len(), 2);
    assert!(took(begun, limit));
}

#[tokio::test(start_paused = true)]
async fn an_upload_says_what_was_wrong_with_an_answer() {
    let part = PART as i64;
    let start = |size: i64, parts: i64| json!({"uploadId":"u","partSize":size,"maxPartBytes":size,"maxParts":parts});
    let receipt = |n: i64| json!({"n":n,"partNumber":n,"etag":"e"});
    let too_many = Reason::TooManyParts { max: 1, size: part };
    let cases = [
        (false, vec![json!({"uploadId":" "})], Reason::NoUploadId),
        (false, vec![start(1, 1)], Reason::PartSize(1)),
        (false, vec![start(part, 1), receipt(2)], Reason::Receipt),
        (true, vec![json!({})], Reason::NoUploadId),
        (true, vec![start(1, 9)], Reason::PartSize(1)),
        (true, vec![start(part, 0)], Reason::PartCount),
        (true, vec![start(part, 1), receipt(1)], too_many),
    ];
    for (object, bodies, reason) in cases {
        let mut answers: Vec<_> = bodies.into_iter().map(|b| json_answer(200, b)).collect();
        let aborts = reason != Reason::NoUploadId;
        if aborts {
            answers.push(json_answer(200, json!({})));
        }
        let limits = Limits {
            single_upload: PART,
            ..Default::default()
        };
        let requests = answers.len();
        let (kyora, sent) = scripted(answers, limits);
        let data = vec![0; 2 * PART];
        let error = if object {
            let objects = kyora.storage().objects();
            objects.put("b", "k", data, Default::default()).await.err()
        } else {
            let files = kyora.files();
            files.upload_tar("s", data, Default::default()).await.err()
        };
        assert_eq!(error.unwrap().reason(), Some(&reason), "object: {object}");
        let sent = targets(&sent);
        assert_eq!(sent.len(), requests, "{sent:?}");
        let aborted = sent.last().unwrap().starts_with("DELETE ");
        assert_eq!(aborted, aborts, "{reason:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn an_uploads_part_is_sent_again_when_lost_and_given_up_when_the_caller_fails() {
    let limits = Limits {
        single_upload: PART,
        ..Default::default()
    };
    let start = || json!({"uploadId":"u","partSize":PART,"maxPartBytes":PART,"maxParts":9});
    let receipt = |n: i64| json!({"n":n,"partNumber":n,"etag":"e"});
    let cut = |broken| answer(200, vec![Ok(b"{".to_vec()), Err(broken)]);
    let failed = || Broken::Failed(Failed);
    let data = [vec![1; PART], vec![2]].concat();

    let (kyora, sent) = scripted(
        vec![
            json_answer(200, start()),
            Err(lost("reset")),
            json_answer(200, receipt(1)),
            cut(lost("reset")),
            json_answer(200, receipt(2)),
            json_answer(200, json!({"bytes":1,"entries":1,"durationMs":1})),
        ],
        limits,
    );
    let files = kyora.files();
    let upload = files.upload_tar("s", data.clone(), Default::default());
    upload.await.unwrap();
    let parts: Vec<_> = {
        let sent = sent.lock().unwrap();
        let puts = sent.iter().filter(|(target, _)| target.starts_with("PUT "));
        puts.map(|(_, body)| body.clone()).collect()
    };
    let (first, last) = (vec![1; PART], vec![2]);
    assert_eq!(parts, [first.clone(), first, last.clone(), last]);

    for first in [Err(failed()), cut(failed())] {
        let answers = vec![
            json_answer(200, start()),
            first,
            json_answer(200, json!({})),
        ];
        let (kyora, sent) = scripted(answers, limits);
        let files = kyora.files();
        let upload = files.upload_tar("s", data.clone(), Default::default());
        assert_eq!(upload.await.unwrap_err().reason(), Some(&Reason::Failed));
        let sent = targets(&sent);
        let methods: Vec<_> = sent.iter().filter_map(|t| t.split(' ').next()).collect();
        assert_eq!(methods, ["POST", "PUT", "DELETE"]);
    }
}

#[tokio::test(start_paused = true)]
async fn an_upload_tells_a_slow_source_from_a_broken_one() {
    let options = || UploadOptions {
        call: CallOptions {
            timeout: Some(Duration::from_secs(1)),
            ..Default::default()
        },
        ..Default::default()
    };
    let (kyora, sent) = client(vec![]);
    let files = kyora.files();
    let slow = Upload::stream(stream::pending::<Result<bytes::Bytes, Broken>>());
    let error = files.upload_tar("s", slow, options()).await.err().unwrap();
    assert_eq!(error.code, "timeout");
    assert_eq!(error.reason(), Some(&Reason::Source));
    let broken = Upload::stream(stream::iter([Err::<bytes::Bytes, _>(Failed)]));
    let error = files
        .upload_tar("s", broken, options())
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "caller_error");
    assert_eq!(error.reason(), Some(&Reason::Input));
    let given = given_stream(stream::iter([Err(Broken::Failed(Failed))]));
    let error = files
        .upload_tar("s", Upload::Stream(given), options())
        .await
        .err()
        .unwrap();
    assert_eq!(error.reason(), Some(&Reason::Failed));
    assert!(sent.lock().unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_failure_on_a_reattach_ends_an_exec_too() {
    let (kyora, sent) = client(vec![
        answer(200, vec![Ok(started())]),
        Err(Broken::Failed(Failed)),
    ]);
    let exec = kyora.exec();
    let result = exec.run("s", command(), Default::default()).await;
    assert_eq!(result.err().unwrap().reason(), Some(&Reason::Failed));
    assert_eq!(sent.lock().unwrap().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_failure_in_a_wait_still_takes_back_what_the_call_owns() {
    let ticket = json!({
        "ticket":"t","status":"queued","position":1,"ahead":1,"depth":1,
        "enqueuedAt":"","waitUntil":"","poll":"",
    });
    let mut sandbox = wire::Sandbox::default();
    sandbox.id = "s".into();
    sandbox.status = "starting".into();
    for (status, made, cleanup) in [
        (202, ticket, "DELETE /v1/queue/t"),
        (201, json!(sandbox), "DELETE /v1/sandboxes/s"),
    ] {
        let (kyora, sent) = client(vec![
            json_answer(status, made),
            Err(Broken::Failed(Failed)),
            json_answer(200, json!({})),
        ]);
        let snapshots = kyora.snapshots();
        let restored = snapshots.restore("p", Default::default(), Default::default());
        assert_eq!(restored.await.unwrap_err().reason(), Some(&Reason::Failed));
        tokio::time::sleep(Duration::from_secs(1)).await;
        let sent = targets(&sent);
        assert_eq!((sent.len(), sent[2].as_str()), (3, cleanup));
    }
}

#[tokio::test]
async fn a_body_that_is_always_ready_ends_at_a_cancel_and_at_the_deadline() {
    let limit = Duration::from_secs(10);
    for place in ["answer", "refusal", "exec"] {
        for cancelled in [true, false] {
            let cancel = CancellationToken::new();
            let (begun, stop, mut reads) = (std::time::Instant::now(), cancel.clone(), 0_u64);
            let body = stream::poll_fn(move |_| {
                reads += 1;
                assert!(begun.elapsed() < limit, "the call reads on");
                if cancelled && reads == 2 {
                    stop.cancel();
                }
                Poll::Ready(Some(Ok(bytes::Bytes::new())))
            });
            let (kyora, _) = client(vec![Ok(Fetched {
                status: if place == "refusal" { 400 } else { 200 },
                headers: Default::default(),
                extensions: Default::default(),
                body: body.boxed(),
            })]);
            let call = CallOptions {
                timeout: (!cancelled).then_some(Duration::from_millis(100)),
                cancel,
                ..Default::default()
            };
            let error = if place == "exec" {
                let options = ExecOptions {
                    call,
                    ..Default::default()
                };
                kyora.exec().run("s", command(), options).await.err()
            } else {
                let bindings = kyora.bindings();
                bindings.reply("getMe", Input::default(), call).await.err()
            };
            let code = if cancelled { "cancelled" } else { "timeout" };
            assert_eq!(error.unwrap().code, code, "{place}");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn many_uploads_that_start_as_they_are_cancelled_are_all_aborted() {
    const UPLOADS: usize = 100;
    let cancel = CancellationToken::new();
    let deleted = Arc::new(Mutex::new(0));
    let (answers, seen) = (cancel.clone(), deleted.clone());
    let fetch: Fetch = Arc::new(move |request: reqwest::Request| {
        let (answers, seen) = (answers.clone(), seen.clone());
        Box::pin(async move {
            if request.method() == "DELETE" {
                *seen.lock().unwrap() += 1;
                return json_answer(200, json!({}));
            }
            let start = json!({"uploadId":"u","partSize":PART,"maxPartBytes":PART,"maxParts":9});
            let start = start.to_string().into_bytes();
            let chunks: Vec<_> = start.chunks(20).map(|c| Ok(c.to_vec().into())).collect();
            let body = async move { answers.cancelled().await }
                .into_stream()
                .flat_map(move |()| stream::iter(chunks.clone()));
            Ok(Fetched {
                status: 200,
                headers: Default::default(),
                extensions: Default::default(),
                body: body.boxed(),
            })
        })
    });
    let limits = Limits {
        single_upload: PART,
        ..Default::default()
    };
    let kyora = hosted(fetch, limits);
    let files = kyora.files();
    let uploads = (0..UPLOADS).map(|_| {
        let options = UploadOptions {
            call: CallOptions {
                cancel: cancel.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        files.upload_tar("s", vec![0; PART + 1], options)
    });
    let (ended, ()) = tokio::join!(futures::future::join_all(uploads), async {
        tokio::time::sleep(Duration::from_millis(1)).await;
        cancel.cancel();
    });
    for upload in ended {
        assert_eq!(upload.unwrap_err().code, "cancelled");
    }
    assert_eq!(*deleted.lock().unwrap(), UPLOADS);
}

#[tokio::test(start_paused = true)]
async fn a_cancel_ends_a_call_whose_caller_never_answers() {
    let silent = Fetched {
        status: 200,
        headers: Default::default(),
        extensions: Default::default(),
        body: stream::pending().boxed(),
    };
    for answers in [vec![], vec![Ok(silent)]] {
        let (kyora, sent) = client(answers);
        let cancel = CancellationToken::new();
        let call = CallOptions {
            cancel: cancel.clone(),
            ..Default::default()
        };
        let pause = Duration::from_secs(1);
        let stop = async {
            tokio::time::sleep(pause).await;
            cancel.cancel();
        };
        let begun = Instant::now();
        let reply = kyora.bindings().reply("getMe", Input::default(), call);
        let (reply, ()) = tokio::join!(reply, stop);
        assert_eq!(reply.err().unwrap().code, "cancelled");
        assert!(took(begun, pause));
        assert_eq!(sent.lock().unwrap().len(), 1);
    }
}

#[tokio::test(start_paused = true)]
async fn headers_come_through_and_a_wait_they_ask_for_is_kept() {
    let mut refused = json_answer(503, json!({})).ok().unwrap();
    let wait = Duration::from_secs(7);
    refused.headers.insert("retry-after", 7.into());
    let mut answered = json_answer(200, json!({})).ok().unwrap();
    answered.headers.insert("etag", "e".parse().unwrap());
    let (kyora, _) = client(vec![Ok(refused), Ok(answered)]);
    let begun = Instant::now();
    let bindings = kyora.bindings();
    let reply = bindings.reply("getMe", Input::default(), Default::default());
    assert_eq!(reply.await.unwrap().headers["etag"], "e");
    assert!(took(begun, wait));
}

#[tokio::test(start_paused = true)]
async fn a_reattach_keeps_the_limits_of_the_caller() {
    let limits = Limits {
        exec_attach: Duration::from_millis(300),
        exec_delay: Duration::from_millis(900),
        ..Default::default()
    };
    let (kyora, _) = scripted(vec![], limits);
    let begun = Instant::now();
    let attached = kyora.exec().attach("s", "e", Default::default()).await;
    assert_eq!(attached.err().unwrap().code, "timeout");
    assert!(took(begun, limits.exec_attach));

    let exit = b"{\"type\":\"exit\",\"code\":0,\"durationMs\":1}\n";
    let frames = vec![Ok(exit.to_vec())];
    let first = answer(200, vec![Ok(started())]);
    let (kyora, _) = scripted(vec![first, answer(200, frames)], limits);
    let begun = Instant::now();
    let result = kyora.exec().run("s", command(), Default::default()).await;
    assert_eq!(result.unwrap().exit_code, Some(0));
    assert!(took(begun, limits.exec_delay));
}

#[tokio::test]
async fn a_stream_that_is_lost_while_it_is_read_says_so() {
    let (kyora, _) = client(vec![answer(200, vec![Ok(vec![1]), Err(lost("reset"))])]);
    let input = Input::default().path("id", "s");
    let answer = kyora.call("pullFiles", input, Default::default()).await;
    let Ok(Answer::Stream { body, .. }) = answer else {
        panic!("expected a stream")
    };
    let error = body.try_collect::<Vec<_>>().await.err().unwrap();
    assert_eq!(error.reason(), Some(&Reason::BrokeOff("reset".into())));
}

#[tokio::test]
async fn the_words_of_a_failed_connection_do_not_name_the_url() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let config = ClientOptions {
        base_url: base_url.clone(),
        ..Default::default()
    };
    let setup = Setup {
        http: reqwest::Client::builder().no_proxy(),
        ..Default::default()
    };
    let kyora = Client::with_setup(config, setup).unwrap();
    let reply = kyora
        .bindings()
        .reply("getMe", Input::default(), once())
        .await;
    let error = reply.err().unwrap();
    let Some(Reason::Unreachable(words)) = error.reason() else {
        panic!("{error:?}")
    };
    assert!(!words.is_empty() && !words.contains(&base_url), "{words}");
}

#[tokio::test(start_paused = true)]
async fn an_answer_that_cannot_be_read_says_so_and_a_delete_knows_what_was_there() {
    for first in [
        answer(200, vec![Ok(b"{".to_vec())]),
        json_answer(7, json!({})),
    ] {
        let (kyora, _) = client(vec![first]);
        let error = kyora.me(once()).await.err().unwrap();
        assert_eq!(error.code, "bad_response");
        assert_eq!(error.reason(), Some(&Reason::Unreadable));
    }
    for (status, there) in [(200, true), (404, false)] {
        let (kyora, _) = client(vec![json_answer(status, json!({}))]);
        let input = Input::default().path("id", "s");
        let deleted = kyora
            .bindings()
            .deleted("deleteSandbox", input, once())
            .await;
        assert_eq!(deleted.unwrap(), there);
    }
}

#[tokio::test]
async fn a_limit_as_large_as_it_gets_sends_an_upload_whole() {
    let limits = Limits {
        single_upload: usize::MAX,
        ..Default::default()
    };
    let done = json!({"bytes":1,"entries":1,"durationMs":1});
    let (kyora, sent) = scripted(vec![json_answer(200, done)], limits);
    let files = kyora.files();
    let upload = files.upload_tar("s", "tar", Default::default());
    upload.await.unwrap();
    assert_eq!(sent.lock().unwrap()[0].1, b"tar");
}

fn output(name: &str, data: &str) -> Vec<u8> {
    format!("{}\n", json!({"type":name,"data":data})).into()
}

fn exited() -> Vec<u8> {
    b"{\"type\":\"exit\",\"code\":0,\"signal\":null}\n".to_vec()
}

fn run(body: &str) -> Command {
    Command::Run {
        body: body.to_owned().into(),
        key: "k".into(),
        stdin: 0,
    }
}

#[tokio::test(start_paused = true)]
async fn a_raw_exec_repeats_its_body_and_hands_the_exit_out_as_it_came() {
    let body = r#"{"z":1,"key":"k","resumable":true,"a":123456789012345678901234567890}"#;
    let refused = json_answer(503, json!({"error":"exec_not_started"}));
    for first in [Err(lost("reset")), refused] {
        let frames = vec![Ok(started()), Ok(output("stdout", "hi")), Ok(exited())];
        let (kyora, sent) = client(vec![first, answer(200, frames)]);
        let bindings = kyora.bindings();
        let done = bindings.exec("s", run(body), Default::default(), None);
        let done = done.await.unwrap();
        assert_eq!(done.exit, json!({"type":"exit","code":0,"signal":null}));
        assert_eq!(
            (&done.stdout[..], done.key.as_deref()),
            (&b"hi"[..], Some("k"))
        );
        let sent = sent.lock().unwrap();
        assert_eq!(sent.len(), 2);
        assert!(sent.iter().all(|(_, sent)| sent == body.as_bytes()));
    }
}

#[tokio::test(start_paused = true)]
async fn output_is_waited_for_in_order_and_its_failure_leaves_the_command_running() {
    let frames = || {
        let output = [output("stdout", "a"), output("stderr", "b"), exited()];
        let frames = [started()].into_iter().chain(output);
        vec![answer(200, frames.map(Ok).collect())]
    };
    for fails in [false, true] {
        let (kyora, sent) = client(frames());
        let log = Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        let output = Output {
            write: Box::new(move |batch| {
                let log = seen.clone();
                Box::pin(async move {
                    let (stdio, data) = batch.next().unwrap();
                    log.lock().unwrap().push((stdio, data.clone(), "begun"));
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    log.lock().unwrap().push((stdio, data, "done"));
                    if fails { Err(Failed) } else { Ok(()) }
                })
            }),
            queued: false,
        };
        let bindings = kyora.bindings();
        let result = bindings.exec("s", run("{}"), Default::default(), Some(output));
        let result = result.await;
        let mut expected = vec![
            (Stdio::Stdout, b"a".to_vec(), "begun"),
            (Stdio::Stdout, b"a".to_vec(), "done"),
            (Stdio::Stderr, b"b".to_vec(), "begun"),
            (Stdio::Stderr, b"b".to_vec(), "done"),
        ];
        if fails {
            expected.truncate(2);
            assert_eq!(result.err().unwrap().reason(), Some(&Reason::Failed));
        } else {
            assert!(result.is_ok());
        }
        assert_eq!(*log.lock().unwrap(), expected);
        settled(&kyora).await;
        assert_eq!(sent.lock().unwrap().len(), 1);
    }
}

#[tokio::test(start_paused = true)]
async fn an_exec_that_is_dropped_leaves_its_command_running() {
    let frames = vec![Ok(started()), Ok(output("stdout", "a")), Ok(exited())];
    let (kyora, sent) = client(vec![answer(200, frames)]);
    let begun = CancellationToken::new();
    let reached = begun.clone();
    let output = Output {
        write: Box::new(move |_| {
            reached.cancel();
            std::future::pending().boxed()
        }),
        queued: false,
    };
    let bindings = kyora.bindings();
    let mut exec = Box::pin(bindings.exec("s", run("{}"), Default::default(), Some(output)));
    tokio::select! {
        _ = &mut exec => panic!("the exec ended"),
        _ = begun.cancelled() => drop(exec),
    }
    settled(&kyora).await;
    assert_eq!(sent.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_cancel_stops_the_command_when_the_output_fails_with_it() {
    for stops in [true, false] {
        let frames = vec![Ok(started()), Ok(output("stdout", "abc")), Ok(exited())];
        let (kyora, sent) = client(vec![
            answer(200, frames),
            json_answer(200, json!({"cancelled":true})),
        ]);
        let cancel = CancellationToken::new();
        let options = ExecOptions {
            call: CallOptions {
                cancel: cancel.clone(),
                ..Default::default()
            },
            cancel_on_abort: Some(stops),
            ..Default::default()
        };
        let output = Output {
            write: Box::new(move |_| {
                cancel.cancel();
                async { Err(Failed) }.boxed()
            }),
            queued: false,
        };
        let bindings = kyora.bindings();
        let result = ends(bindings.exec("s", run("{}"), options, Some(output))).await;
        assert_eq!(result.err().unwrap().reason(), Some(&Reason::Failed));
        let stop = "POST /v1/sandboxes/s/execs/e/cancel".to_string();
        assert_eq!(targets(&sent).contains(&stop), stops);
    }
}

#[tokio::test(start_paused = true)]
async fn output_goes_on_after_a_reattach_where_it_broke_off() {
    let (kyora, sent) = client(vec![
        answer(
            200,
            vec![
                Ok(started()),
                Ok(output("stdout", "ab")),
                Err(lost("reset")),
            ],
        ),
        answer(200, vec![Ok(output("stdout", "c")), Err(lost("reset"))]),
        answer(200, vec![Ok(output("stderr", "d")), Ok(exited())]),
    ]);
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    let output = Output {
        write: Box::new(move |batch| {
            let log = seen.clone();
            Box::pin(async move {
                let (_, data) = batch.next().unwrap();
                tokio::time::sleep(Duration::from_secs(1)).await;
                log.lock().unwrap().push(data);
                Ok(())
            })
        }),
        queued: true,
    };
    let bindings = kyora.bindings();
    let command = Command::Attach("e".into());
    let result = bindings.exec("s", command, Default::default(), Some(output));
    let result = ends(result).await.unwrap();
    assert_eq!(
        (&result.stdout[..], &result.stderr[..]),
        (&b"abc"[..], &b"d"[..])
    );
    let log = log.lock().unwrap();
    assert_eq!(*log, [&b"ab"[..], b"c", b"d"]);
    assert_eq!(targets(&sent), ["GET /v1/sandboxes/s/execs/e/stream"; 3]);
}

#[tokio::test(start_paused = true)]
async fn a_cancel_or_the_deadline_ends_an_output_that_waits() {
    for (cancelled, queued) in [(true, true), (true, false), (false, true), (false, false)] {
        let frames = vec![Ok(started()), Ok(output("stdout", "abc")), Ok(exited())];
        let (kyora, sent) = client(vec![
            answer(200, frames),
            json_answer(200, json!({"cancelled":true})),
        ]);
        let cancel = CancellationToken::new();
        let options = ExecOptions {
            call: CallOptions {
                timeout: (!cancelled).then_some(Duration::from_secs(1)),
                cancel: cancel.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let output = Output {
            write: Box::new(move |batch| {
                assert!(batch.next().is_some());
                if cancelled {
                    cancel.cancel();
                }
                std::future::pending().boxed()
            }),
            queued,
        };
        let bindings = kyora.bindings();
        let result = ends(bindings.exec("s", run("{}"), options, Some(output))).await;
        let error = result.err().unwrap();
        assert_eq!(error.code, if cancelled { "cancelled" } else { "timeout" });
        let detached = error.detached.unwrap();
        assert_eq!(detached.exec_id.as_deref(), Some("e"));
        assert_eq!(detached.offsets.stdout, if queued { 0 } else { 3 });
        let sent = targets(&sent);
        let stopped = sent
            .iter()
            .any(|t| t == "POST /v1/sandboxes/s/execs/e/cancel");
        assert_eq!(stopped, cancelled, "{sent:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn output_that_is_there_comes_in_one_batch_and_waits_for_nothing_else() {
    let ping = b"{\"type\":\"ping\"}\n".to_vec();
    let last = output("stdout", "f");
    let (start, end) = last.split_at(9);
    let reads = [
        [started(), output("stdout", "a"), output("stderr", "b")].concat(),
        [
            output("stdout", "c"),
            output("stdout", "d"),
            ping,
            output("stdout", "e"),
            b"no frame\n".to_vec(),
            start.to_vec(),
        ]
        .concat(),
        [end.to_vec(), exited()].concat(),
    ];
    let (kyora, _) = client(vec![answer(200, reads.into_iter().map(Ok).collect())]);
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    let output = Output {
        write: Box::new(move |batch| {
            let chunks = std::iter::from_fn(|| batch.next()).map(|(_, data)| data);
            seen.lock().unwrap().push(chunks.collect::<Vec<_>>());
            async { Ok(()) }.boxed()
        }),
        queued: true,
    };
    let bindings = kyora.bindings();
    let result = ends(bindings.exec("s", run("{}"), Default::default(), Some(output))).await;
    let expected = [&[&b"a"[..], b"b"][..], &[b"c", b"d"], &[b"e"], &[b"f"]];
    assert_eq!(*log.lock().unwrap(), expected);
    assert_eq!(result.unwrap().stdout, b"acdef");
}

#[tokio::test(start_paused = true)]
async fn the_time_a_host_holds_a_batch_is_not_silence() {
    let ping = b"{\"type\":\"ping\",\"from\":\"cloud\"}\n".to_vec();
    let batch = [
        started(),
        ping,
        output("stdout", "a"),
        output("stdout", "b"),
    ];
    let frames = vec![Ok(batch.concat()), Ok(exited())];
    let (kyora, sent) = client(vec![answer(200, frames)]);
    let output = Output {
        write: Box::new(|batch| {
            Box::pin(async move {
                while batch.next().is_some() {}
                // far longer than an exec may be silent
                tokio::time::sleep(Duration::from_secs(180)).await;
                Ok(())
            })
        }),
        queued: false,
    };
    let bindings = kyora.bindings();
    let result = bindings.exec("s", run("{}"), Default::default(), Some(output));
    assert_eq!(result.await.unwrap().stdout, b"ab");
    assert_eq!(sent.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_cancel_while_a_batch_is_read_counts_none_of_it() {
    let cancel = CancellationToken::new();
    let (stop, late) = (cancel.clone(), cancel.clone());
    let read = [started(), output("stdout", "a").repeat(50_000)].concat();
    let body = async move {
        std::thread::spawn(move || stop.cancel());
        Ok(read.into())
    };
    let answer = Ok(Fetched {
        status: 200,
        headers: Default::default(),
        extensions: Default::default(),
        body: stream::once(body).chain(stream::pending()).boxed(),
    });
    let (kyora, _) = client(vec![answer, json_answer(200, json!({"cancelled":true}))]);
    let options = ExecOptions {
        call: CallOptions {
            cancel,
            ..Default::default()
        },
        ..Default::default()
    };
    let output = Output {
        write: Box::new(move |_| {
            late.cancel();
            std::future::pending().boxed()
        }),
        queued: false,
    };
    let bindings = kyora.bindings();
    let result = ends(bindings.exec("s", run("{}"), options, Some(output))).await;
    let error = result.err().unwrap();
    assert_eq!(error.code, "cancelled");
    assert_eq!(error.detached.unwrap().offsets.stdout, 0);
}

#[tokio::test(start_paused = true)]
async fn output_before_a_broken_line_comes_before_the_reattach() {
    let broken = b"{\"type\":\"stdout\",\"b64\":\"?\"}\n".to_vec();
    let reads = [
        [started(), output("stdout", "a"), broken].concat(),
        [output("stdout", "b"), exited()].concat(),
    ];
    let (kyora, sent) = client(reads.map(|read| answer(200, vec![Ok(read)])).into());
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    let output = Output {
        write: Box::new(move |batch| {
            let (_, data) = batch.next().unwrap();
            let requests = sent.lock().unwrap().len();
            seen.lock().unwrap().push((data, requests));
            async { Ok(()) }.boxed()
        }),
        queued: false,
    };
    let bindings = kyora.bindings();
    let result = ends(bindings.exec("s", run("{}"), Default::default(), Some(output))).await;
    assert!(result.is_ok());
    assert_eq!(
        *log.lock().unwrap(),
        [(b"a".to_vec(), 1), (b"b".to_vec(), 2)]
    );
}

#[tokio::test(start_paused = true)]
async fn output_ahead_of_a_broken_line_comes_once_and_in_order() {
    let encoded = |name: &str, data: &str| {
        let line = json!({"type":name,"b64":data});
        format!("{line}\n").into_bytes()
    };
    let frames = [
        started(),
        encoded("stdout", "YQ=="),
        encoded("stderr", "Yw=="),
        output("stdout", "b"),
        encoded("stdout", ""),
        encoded("stdout", "ZA=="),
        encoded("stdout", "*"),
        output("stdout", "never"),
    ];
    let reads = [
        frames.concat(),
        [encoded("stdout", "ZQ=="), exited()].concat(),
    ];
    let (kyora, sent) = client(reads.map(|read| answer(200, vec![Ok(read)])).into());
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    let output = Output {
        write: Box::new(move |batch| {
            while let Some((stdio, data)) = batch.next() {
                let data = String::from_utf8(data).unwrap();
                seen.lock().unwrap().push((stdio, data));
            }
            async { Ok(()) }.boxed()
        }),
        queued: false,
    };
    let bindings = kyora.bindings();
    let result = ends(bindings.exec("s", run("{}"), Default::default(), Some(output))).await;
    let result = result.ok().unwrap();
    let expected = [
        (Stdio::Stdout, "a"),
        (Stdio::Stderr, "c"),
        (Stdio::Stdout, "b"),
        (Stdio::Stdout, ""),
        (Stdio::Stdout, "d"),
        (Stdio::Stdout, "e"),
    ];
    let expected = expected.map(|(stdio, data)| (stdio, data.to_owned()));
    assert_eq!(*log.lock().unwrap(), expected);
    assert_eq!(result.stdout, b"abde");
    assert_eq!(result.stderr, b"c");
    assert_eq!(targets(&sent)[1], "GET /v1/sandboxes/s/execs/e/stream");
}

#[tokio::test(start_paused = true)]
async fn a_batch_that_is_cut_counts_only_what_the_host_took() {
    let ways = [(true, true), (true, false), (false, true), (false, false)];
    for ((cancelled, queued), answers) in ways.into_iter().flat_map(|w| [(w, true), (w, false)]) {
        let frames = [
            started(),
            output("stdout", "a"),
            output("stderr", "bc"),
            output("stdout", "def"),
            exited(),
        ];
        let (kyora, _) = client(vec![
            answer(200, vec![Ok(frames.concat())]),
            json_answer(200, json!({"cancelled":true})),
        ]);
        let cancel = CancellationToken::new();
        let options = ExecOptions {
            call: CallOptions {
                timeout: (!cancelled).then_some(Duration::from_secs(1)),
                cancel: cancel.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let kept = Arc::new(Mutex::new(None));
        let keeps = kept.clone();
        let output = Output {
            write: Box::new(move |batch| {
                let chunks = [batch.next().unwrap(), batch.next().unwrap()];
                assert_eq!(chunks.map(|(_, data)| data.len()), [1, 2]);
                *keeps.lock().unwrap() = Some(batch.clone());
                let cancel = cancel.clone();
                async move {
                    if cancelled {
                        cancel.cancel();
                        // one that is done and does not ask again is done with its last chunk too
                        assert!(queued || batch.next().is_none());
                    }
                    if !answers || !cancelled {
                        std::future::pending::<()>().await;
                    }
                    Ok(())
                }
                .boxed()
            }),
            queued,
        };
        let bindings = kyora.bindings();
        let result = ends(bindings.exec("s", run("{}"), options, Some(output))).await;
        let offsets = result.err().unwrap().detached.unwrap().offsets;
        let done = !queued || (cancelled && answers);
        assert_eq!(
            (offsets.stdout, offsets.stderr),
            (1, if done { 2 } else { 0 })
        );
        assert!(kept.lock().unwrap().take().unwrap().next().is_none());
    }
}

#[tokio::test(start_paused = true)]
async fn settled_waits_for_the_cleanups_that_ended_calls_left_behind() {
    let limit = Duration::from_secs(3);
    let limits = Limits {
        single_upload: PART,
        cleanup: limit,
        ..Default::default()
    };
    let start = json!({"uploadId":"u","partSize":PART,"maxPartBytes":PART});
    for dropped in [true, false] {
        // the part and the abort get no answer
        let (kyora, sent) = scripted(vec![json_answer(200, start.clone())], limits);
        let begun = Instant::now();
        settled(&kyora).await;
        assert!(took(begun, Duration::ZERO));

        let pause = Duration::from_secs(1);
        let options = UploadOptions {
            call: CallOptions {
                timeout: (!dropped).then_some(pause),
                ..Default::default()
            },
            ..Default::default()
        };
        let files = kyora.files();
        let mut upload = Box::pin(files.upload_tar("s", vec![0; PART + 1], options));
        if dropped {
            assert!(tokio::time::timeout(pause, &mut upload).await.is_err());
            drop(upload);
        } else {
            assert_eq!(upload.await.unwrap_err().code, "timeout");
        }
        let begun = Instant::now();
        settled(&kyora).await;
        assert!(took(begun, limit), "dropped: {dropped}");
        let sent = targets(&sent);
        assert_eq!(sent.len(), 3);
        assert!(sent[2].starts_with("DELETE "));
    }
}

#[tokio::test(start_paused = true)]
async fn settled_waits_for_the_cancel_of_a_command_whose_call_was_dropped() {
    let limit = Duration::from_secs(3);
    let limits = Limits {
        cleanup: limit,
        ..Default::default()
    };
    // the cancel of the command gets no answer
    let frames = vec![Ok(started()), Ok(output("stdout", "a"))];
    let (kyora, sent) = scripted(vec![answer(200, frames)], limits);
    let cancel = CancellationToken::new();
    let options = ExecOptions {
        call: CallOptions {
            cancel: cancel.clone(),
            ..Default::default()
        },
        ..Default::default()
    };
    let output = Output {
        write: Box::new(move |batch| {
            assert!(batch.next().is_some());
            cancel.cancel();
            async { Ok(()) }.boxed()
        }),
        queued: false,
    };
    let bindings = kyora.bindings();
    let run = bindings.exec("s", run("{}"), options, Some(output));
    let pause = Duration::from_secs(1);
    assert!(tokio::time::timeout(pause, run).await.is_err());
    let begun = Instant::now();
    settled(&kyora).await;
    assert!(took(begun, limit - pause));
    let sent = targets(&sent);
    assert_eq!(sent.last().unwrap(), "POST /v1/sandboxes/s/execs/e/cancel");
    assert_eq!(sent.len(), 2);
}

fn sandbox(status: &str) -> Value {
    json!({"id":"s","status":status})
}

fn ticket(ahead: u32) -> Value {
    json!({"ticket":"t","status":"queued","ahead":ahead})
}

/// what a create and the polls after it answer: 202 for a ticket, 201 for a sandbox
fn places(statuses: &[u16]) -> Vec<Answered> {
    let place = |status: &u16| match status {
        202 => json_answer(202, ticket(1)),
        status => json_answer(*status, sandbox("starting")),
    };
    statuses.iter().map(place).collect()
}

fn keyed() -> Waiting<'static> {
    Waiting {
        idempotency_key: Some("k".into()),
        ..Default::default()
    }
}

/// reports that note each event, and fail at the one of this number
fn noted(fails_at: Option<usize>) -> (Report<'static>, Arc<Mutex<Vec<Event>>>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let seen = events.clone();
    let report = move |event| {
        let events = seen.clone();
        async move {
            tokio::time::sleep(Duration::from_millis(1)).await;
            let mut events = events.lock().unwrap();
            events.push(event);
            if fails_at == Some(events.len()) {
                return Err(Failed);
            }
            Ok(())
        }
        .boxed()
    };
    (Box::new(report), events)
}

fn names(events: &Mutex<Vec<Event>>) -> Vec<String> {
    let events = events.lock().unwrap();
    let name = |event: &Event| match event {
        Event::Replayed(value) => format!("replayed {value:?}"),
        Event::Queued(ticket) => format!("queued {}", ticket.id),
        Event::Sandbox(sandbox) => format!("sandbox {}", sandbox.status),
        Event::Snapshot(snapshot) => format!("snapshot {}", snapshot.status),
    };
    events.iter().map(name).collect()
}

#[tokio::test(start_paused = true)]
async fn a_sandbox_that_is_not_kept_is_deleted_only_when_this_call_made_it() {
    let answers: [fn() -> Vec<Answered>; 2] = [
        || vec![json_answer(201, sandbox("starting"))],
        || {
            let placed = json_answer(200, sandbox("starting"));
            vec![json_answer(202, ticket(1)), placed]
        },
    ];
    for (queued, answers) in answers.into_iter().enumerate() {
        for (key, value, owned) in [
            (false, None, true),
            (true, Some("false"), true),
            (true, Some("true"), false),
            (true, None, false),
        ] {
            for kept in [false, true] {
                let mut answers = answers();
                if let Some(value) = value {
                    let first = answers.remove(0);
                    answers.insert(0, replayed(first, value));
                }
                answers.push(json_answer(200, json!({})));
                let (kyora, sent) = client(answers);
                let waiting = if key { keyed() } else { Default::default() };
                let made = kyora.bindings().create("{}".into(), None, waiting).await;
                let made = made.unwrap();
                assert_eq!(made.sandbox().id, "s");
                let before = targets(&sent).len();
                assert_eq!(before, 1 + queued);
                if kept {
                    assert_eq!(made.keep().status, "starting");
                } else {
                    std::thread::spawn(move || drop(made)).join().unwrap();
                }
                settled(&kyora).await;
                let after = targets(&sent).split_off(before);
                let deleted = ["DELETE /v1/sandboxes/s"];
                let expected = if owned && !kept { &deleted[..] } else { &[] };
                assert_eq!(after, expected, "{queued} {key} {value:?} {kept}");
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_restore_reports_each_step_and_hands_the_answers_out_as_they_came() {
    let body = r#"{"z":1,"fromSnapshot":"p","n":123456789012345678901234567890}"#;
    let running = r#"{"id":"s","status":"running","z":1.10,"n":123456789012345678901234567890}"#;
    let (kyora, sent) = client(vec![
        json_answer(202, ticket(2)),
        json_answer(202, ticket(1)),
        json_answer(201, sandbox("placing")),
        json_answer(200, sandbox("a status of tomorrow")),
        answer(200, vec![Ok(running.into())]),
    ]);
    let (report, events) = noted(None);
    let waiting = Waiting {
        report: Some(report),
        ..Default::default()
    };
    let made = kyora.bindings().restore(body.into(), None, waiting).await;
    assert_eq!(made.unwrap().keep().body, running);
    assert_eq!(
        names(&events),
        [
            "replayed None",
            "queued t",
            "queued t",
            "sandbox placing",
            "sandbox a status of tomorrow",
            "sandbox running",
        ]
    );
    settled(&kyora).await;
    let sent = sent.lock().unwrap();
    assert_eq!((sent.len(), &sent[0].1[..]), (5, body.as_bytes()));
}

#[tokio::test(start_paused = true)]
async fn a_report_that_fails_ends_the_call_at_once_and_takes_back_what_it_owns() {
    let limit = Duration::from_secs(30);
    let limits = Limits {
        sandbox_delete: limit,
        ..Default::default()
    };
    let (line, gone) = ("DELETE /v1/queue/t", "DELETE /v1/sandboxes/s");
    for (statuses, fails_at, cleanup) in [
        (&[201][..], 1, gone),
        (&[201], 2, gone),
        (&[202], 1, line),
        (&[202], 2, line),
        (&[202, 202], 3, line),
        (&[202, 201], 3, gone),
    ] {
        for key in [false, true] {
            let (kyora, sent) = scripted(places(statuses), limits);
            let (report, events) = noted(Some(fails_at));
            let waiting = Waiting {
                report: Some(report),
                ..if key { keyed() } else { Default::default() }
            };
            let begun = Instant::now();
            let made = kyora.bindings().restore("{}".into(), None, waiting).await;
            let error = made.err().unwrap();
            assert_eq!(error.reason(), Some(&Reason::Failed));
            assert_eq!(names(&events).len(), fails_at);
            // nobody knows yet how its delete ends
            let named = (cleanup == gone).then_some("s");
            assert_eq!(error.sandbox_id.as_deref(), named);
            if cleanup == gone {
                assert!(begun.elapsed() < Duration::from_millis(100));
            }
            // the end of a ticket was waited for by the call itself
            let left = if !key && cleanup == gone {
                limit
            } else {
                Duration::ZERO
            };
            let begun = Instant::now();
            settled(&kyora).await;
            assert!(took(begun, left));
            let sent = targets(&sent).split_off(statuses.len());
            assert_eq!(sent, Vec::from_iter((!key).then_some(cleanup)));
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_cancel_or_the_deadline_ends_every_report_that_waits() {
    let limit = Duration::from_secs(10);
    let (line, gone) = (Some("DELETE /v1/queue/t"), Some("DELETE /v1/sandboxes/s"));
    for (statuses, waits_at, cleanup) in [
        (&[201][..], 1, gone),
        (&[201], 2, gone),
        (&[202], 1, line),
        (&[202], 2, line),
        (&[202, 202], 3, line),
        (&[202, 201], 3, gone),
        // a snapshot, which nobody takes back
        (&[201], 1, None),
    ] {
        for cancelled in [true, false] {
            let answers = match cleanup {
                None => vec![json_answer(201, json!({"id":"p","status":"pending"}))],
                _ => places(statuses),
            };
            let requests = answers.len();
            let (kyora, sent) = client(answers);
            let cancel = CancellationToken::new();
            let mut events = 0;
            let waiting = Waiting {
                call: CallOptions {
                    timeout: (!cancelled).then_some(limit),
                    cancel: cancel.clone(),
                    ..Default::default()
                },
                report: Some(Box::new(move |_| {
                    events += 1;
                    if events < waits_at {
                        return async { Ok(()) }.boxed();
                    }
                    if cancelled {
                        cancel.cancel();
                    }
                    std::future::pending().boxed()
                })),
                ..Default::default()
            };
            let begun = Instant::now();
            let bindings = kyora.bindings();
            let error = match cleanup {
                None => ends(bindings.snapshot("s", "{}".into(), waiting))
                    .await
                    .err(),
                _ => ends(bindings.restore("{}".into(), None, waiting))
                    .await
                    .err(),
            };
            let error = error.unwrap();
            assert_eq!(error.code, if cancelled { "cancelled" } else { "timeout" });
            // the delete gets no answer, so the sandbox may still run
            let named = (cleanup == gone).then_some("s");
            assert_eq!(error.sandbox_id.as_deref(), named);
            if !cancelled {
                assert!(took(begun, limit));
            }
            settled(&kyora).await;
            let sent = targets(&sent).split_off(requests);
            assert_eq!(sent, Vec::from_iter(cleanup));
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_wait_that_a_model_ends_keeps_it_as_it_was_last_seen() {
    let bindings = |body: Value| client(vec![json_answer(200, body)]).0;
    for status in ["failed", "deleted"] {
        let body = json!({"id":"p","status":status,"error":"disk of kyora_test is full"});
        let kyora = bindings(body);
        let taken = kyora
            .bindings()
            .snapshot("s", "{}".into(), Default::default());
        let error = taken.await.err().unwrap();
        let Some(Reason::Ended(seen)) = error.reason() else {
            panic!("{error:?}")
        };
        assert_eq!((seen.id.as_str(), seen.status.as_str()), ("p", status));
        let body: Value = serde_json::from_slice(&seen.body).unwrap();
        assert_eq!(body["error"], "disk of [token] is full");
    }
    let kyora = bindings(sandbox("lost"));
    let wait = kyora
        .bindings()
        .wait(Subject::Id("s".into()), Default::default());
    let error = wait.await.err().unwrap();
    assert_eq!(error.code, "sandbox_ended");
    assert!(matches!(error.reason(), Some(Reason::Ended(seen)) if seen.status == "lost"));
}

#[tokio::test(start_paused = true)]
async fn an_answer_that_names_nothing_is_kept_for_the_message() {
    let named = |body: &str| Reason::Unexpected(body.to_owned().into());
    for (answers, body, status) in [
        (vec![(201, "[1]")], Some("[1]"), 201),
        (vec![(201, "")], Some(""), 201),
        (vec![(201, r#"{"id":""}"#)], Some(r#"{"id":""}"#), 201),
        (vec![(201, "{")], None, 201),
        (
            vec![(202, r#"{"status":"queued","ticket":" "}"#)],
            Some(r#"{"status":"queued","ticket":" "}"#),
            202,
        ),
        (
            vec![
                (202, r#"{"status":"queued","ticket":"t"}"#),
                (202, r#"{"id":"s","status":"starting"}"#),
            ],
            Some(r#"{"id":"s","status":"starting"}"#),
            202,
        ),
    ] {
        let answers = answers.into_iter();
        let answers = answers.map(|(status, body)| answer(status, vec![Ok(body.into())]));
        let mut answers: Vec<_> = answers.collect();
        answers.push(json_answer(200, json!({})));
        let (kyora, _) = client(answers);
        let made = kyora
            .bindings()
            .create("{}".into(), None, Default::default());
        let error = made.await.err().unwrap();
        assert_eq!(
            (error.code.as_str(), error.status),
            ("bad_response", status)
        );
        let reason = body.map_or(Reason::Unreadable, named);
        assert_eq!(error.reason(), Some(&reason));
    }
}

#[tokio::test(start_paused = true)]
async fn a_wait_ends_after_an_hour_and_a_restores_wait_never_later() {
    let hour = Duration::from_secs(3600);
    let fetch: Fetch = Arc::new(|_| Box::pin(async { json_answer(200, sandbox("starting")) }));
    let config = ClientOptions {
        base_url: "http://example.test".into(),
        ..Default::default()
    };
    let setup = Setup {
        fetch: Some(fetch),
        ..Default::default()
    };
    let kyora = Client::with_setup(config, setup).unwrap();
    let bindings = kyora.bindings();
    for (flow, timeout, expected) in [
        ("restore", None, hour),
        ("restore", Some(hour * 2), hour),
        ("snapshot", None, hour),
        ("snapshot", Some(hour * 2), hour * 2),
        ("wait", None, hour),
        ("wait", Some(hour * 2), hour * 2),
    ] {
        let waiting = Waiting {
            call: CallOptions {
                timeout,
                ..Default::default()
            },
            ..Default::default()
        };
        let begun = Instant::now();
        let error = match flow {
            "restore" => ends(bindings.restore("{}".into(), None, waiting))
                .await
                .err(),
            "snapshot" => ends(bindings.snapshot("s", "{}".into(), waiting))
                .await
                .err(),
            _ => ends(bindings.wait(Subject::Id("s".into()), waiting))
                .await
                .err(),
        };
        assert_eq!(error.unwrap().code, "timeout");
        let took = begun.elapsed();
        let soonest = expected - Duration::from_secs(10);
        assert!(
            soonest < took && took <= expected,
            "{flow} {timeout:?} {took:?}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn only_the_create_carries_the_calls_headers() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let answers = Mutex::new(VecDeque::from([
        json_answer(202, ticket(1)),
        json_answer(201, sandbox("starting")),
        json_answer(200, sandbox("running")),
        json_answer(201, json!({"id":"p","status":"pending"})),
        json_answer(200, json!({"id":"p","status":"ready"})),
    ]));
    let log = seen.clone();
    let fetch: Fetch = Arc::new(move |request: reqwest::Request| {
        let method = request.method().to_string();
        let headers = request.headers();
        let carried = ["x-call", "idempotency-key"].map(|name| headers.contains_key(name));
        log.lock().unwrap().push((method, carried));
        let answer = answers.lock().unwrap().pop_front().unwrap();
        Box::pin(async move { answer })
    });
    let config = ClientOptions {
        base_url: "http://example.test".into(),
        ..Default::default()
    };
    let setup = Setup {
        fetch: Some(fetch),
        ..Default::default()
    };
    let kyora = Client::with_setup(config, setup).unwrap();
    let waiting = |idempotency_key| Waiting {
        call: CallOptions {
            headers: Headers::from([("x-call".into(), "1".into())]),
            ..Default::default()
        },
        idempotency_key,
        ..Default::default()
    };
    let bindings = kyora.bindings();
    let made = bindings.restore("{}".into(), None, waiting(Some("k".into())));
    made.await.unwrap().keep();
    let taken = bindings.snapshot("s", "{}".into(), waiting(None));
    taken.await.unwrap();
    let expected = [
        ("POST", [true, true]),
        ("GET", [false, false]),
        ("GET", [false, false]),
        ("POST", [true, false]),
        ("GET", [false, false]),
    ];
    let expected = expected.map(|(method, carried)| (method.to_owned(), carried));
    assert_eq!(*seen.lock().unwrap(), expected);
}

#[tokio::test(start_paused = true)]
async fn a_deadline_between_two_polls_of_a_ticket_says_so() {
    let mut answers = vec![json_answer(202, ticket(1))];
    answers.extend((0..8).map(|_| Err(lost("reset"))));
    let (kyora, _) = client(answers);
    let waiting = Waiting {
        call: CallOptions {
            timeout: Some(Duration::from_secs(3)),
            ..Default::default()
        },
        ..Default::default()
    };
    let made = kyora.bindings().create("{}".into(), None, waiting).await;
    let error = made.err().unwrap();
    assert_eq!(error.code, "timeout");
    assert_eq!(error.reason(), Some(&Reason::InLine));
}

#[tokio::test(start_paused = true)]
async fn a_cancelled_upload_ends_at_once_and_its_abort_goes_on() {
    let limit = Duration::from_secs(3);
    let limits = Limits {
        single_upload: PART,
        cleanup: limit,
        ..Default::default()
    };
    let start = json!({"uploadId":"u","partSize":PART,"maxPartBytes":PART,"maxParts":9});
    for to in [Destination::Files("s"), Destination::Object("b", "k")] {
        let (kyora, sent) = scripted(vec![json_answer(200, start.clone())], limits);
        let cancel = CancellationToken::new();
        let options = UploadOptions {
            call: CallOptions {
                cancel: cancel.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let data = Upload::from(vec![0; PART + 1]);
        let pause = Duration::from_secs(1);
        let begun = Instant::now();
        let stop = async {
            tokio::time::sleep(pause).await;
            cancel.cancel();
        };
        let upload = kyora.bindings().upload(to, data, options);
        let (result, ()) = ends(async { tokio::join!(upload, stop) }).await;
        assert_eq!(result.unwrap_err().code, "cancelled");
        assert!(took(begun, pause));
        settled(&kyora).await;
        assert!(took(begun, pause + limit));
        let sent = targets(&sent);
        assert_eq!(sent.len(), 3);
        assert!(sent[2].starts_with("DELETE "));
    }
}

#[tokio::test(start_paused = true)]
async fn a_cancel_while_a_failed_upload_is_aborted_hands_out_its_error_at_once() {
    let limit = Duration::from_secs(3);
    let limits = Limits {
        single_upload: PART,
        cleanup: limit,
        ..Default::default()
    };
    let start = json!({"uploadId":"u","partSize":PART,"maxPartBytes":PART,"maxParts":9});
    for to in [Destination::Files("s"), Destination::Object("b", "k")] {
        // the abort gets no answer
        let answers = vec![json_answer(200, start.clone()), json_answer(403, json!({}))];
        let (kyora, sent) = scripted(answers, limits);
        let cancel = CancellationToken::new();
        let options = UploadOptions {
            call: CallOptions {
                cancel: cancel.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let data = Upload::from(vec![0; PART + 1]);
        let begun = Instant::now();
        let stop = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            cancel.cancel();
        };
        let upload = kyora.bindings().upload(to, data, options);
        let (result, ()) = ends(async { tokio::join!(upload, stop) }).await;
        assert_eq!(result.unwrap_err().status, 403);
        assert!(took(begun, Duration::from_secs(1)));
        kyora.bindings().settled().await;
        assert!(took(begun, limit));
        let sent = targets(&sent);
        assert_eq!(sent.len(), 3);
        assert!(sent[2].starts_with("DELETE "));
    }
}

#[tokio::test(start_paused = true)]
async fn an_answer_that_ends_with_the_cancel_finishes_its_upload_or_aborts_it() {
    let limits = Limits {
        single_upload: PART,
        ..Default::default()
    };
    let start = json!({"uploadId":"u","partSize":PART,"maxPartBytes":PART});
    let uploads = [(PART, json!({"entries":1})), (PART + 1, start)];
    // which of the two is looked at first must not be up to chance
    for (size, body) in std::iter::repeat_n(uploads, 20).flatten() {
        let (end, ended) = tokio::sync::oneshot::channel::<()>();
        let end_of_body = ended.into_stream().filter_map(|_| async { None });
        let body = stream::iter([Ok(body.to_string().into())]).chain(end_of_body);
        let answered = Fetched {
            status: 200,
            headers: Default::default(),
            extensions: Default::default(),
            body: body.boxed(),
        };
        let (kyora, sent) = scripted(vec![Ok(answered)], limits);
        let cancel = CancellationToken::new();
        let options = UploadOptions {
            call: CallOptions {
                cancel: cancel.clone(),
                ..Default::default()
            },
            ..Default::default()
        };
        let to = Destination::Files("s");
        let upload = kyora.bindings().upload(to, vec![0; size].into(), options);
        // the call sees both at once
        let both = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            end.send(()).unwrap();
            cancel.cancel();
        };
        let (result, ()) = ends(async { tokio::join!(upload, both) }).await;
        let code = result.err().map(|error| error.code);
        settled(&kyora).await;
        let sent = targets(&sent);
        if size == PART {
            assert_eq!((code, sent.len()), (None, 1));
        } else {
            assert_eq!(code.as_deref(), Some("cancelled"));
            assert_eq!(sent.last().unwrap(), "DELETE /v1/sandboxes/s/uploads/u");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_call_dropped_outside_of_the_runtime_takes_back_what_it_owns() {
    let limits = Limits {
        single_upload: PART,
        ..Default::default()
    };
    let start = json!({"uploadId":"u","partSize":PART,"maxPartBytes":PART});
    for (first, last) in [
        (json_answer(202, ticket(1)), "DELETE /v1/queue/t"),
        (
            json_answer(201, sandbox("starting")),
            "DELETE /v1/sandboxes/s",
        ),
        (json_answer(200, start), "DELETE /v1/sandboxes/s/uploads/u"),
    ] {
        let (kyora, sent) = scripted(vec![first], limits);
        let bindings = kyora.bindings();
        let mut call = if last.contains("uploads") {
            let data = vec![0; PART + 1].into();
            let upload = bindings.upload(Destination::Files("s"), data, Default::default());
            upload.map(drop).boxed()
        } else {
            let restore = bindings.restore("{}".into(), None, Default::default());
            restore.map(drop).boxed()
        };
        let pause = tokio::time::timeout(Duration::from_secs(1), &mut call);
        assert!(pause.await.is_err());
        let mut expected = targets(&sent);
        assert!(!expected.iter().any(|target| target == last));
        expected.push(last.into());
        std::thread::scope(|threads| drop(threads.spawn(|| drop(call))));
        settled(&kyora).await;
        assert_eq!(targets(&sent), expected);
    }
}

#[tokio::test]
async fn an_uploads_last_answer_comes_out_as_it_came() {
    let body = r#"{"entries":1,"new":1.10,"n":123456789012345678901234567890}"#;
    let (kyora, _) = client(vec![answer(200, vec![Ok(body.into())])]);
    let to = Destination::Files("s");
    let bindings = kyora.bindings();
    let answer = bindings.upload(to, Upload::from("tar"), Default::default());
    assert_eq!(answer.await.unwrap(), body);
}

#[tokio::test(start_paused = true)]
async fn a_broken_archive_is_fetched_again_and_then_named() {
    for (archive, cut_off) in [(vec![7; 1024], false), (vec![], true)] {
        let answers = (0..4).map(|_| answer(200, vec![Ok(archive.clone())]));
        let (kyora, sent) = client(answers.collect());
        let files = kyora.files();
        let paths = ["a".to_owned()];
        let entries = files.download("s", &paths, Default::default()).await;
        let error = entries.err().unwrap();
        let Some(Reason::Archive(kind)) = error.reason() else {
            panic!("{error:?}")
        };
        assert_eq!(*kind == ErrorKind::UnexpectedEof, cut_off, "{kind:?}");
        assert_eq!(sent.lock().unwrap().len(), 4);
    }
}

#[tokio::test(start_paused = true)]
async fn a_lost_exec_says_how_its_stream_broke() {
    let named = started;
    let unnamed = || b"{\"type\":\"started\"}\n".to_vec();
    let line = |text: &str| Ok(format!("{text}\n").into_bytes());
    let window = Duration::ZERO;
    let ended = |frames: Vec<Result<Vec<u8>, Broken>>| answer(200, frames);
    let silent = Fetched {
        status: 200,
        headers: Default::default(),
        extensions: Default::default(),
        body: stream::iter([Ok(named().into())])
            .chain(stream::pending())
            .boxed(),
    };
    let refusal = json!({"error":"do_reset","message":"again"});
    let refused = Break::Refused(
        Some("execCommand"),
        "execCommand: again".into(),
        Some(Box::new(Reason::Refused(refusal.to_string().into()))),
    );
    let detached = r#"{"type":"detached","reason":"moved with kyora_test"}"#;
    let garbled = r#"{"type":"stdout","b64":"*"}"#;
    let moved = Break::LetGo(Some("moved with [token]".into()));
    for (first, last) in [
        (ended(vec![Ok(named())]), Break::Ended),
        (
            ended(vec![Ok(named()), Err(lost("reset"))]),
            Break::Lost("reset".into()),
        ),
        (ended(vec![Ok(named()), line(detached)]), moved),
        (
            ended(vec![Ok(named()), line(r#"{"type":"detached"}"#)]),
            Break::LetGo(None),
        ),
        (ended(vec![Ok(named()), line(garbled)]), Break::Garbled),
        (Ok(silent), Break::Silent(Duration::from_secs(60))),
        (json_answer(500, refusal), refused),
    ] {
        let (kyora, _) = client(vec![first]);
        let options = ExecOptions {
            call: once(),
            reattach_window: Some(window),
            ..Default::default()
        };
        let bindings = kyora.bindings();
        let result = bindings.exec("s", run("{}"), options, None).await;
        let error = result.err().unwrap();
        assert_eq!(error.code, "stream_lost");
        assert_eq!(error.reason(), Some(&Reason::NotAttached(last, window)));
    }

    // output without any bytes, or that can't be read, starts nothing: the command is asked for again
    let empty = r#"{"type":"stdout","data":""}"#;
    let still = r#"{"type":"gap","stream":"stdout","from":0,"to":0}"#;
    for frame in [empty, still, garbled] {
        let broken = ended(vec![line(frame), Err(lost("reset"))]);
        let (kyora, sent) = client(vec![broken, ended(vec![Ok(named()), Ok(exited())])]);
        let bindings = kyora.bindings();
        let run = bindings.exec("s", run("{}"), Default::default(), None);
        assert!(run.await.is_ok(), "{frame}");
        assert_eq!(sent.lock().unwrap().len(), 2);
    }

    let (kyora, sent) = client(vec![ended(vec![Ok(unnamed())])]);
    let bindings = kyora.bindings();
    let result = bindings
        .exec("s", run("{}"), Default::default(), None)
        .await;
    let error = result.err().unwrap();
    assert_eq!(error.reason(), Some(&Reason::NeverNamed(Break::Ended)));
    assert_eq!(sent.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_exec_keeps_the_words_of_its_error_and_of_a_wait_that_is_too_long() {
    for (frame, message) in [
        (
            r#"{"type":"error","message":"no such file"}"#,
            Some("no such file"),
        ),
        (r#"{"type":"error"}"#, None),
    ] {
        let frames = vec![Ok(started()), Ok(format!("{frame}\n").into_bytes())];
        let (kyora, _) = client(vec![answer(200, frames)]);
        let bindings = kyora.bindings();
        let result = bindings
            .exec("s", run("{}"), Default::default(), None)
            .await;
        let error = result.err().unwrap();
        assert_eq!(error.code, "exec_error");
        let message = message.map(str::to_owned);
        assert_eq!(error.reason(), Some(&Reason::Exec(message)));
    }

    let refusal = json!({"error":"do_reset","retryAfterMs":3_600_000});
    let body = refusal.to_string();
    let (kyora, sent) = client(vec![
        answer(200, vec![Ok(started())]),
        json_answer(503, refusal),
    ]);
    let bindings = kyora.bindings();
    let result = bindings
        .exec("s", run("{}"), Default::default(), None)
        .await;
    let error = result.err().unwrap();
    assert_eq!((error.code.as_str(), error.status), ("do_reset", 503));
    let inner = Some(Box::new(Reason::Refused(body.into())));
    assert_eq!(error.reason(), Some(&Reason::TooLong(inner)));
    assert!(error.detached.is_some());
    assert_eq!(sent.lock().unwrap().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn settled_does_not_wait_for_the_cleanups_that_others_make_meanwhile() {
    let second = Duration::from_secs(1);
    let fetch: Fetch = Arc::new(move |request: reqwest::Request| {
        let slow = request.method() == "DELETE";
        Box::pin(async move {
            if slow {
                tokio::time::sleep(second * 3).await;
            }
            json_answer(200, sandbox("starting"))
        })
    });
    let config = ClientOptions {
        base_url: "http://example.test".into(),
        ..Default::default()
    };
    let setup = Setup {
        fetch: Some(fetch),
        ..Default::default()
    };
    let kyora = Client::with_setup(config, setup).unwrap();
    let other = kyora.clone();
    let busy = tokio::spawn(async move {
        loop {
            let made = other
                .bindings()
                .create("{}".into(), None, Default::default());
            drop(made.await);
            tokio::time::sleep(second).await;
        }
    });
    // deletes began at 0, 1 and 2 s
    tokio::time::sleep(second * 5 / 2).await;
    let begun = Instant::now();
    settled(&kyora).await;
    let took = begun.elapsed();
    assert!(took > second * 2 && took < second * 3, "{took:?}");
    busy.abort();
}
