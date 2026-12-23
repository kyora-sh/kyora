#![cfg(feature = "bindings")]

use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use futures::{StreamExt, TryStreamExt, stream};
use kyora::{bindings::*, wire::ExecRequest, *};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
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
        body: stream::iter(body).map_ok(Into::into).boxed(),
    })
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
    (Client::with_setup(config, setup).unwrap(), sent)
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
    let encoded = json!({"error":"nope","t":STANDARD_NO_PAD.encode(TOKEN)}).to_string();
    let no_text = b"\xff\xfe not text".to_vec();
    for (body, code, expected) in [
        (plain.into(), "nope", plain.into()),
        (shown.into(), "nope", shown.replace(TOKEN, "[token]").into()),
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
    let serve = async {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(socket.read(&mut [0; 4096]).await.unwrap() > 0);
        let head = "HTTP/1.1 302 Found\r\nlocation: /elsewhere\r\ncontent-length: 0\r\n\r\n";
        socket.write_all(head.as_bytes()).await.unwrap();
        socket
    };
    let call = CallOptions {
        timeout: Some(Duration::from_secs(10)),
        ..once()
    };
    let (reply, _socket) = tokio::join!(
        kyora.bindings().reply("getMe", Input::default(), call),
        serve
    );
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
    assert!(sent.lock().unwrap().is_empty());
}
