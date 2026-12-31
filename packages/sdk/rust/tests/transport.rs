use futures::{StreamExt, TryStreamExt, future::BoxFuture};
use kyora::{wire::*, *};
use serde_json::{Value, json};
use std::{io::ErrorKind, task::Poll, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    time::{self, Instant, timeout},
};

struct Server {
    listener: TcpListener,
    client: Client,
}

struct Request {
    stream: TcpStream,
    target: String,
    headers: String,
    body: Vec<u8>,
}

impl Server {
    async fn new() -> Self {
        Self::configured(ClientOptions {
            token: None,
            ..Default::default()
        })
        .await
    }

    async fn configured(mut options: ClientOptions) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        options.base_url = format!("http://{}", listener.local_addr().unwrap());
        Self {
            listener,
            client: Client::new(options).unwrap(),
        }
    }

    async fn request(&self) -> Request {
        timeout(Duration::from_secs(5), async {
            let (socket, _) = self.listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let target = line.split_once(" HTTP/").unwrap().0.to_owned();
            let mut size = 0;
            let mut headers = String::new();
            loop {
                line.clear();
                assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                headers.push_str(&line.to_lowercase());
                if let Some(len) = line.to_lowercase().strip_prefix("content-length:") {
                    size = len.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; size];
            reader.read_exact(&mut body).await.unwrap();
            Request {
                stream: reader.into_inner(),
                target,
                headers,
                body,
            }
        })
        .await
        .expect("expected request")
    }

    async fn reply(&self, status: u16, body: Value) -> String {
        let request = self.request().await;
        let target = request.target.clone();
        let body = body.to_string();
        request.send(status, &body, body.len()).await;
        target
    }
}

impl Request {
    async fn send(mut self, status: u16, body: &str, length: usize) -> TcpStream {
        let data = format!(
            "HTTP/1.1 {status} Test\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
        );
        self.stream.write_all(data.as_bytes()).await.unwrap();
        self.stream
    }
}

fn sandbox(status: &str) -> Sandbox {
    let mut sb = Sandbox::default();
    sb.id = "s".into();
    sb.status = status.into();
    sb
}

fn queued() -> Value {
    let mut t = QueueTicket::default();
    t.ticket = "t".into();
    t.status = "queued".into();
    json!(t)
}

#[tokio::test]
async fn dropped_ticket_retries_cleanup() {
    let server = Server::new().await;
    let client = server.client.clone();
    let task = tokio::spawn(async move {
        client
            .sandboxes()
            .create(Default::default(), Default::default())
            .await
    });
    server.reply(202, queued()).await;
    let poll = server.request().await;
    assert!(poll.target.starts_with("GET /v1/queue/t"));
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(
        server.reply(503, json!({"error":"do_reset"})).await,
        "DELETE /v1/queue/t"
    );
    assert_eq!(server.reply(200, json!({})).await, "DELETE /v1/queue/t");
}

#[tokio::test]
async fn dropped_restore_deletes_owned_sandbox() {
    let server = Server::new().await;
    let client = server.client.clone();
    let task = tokio::spawn(async move {
        client
            .snapshots()
            .restore(
                "snap",
                Default::default(),
                WaitOptions {
                    interval: Some(Duration::ZERO),
                    ..Default::default()
                },
            )
            .await
    });
    server.reply(201, json!(sandbox("starting"))).await;
    let poll = server.request().await;
    assert_eq!(poll.target, "GET /v1/sandboxes/s");
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(server.reply(200, json!({})).await, "DELETE /v1/sandboxes/s");
}

#[tokio::test]
async fn a_call_dropped_outside_of_its_runtime_takes_back_what_it_owns() {
    let server = Server::new().await;
    let (sandboxes, snapshots) = (server.client.sandboxes(), server.client.snapshots());
    let create = sandboxes.create(Default::default(), Default::default());
    let restore = snapshots.restore("snap", Default::default(), Default::default());
    let calls: [(BoxFuture<'_, _>, _, _, _); 2] = [
        (Box::pin(create), 202, queued(), "/v1/queue/t"),
        (
            Box::pin(restore),
            201,
            json!(sandbox("starting")),
            "/v1/sandboxes/s",
        ),
    ];
    for (mut call, status, answer, owned) in calls {
        tokio::select! {
            poll = async {
                server.reply(status, answer).await;
                server.request().await
            } => assert!(poll.target.starts_with(&format!("GET {owned}"))),
            _ = &mut call => panic!("the call ended before its poll"),
        }
        std::thread::scope(|threads| drop(threads.spawn(|| drop(call))));
        assert_eq!(
            server.reply(200, json!({})).await,
            format!("DELETE {owned}")
        );
    }
}

#[tokio::test]
async fn a_create_whose_first_callback_panics_takes_back_what_it_owns() {
    for (status, answer, owned) in [
        (201, json!(sandbox("running")), "/v1/sandboxes/s"),
        (202, queued(), "/v1/queue/t"),
    ] {
        let server = Server::new().await;
        let client = server.client.clone();
        let task = tokio::spawn(async move {
            let options = WaitOptions {
                on_progress: Some(Box::new(|_| panic!("stop"))),
                ..Default::default()
            };
            client.sandboxes().create(Default::default(), options).await
        });
        server.reply(status, answer).await;
        assert_eq!(
            server.reply(200, json!({})).await,
            format!("DELETE {owned}")
        );
        assert!(task.await.unwrap_err().is_panic());
    }
}

const SETTLE: Duration = Duration::from_millis(50);

/// answers a call, and cancels it (or lets its deadline pass) once the whole answer is there but before
/// the call looks again: `last` goes out on its own while nobody polls the call
async fn stop_as_the_answer_ends<T>(
    server: &Server,
    call: &mut (impl Future<Output = T> + Unpin),
    (status, body): (u16, &str),
    stop: Option<&CancellationToken>,
) {
    let (start, last) = body.split_at(body.len() - 1);
    let mut socket = tokio::select! {
        socket = async {
            let socket = server.request().await.send(status, start, body.len()).await;
            time::sleep(SETTLE).await;
            socket
        } => socket,
        _ = &mut *call => panic!("the call ended before its answer"),
    };
    socket.write_all(last.as_bytes()).await.unwrap();
    // the start holds up the end for as long as the call has not read it
    let mut tries = 0;
    while !taken_in(&mut socket).await {
        tries += 1;
        assert!(tries < 4, "the client did not take in the whole answer");
        assert!(futures::poll!(&mut *call).is_pending());
    }
    stop_call(stop).await;
}

/// whether the client has the whole answer: its side of the connection closes then
async fn taken_in(socket: &mut TcpStream) -> bool {
    let closed = match timeout(Duration::from_secs(2), socket.read(&mut [0])).await {
        Ok(closed) => closed,
        Err(_) => {
            // a machine that stood still brings the close and the end of the time at once
            tokio::task::yield_now().await;
            socket.try_read(&mut [0])
        }
    };
    match closed {
        Err(error) if error.kind() == ErrorKind::WouldBlock => false,
        closed => {
            assert!(matches!(closed, Ok(0) | Err(_)));
            true
        }
    }
}

/// cancels a call or lets its deadline pass
async fn stop_call(stop: Option<&CancellationToken>) {
    match stop {
        Some(cancel) => cancel.cancel(),
        None => {
            time::pause();
            time::advance(Duration::from_secs(31)).await;
            time::resume();
        }
    }
}

fn stoppable(cancelled: bool) -> (CallOptions, CancellationToken, &'static str) {
    let cancel = CancellationToken::new();
    let call = CallOptions {
        cancel: cancel.clone(),
        deadline: Some(Instant::now() + Duration::from_secs(30)),
        ..Default::default()
    };
    (
        call,
        cancel,
        if cancelled { "cancelled" } else { "timeout" },
    )
}

#[tokio::test]
async fn a_ticket_that_comes_as_the_create_ends_is_taken_out_of_line() {
    for cancelled in [true, false] {
        let server = Server::new().await;
        let (call, cancel, code) = stoppable(cancelled);
        let sandboxes = server.client.sandboxes();
        let mut create = Box::pin(sandboxes.create(
            Default::default(),
            WaitOptions {
                call,
                ..Default::default()
            },
        ));
        let answer = queued().to_string();
        let stop = cancelled.then_some(&cancel);
        let answer = (202, answer.as_str());
        stop_as_the_answer_ends(&server, &mut create, answer, stop).await;
        let (created, target) = tokio::join!(create, server.reply(200, json!({})));
        assert_eq!(created.unwrap_err().code, code);
        assert_eq!(target, "DELETE /v1/queue/t");
    }
}

#[tokio::test]
async fn a_sandbox_that_comes_as_its_wait_in_line_is_cancelled_is_handed_over() {
    let server = Server::new().await;
    let (call, cancel, _) = stoppable(true);
    let sandboxes = server.client.sandboxes();
    let mut create = Box::pin(sandboxes.create(
        Default::default(),
        WaitOptions {
            call,
            ..Default::default()
        },
    ));
    tokio::select! {
        _ = server.reply(202, queued()) => (),
        _ = &mut create => panic!("the create ended before its answer"),
    }
    let answer = json!(sandbox("running")).to_string();
    let answer = (200, answer.as_str());
    stop_as_the_answer_ends(&server, &mut create, answer, Some(&cancel)).await;
    assert_eq!(create.await.unwrap().id, "s");
    assert!(timeout(SETTLE, server.listener.accept()).await.is_err());
}

#[tokio::test]
async fn a_running_sandbox_that_comes_as_its_call_ends_is_handed_over() {
    for (restores, cancelled) in [(false, true), (false, false), (true, true), (true, false)] {
        let server = Server::new().await;
        let (call, cancel, _) = stoppable(cancelled);
        let options = WaitOptions {
            call,
            ..Default::default()
        };
        let sandboxes = server.client.sandboxes();
        let snapshots = server.client.snapshots();
        let mut made: BoxFuture<Result<Sandbox>> = if restores {
            Box::pin(snapshots.restore("snap", Default::default(), options))
        } else {
            Box::pin(sandboxes.create(Default::default(), options))
        };
        let answer = json!(sandbox("running")).to_string();
        let answer = (201, answer.as_str());
        let stop = cancelled.then_some(&cancel);
        stop_as_the_answer_ends(&server, &mut made, answer, stop).await;
        assert_eq!(made.await.unwrap().id, "s");
        assert!(timeout(SETTLE, server.listener.accept()).await.is_err());
    }
}

#[tokio::test]
async fn a_sandbox_that_runs_already_is_not_waited_for_even_after_a_cancel() {
    let server = Server::new().await;
    let (call, cancel, _) = stoppable(true);
    cancel.cancel();
    let options = WaitOptions {
        call,
        ..Default::default()
    };
    let sandboxes = server.client.sandboxes();
    let running = sandboxes.wait_until_running(sandbox("running"), options);
    assert_eq!(running.await.unwrap().id, "s");
}

#[tokio::test]
async fn a_restore_reports_each_step_and_its_polls_carry_nothing_of_the_call() {
    let server = Server::new().await;
    let mut events = Vec::new();
    let options = WaitOptions {
        call: CallOptions {
            headers: Headers::from([("x-call".into(), "1".into())]),
            ..Default::default()
        },
        interval: Some(Duration::from_millis(1)),
        idempotency_key: Some("k".into()),
        on_progress: Some(Box::new(|progress| {
            events.push(match progress {
                Progress::Replayed(value) => format!("replayed {value:?}"),
                Progress::Queued(ticket) => format!("queued {}", ticket.ticket),
                Progress::Sandbox(sandbox) => format!("sandbox {}", sandbox.status),
                _ => "other".into(),
            })
        })),
        ..Default::default()
    };
    let snapshots = server.client.snapshots();
    let serve = async {
        let mut carried = Vec::new();
        for (status, body) in [
            (202, queued()),
            (202, queued()),
            (201, json!(sandbox("starting"))),
            (200, json!(sandbox("running"))),
        ] {
            let request = server.request().await;
            let has = |name: &str| request.headers.contains(name);
            carried.push((has("x-call:"), has("idempotency-key:")));
            let body = body.to_string();
            request.send(status, &body, body.len()).await;
        }
        carried
    };
    let restore = snapshots.restore("snap", Default::default(), options);
    let (restored, carried) = tokio::join!(restore, serve);
    assert_eq!(restored.unwrap().status, "running");
    assert_eq!(carried[0], (true, true));
    assert_eq!(carried[1..], [(false, false); 3]);
    assert_eq!(
        events,
        [
            "replayed None",
            "queued t",
            "queued t",
            "sandbox starting",
            "sandbox running",
        ]
    );
}

#[tokio::test]
async fn a_restore_never_deletes_a_sandbox_that_may_be_somebody_elses() {
    for queues in [true, false] {
        let server = Server::new().await;
        let options = WaitOptions {
            interval: Some(Duration::from_millis(1)),
            idempotency_key: Some("k".into()),
            ..Default::default()
        };
        let serve = async {
            if queues {
                server.reply(202, queued()).await;
            }
            server.reply(201, json!(sandbox("starting"))).await;
            server.reply(200, json!(sandbox("failed"))).await;
        };
        let snapshots = server.client.snapshots();
        let restore = snapshots.restore("snap", Default::default(), options);
        let (restored, ()) = tokio::join!(restore, serve);
        assert_eq!(restored.unwrap_err().sandbox_id.as_deref(), Some("s"));
        assert!(timeout(SETTLE, server.listener.accept()).await.is_err());
    }
}

#[tokio::test]
async fn a_wait_for_a_sandbox_keeps_the_calls_headers_and_retries() {
    let server = Server::new().await;
    let options = WaitOptions {
        call: CallOptions {
            headers: Headers::from([("x-call".into(), "1".into())]),
            retry: Some(RetryOptions::DISABLED),
            ..Default::default()
        },
        interval: Some(Duration::from_millis(1)),
        ..Default::default()
    };
    let serve = async {
        for (status, body) in [(200, json!(sandbox("starting"))), (503, json!({}))] {
            let request = server.request().await;
            assert!(request.headers.contains("x-call:"));
            let body = body.to_string();
            request.send(status, &body, body.len()).await;
        }
    };
    let sandboxes = server.client.sandboxes();
    let wait = sandboxes.wait_until_running("s", options);
    let (waited, ()) = tokio::join!(wait, serve);
    assert_eq!(waited.unwrap_err().status, 503);
}

#[tokio::test]
async fn a_wait_ends_after_an_hour_and_a_restores_wait_never_later() {
    let hour = Duration::from_secs(3600);
    for (restores, given, expected) in [
        (true, None, hour),
        // with time left it waits for its delete, five seconds at most
        (true, Some(hour * 2), hour + Duration::from_secs(5)),
        (false, None, hour),
        (false, Some(hour * 2), hour * 2),
    ] {
        let server = Server::configured(ClientOptions {
            timeout: hour * 4,
            token: None,
            ..Default::default()
        })
        .await;
        let options = WaitOptions {
            call: CallOptions {
                timeout: given,
                ..Default::default()
            },
            interval: Some(Duration::from_millis(1)),
            ..Default::default()
        };
        let snapshots = server.client.snapshots();
        let begun = Instant::now();
        let mut snapshot = Snapshot::default();
        snapshot.id = "p".into();
        snapshot.status = "pending".into();
        let (mut made, answer): (BoxFuture<Result<()>>, _) = if restores {
            let restore = snapshots.restore("p", Default::default(), options);
            let made = async { restore.await.map(drop) };
            (Box::pin(made), json!(sandbox("starting")))
        } else {
            let create = snapshots.create("s", Default::default(), options);
            let made = async { create.await.map(drop) };
            (Box::pin(made), json!(snapshot))
        };
        // the first poll gets no answer
        let _poll = tokio::select! {
            poll = async {
                server.reply(201, answer).await;
                server.request().await
            } => poll,
            _ = &mut made => panic!("the wait ended early"),
        };
        time::pause();
        let error = timeout(hour * 5, made).await.unwrap().unwrap_err();
        assert_eq!(error.code, "timeout");
        let took = begun.elapsed();
        time::resume();
        let range = expected - Duration::from_secs(1)..expected + Duration::from_secs(60);
        assert!(range.contains(&took), "{restores} {given:?} {took:?}");
        if restores && given.is_none() {
            let target = server.reply(200, json!({})).await;
            assert_eq!(target, "DELETE /v1/sandboxes/s");
        }
    }
}

#[test]
fn every_flow_can_be_spawned() {
    fn spawnable(_: impl Send) {}
    let client = Client::new(ClientOptions::default()).unwrap();
    let (sandboxes, snapshots) = (client.sandboxes(), client.snapshots());
    spawnable(sandboxes.create(Default::default(), Default::default()));
    spawnable(sandboxes.ticket("t", Default::default()));
    spawnable(sandboxes.wait_until_running("s", Default::default()));
    spawnable(snapshots.create("s", Default::default(), Default::default()));
    spawnable(snapshots.restore("p", Default::default(), Default::default()));
}

#[tokio::test]
async fn a_restored_sandbox_that_comes_as_the_restore_ends_is_deleted() {
    for cancelled in [true, false] {
        let server = Server::new().await;
        let (call, cancel, code) = stoppable(cancelled);
        let snapshots = server.client.snapshots();
        let mut restore = Box::pin(snapshots.restore(
            "snap",
            Default::default(),
            WaitOptions {
                call,
                ..Default::default()
            },
        ));
        let answer = json!(sandbox("starting")).to_string();
        let stop = cancelled.then_some(&cancel);
        let answer = (201, answer.as_str());
        stop_as_the_answer_ends(&server, &mut restore, answer, stop).await;
        let (restored, target) = tokio::join!(restore, server.reply(200, json!({})));
        assert_eq!(restored.unwrap_err().code, code);
        assert_eq!(target, "DELETE /v1/sandboxes/s");
    }
}

#[tokio::test]
async fn an_upload_that_opens_as_the_call_ends_is_aborted() {
    for (object, cancelled) in [(true, true), (true, false), (false, true), (false, false)] {
        let server = Server::new().await;
        let (call, cancel, code) = stoppable(cancelled);
        let options = UploadOptions {
            call,
            ..Default::default()
        };
        let data = vec![0u8; 64 * 1024 * 1024 + 1];
        let client = &server.client;
        let mut put = Box::pin(async move {
            if object {
                let objects = client.storage().objects();
                objects.put("b", "k", data, options).await.map(drop)
            } else {
                client
                    .files()
                    .upload_tar("s", data, options)
                    .await
                    .map(drop)
            }
        });
        let answer = json!({"uploadId":"u","maxPartBytes":65536,"partSize":65536,"maxParts":2000})
            .to_string();
        let stop = cancelled.then_some(&cancel);
        let answer = (201, answer.as_str());
        stop_as_the_answer_ends(&server, &mut put, answer, stop).await;
        let (sent, target) = tokio::join!(put, server.reply(200, json!({})));
        assert_eq!(sent.unwrap_err().code, code);
        assert_eq!(
            target,
            if object {
                "DELETE /v1/storage/buckets/b/o/k?uploadId=u"
            } else {
                "DELETE /v1/sandboxes/s/uploads/u"
            }
        );
    }
}

#[tokio::test]
async fn a_command_that_is_named_as_its_call_is_cancelled_is_cancelled_too() {
    let server = Server::new().await;
    let (call, cancel, code) = stoppable(true);
    let exec = server.client.exec();
    let options = ExecOptions {
        call,
        ..Default::default()
    };
    let mut run = Box::pin(exec.run("s", ExecRequest::default(), options));
    let answer = "{\"type\":\"started\",\"id\":\"e\",\"resumable\":true}\n";
    stop_as_the_answer_ends(&server, &mut run, (200, answer), Some(&cancel)).await;
    // a server that is too busy for it is asked again
    let stops = async {
        let busy = server.reply(429, json!({"error":"busy"})).await;
        [busy, server.reply(200, json!({"cancelled":true})).await]
    };
    let (ran, targets) = tokio::join!(run, stops);
    assert_eq!(ran.unwrap_err().code, code);
    assert_eq!(targets, ["POST /v1/sandboxes/s/execs/e/cancel"; 2]);
}

#[tokio::test]
async fn a_command_that_fails_as_its_call_is_cancelled_is_cancelled_too() {
    let server = Server::new().await;
    let (call, cancel, _) = stoppable(true);
    let options = ExecOptions {
        call,
        ..Default::default()
    };
    let exec = server.client.exec();
    let mut run = exec.run_stream("s", ExecRequest::default(), options);
    let begun = "{\"type\":\"started\",\"id\":\"e\",\"resumable\":true}\n\
        {\"type\":\"stdout\",\"data\":\"a\"}\n";
    let failed = "{\"type\":\"error\",\"message\":\"failed\"}\n";
    let answer = async {
        let length = begun.len() + failed.len();
        server.request().await.send(200, begun, length).await
    };
    let (mut socket, output) = tokio::join!(answer, run.next());
    assert!(matches!(output, Some(Ok(ExecEvent::Stdout(data))) if data == b"a"));
    assert!(futures::poll!(run.next()).is_pending());
    socket.write_all(failed.as_bytes()).await.unwrap();
    assert!(taken_in(&mut socket).await);
    cancel.cancel();
    let (ended, target) = tokio::join!(run.next(), server.reply(200, json!({"cancelled":true})));
    assert_eq!(ended.unwrap().err().unwrap().code, "exec_error");
    assert_eq!(target, "POST /v1/sandboxes/s/execs/e/cancel");
}

#[tokio::test]
async fn a_command_that_is_named_before_its_call_looks_at_the_answer_is_not_lost() {
    for cancelled in [true, false] {
        let server = Server::new().await;
        let (call, cancel, code) = stoppable(cancelled);
        let exec = server.client.exec();
        let mut run = Box::pin(exec.run(
            "s",
            ExecRequest::default(),
            ExecOptions {
                call,
                ..Default::default()
            },
        ));
        let request = tokio::select! {
            request = server.request() => request,
            _ = &mut run => panic!("the call ended before its answer"),
        };
        let started = "{\"type\":\"started\",\"id\":\"e\",\"resumable\":true}\n";
        let mut socket = request.send(200, started, started.len()).await;
        assert!(taken_in(&mut socket).await);
        stop_call(cancelled.then_some(&cancel)).await;
        let error = if cancelled {
            let (ran, target) = tokio::join!(run, server.reply(200, json!({"cancelled":true})));
            assert_eq!(target, "POST /v1/sandboxes/s/execs/e/cancel");
            ran.unwrap_err()
        } else {
            run.await.unwrap_err()
        };
        assert_eq!(error.code, code);
        assert_eq!(error.detached.unwrap().exec_id.as_deref(), Some("e"));
    }
}

#[tokio::test]
async fn a_cancel_stops_an_exec_that_always_has_output_ready() {
    let server = Server::new().await;
    let (call, cancel, _) = stoppable(true);
    let options = ExecOptions {
        call,
        cancel_on_abort: Some(false),
        ..Default::default()
    };
    let mut events = server
        .client
        .exec()
        .run_stream("s", ExecRequest::default(), options);
    let output = "{\"type\":\"stdout\",\"data\":\"x\"}\n".repeat(1000);
    let (first, _open) = tokio::join!(events.next(), async {
        server.request().await.send(200, &output, 1 << 20).await
    });
    assert!(matches!(first, Some(Ok(ExecEvent::Stdout(_)))));
    time::sleep(SETTLE).await;
    let next = futures::poll!(events.next());
    assert!(matches!(next, Poll::Ready(Some(Ok(ExecEvent::Stdout(_))))));
    cancel.cancel();
    assert_eq!(events.next().await.unwrap().unwrap_err().code, "cancelled");
}

#[tokio::test]
async fn an_upload_that_only_gets_empty_chunks_ends_at_a_cancel_and_at_its_deadline() {
    let limit = Duration::from_secs(10);
    for pauses_first in [true, false] {
        for cancelled in [true, false] {
            let server = Server::new().await;
            let (mut call, cancel, code) = stoppable(cancelled);
            if !pauses_first && !cancelled {
                call.deadline = Some(Instant::now() + Duration::from_millis(100));
            }
            let (mut reads, begun, stop) = (0_u64, std::time::Instant::now(), cancel.clone());
            let source = futures::stream::poll_fn(move |_| {
                reads += 1;
                assert!(begun.elapsed() < limit, "the upload reads on");
                if pauses_first && reads == 1 {
                    return Poll::Pending;
                }
                if cancelled && reads == 2 {
                    let stop = stop.clone();
                    tokio::spawn(async move { stop.cancel() });
                }
                Poll::Ready(Some(Ok::<_, std::io::Error>(bytes::Bytes::new())))
            });
            let files = server.client.files();
            let options = UploadOptions {
                call,
                ..Default::default()
            };
            let mut upload = Box::pin(files.upload_tar("s", Upload::stream(source), options));
            if pauses_first {
                assert!(futures::poll!(&mut upload).is_pending());
                stop_call(cancelled.then_some(&cancel)).await;
            }
            let ended = timeout(limit * 2, upload).await.unwrap();
            assert_eq!(ended.unwrap_err().code, code);
        }
    }
}

#[tokio::test]
async fn dropped_multipart_aborts_started_uploads() {
    for object in [true, false] {
        let server = Server::new().await;
        let client = server.client.clone();
        let task = tokio::spawn(async move {
            let data = vec![0u8; 64 * 1024 * 1024 + 1];
            if object {
                client
                    .storage()
                    .objects()
                    .put("b", "k", data, Default::default())
                    .await
                    .map(drop)
            } else {
                client
                    .files()
                    .upload_tar("s", data, Default::default())
                    .await
                    .map(drop)
            }
        });
        server
            .reply(
                201,
                json!({"uploadId":"u","maxPartBytes":65536,"partSize":65536,"maxParts":2000}),
            )
            .await;
        let part = server.request().await;
        assert!(part.target.starts_with("PUT "));
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        let target = server.reply(200, json!({})).await;
        assert_eq!(
            target,
            if object {
                "DELETE /v1/storage/buckets/b/o/k?uploadId=u"
            } else {
                "DELETE /v1/sandboxes/s/uploads/u"
            }
        );
    }
}

#[tokio::test]
async fn exhausted_part_limit_aborts_before_another_put() {
    let server = Server::new().await;
    let objects = server.client.storage().objects();
    let data = vec![0u8; 64 * 1024 * 1024 + 1];
    let (result, _) = tokio::join!(objects.put("b", "k", data, Default::default()), async {
        server
            .reply(
                201,
                json!({"uploadId":"u","maxPartBytes":65536,"maxParts":1}),
            )
            .await;
        let part = server
            .reply(200, json!({"partNumber":1,"etag":"first"}))
            .await;
        assert!(part.starts_with("PUT ") && part.contains("partNumber=1"));
        assert_eq!(
            server.reply(200, json!({})).await,
            "DELETE /v1/storage/buckets/b/o/k?uploadId=u"
        );
    });
    let err = result.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("invalid_request", 0));
}

async fn restore_request(
    server: &Server,
    status: &str,
    restore: &mut (impl Future<Output = Result<Sandbox>> + Unpin),
) -> Request {
    tokio::select! {
        result = restore => panic!("unexpected early result {result:?}"),
        request = async {
            server.reply(201, json!(sandbox(status))).await;
            server.request().await
        } => request,
    }
}

#[tokio::test]
async fn restore_deadline_leaves_one_delete_running() {
    for status in ["starting", "failed"] {
        let server = Server::new().await;
        let snapshots = server.client.snapshots();
        let options = WaitOptions {
            interval: Some(Duration::ZERO),
            call: CallOptions {
                timeout: Some(Duration::from_secs(3)),
                ..Default::default()
            },
            ..Default::default()
        };
        let mut restore = std::pin::pin!(snapshots.restore("snap", Default::default(), options));
        let request = restore_request(&server, status, &mut restore).await;
        time::pause();
        time::advance(Duration::from_secs(3)).await;
        let err = timeout(Duration::from_secs(1), restore)
            .await
            .unwrap()
            .unwrap_err();
        time::resume();
        assert_eq!(err.sandbox_id.as_deref(), Some("s"));
        let mut delete = if status == "starting" {
            assert_eq!(request.target, "GET /v1/sandboxes/s");
            assert_eq!(err.code, "timeout");
            server.request().await
        } else {
            assert_eq!(err.code, "sandbox_ended");
            request
        };
        assert_eq!(delete.target, "DELETE /v1/sandboxes/s");
        let mut byte = [0];
        tokio::select! {
            _ = delete.stream.read(&mut byte) => panic!("delete abandoned"),
            _ = server.listener.accept() => panic!("duplicate delete"),
            _ = time::sleep(Duration::from_millis(100)) => {}
        }
        delete.send(204, "", 0).await;
    }
}

#[tokio::test]
async fn failed_restore_waits_for_delete_with_time_left() {
    let server = Server::new().await;
    let snapshots = server.client.snapshots();
    let mut restore =
        std::pin::pin!(snapshots.restore("snap", Default::default(), Default::default()));
    let delete = restore_request(&server, "failed", &mut restore).await;
    assert_eq!(delete.target, "DELETE /v1/sandboxes/s");
    poll_response(&mut restore).await;
    time::resume();
    delete.send(204, "", 0).await;
    let err = restore.await.unwrap_err();
    assert_eq!(err.code, "sandbox_ended");
    assert_eq!(err.sandbox_id, None);
}

#[tokio::test]
async fn failed_restore_retries_and_reports_orphans() {
    for status in [200, 403] {
        let server = Server::new().await;
        let snapshots = server.client.snapshots();
        let (result, _) = tokio::join!(
            snapshots.restore("snap", Default::default(), Default::default()),
            async {
                server.reply(201, json!(sandbox("failed"))).await;
                assert_eq!(
                    server.reply(503, json!({"error":"do_reset"})).await,
                    "DELETE /v1/sandboxes/s"
                );
                assert_eq!(
                    server.reply(status, json!({})).await,
                    "DELETE /v1/sandboxes/s"
                );
            }
        );
        let err = result.unwrap_err();
        assert_eq!(err.code, "sandbox_ended");
        assert_eq!(err.sandbox_id.as_deref(), (status == 403).then_some("s"));
    }
}

#[tokio::test]
async fn blank_ticket_fails_before_progress() {
    let server = Server::new().await;
    let sandboxes = server.client.sandboxes();
    let mut body = queued();
    body["ticket"] = json!(" \t\n");
    let mut reported = false;
    let options = WaitOptions {
        on_progress: Some(Box::new(|_| reported = true)),
        ..Default::default()
    };
    let (result, _) = tokio::join!(
        timeout(
            Duration::from_secs(2),
            sandboxes.create(Default::default(), options)
        ),
        server.reply(202, body)
    );
    let err = result.unwrap().unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("bad_response", 202));
    assert_eq!(err.operation, Some("createSandbox"));
    assert!(!reported);
}

#[tokio::test]
async fn queued_sandbox_cannot_replace_a_missing_ticket() {
    let server = Server::new().await;
    let sandboxes = server.client.sandboxes();
    let mut body = json!(sandbox("queued"));
    body["ticket"] = json!(" ");
    let (result, _) = tokio::join!(
        sandboxes.ticket("t", Default::default()),
        server.reply(202, body)
    );
    let err = result.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("bad_response", 202));
}

#[tokio::test]
async fn only_create_accepts_a_sandbox_on_202() {
    let server = Server::new().await;
    let sandboxes = server.client.sandboxes();
    let body = json!(sandbox("running"));
    let (created, _) = tokio::join!(
        sandboxes.create(Default::default(), Default::default()),
        server.reply(202, body.clone())
    );
    assert_eq!(created.unwrap().id, "s");

    let (ticket, _) = tokio::join!(
        sandboxes.ticket("t", Default::default()),
        server.reply(202, body)
    );
    let err = ticket.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("bad_response", 202));
    assert_eq!(err.operation, Some("getQueueTicket"));
}

#[tokio::test]
async fn queue_rejects_empty_sandbox_ids() {
    let server = Server::new().await;
    let sandboxes = server.client.sandboxes();
    let (result, _) = tokio::join!(
        sandboxes.ticket("t", Default::default()),
        server.reply(201, json!(Sandbox::default()))
    );
    let err = result.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("bad_response", 201));
}

#[tokio::test]
async fn one_attempt_can_be_overridden() {
    let server = Server::configured(ClientOptions {
        token: None,
        retry: Some(Retry {
            max_attempts: 1,
            base_delay: Duration::ZERO,
            ..Default::default()
        }),
        ..Default::default()
    })
    .await;
    let (result, _) = tokio::join!(
        server.client.health(CallOptions {
            retry: Some(RetryOptions {
                max_attempts: Some(3),
                ..Default::default()
            }),
            ..Default::default()
        }),
        async {
            server.reply(503, json!({})).await;
            server.reply(503, json!({})).await;
            server.reply(200, json!(Health::default())).await;
        }
    );
    result.unwrap();
}

#[tokio::test]
async fn encoded_token_echoes_stay_out_of_errors() {
    let server = Server::configured(ClientOptions {
        token: Some("ab?cde".into()),
        ..Default::default()
    })
    .await;
    for echo in [
        "ab%3Fcde",
        "ab%253fcde",
        r"ab\u003fcde",
        r"ab\x3fcde",
        "YWI/Y2Rl",
        "YWI_Y2Rl",
        "61623f636465",
    ] {
        let (result, _) = tokio::join!(
            server.client.me(Default::default()),
            server.reply(
                400,
                json!({"error":echo, "message": format!("invalid {echo}")})
            )
        );
        let err = result.unwrap_err();
        assert!(!format!("{err:?}").contains(echo));
        assert!(!serde_json::to_string(&err).unwrap().contains(echo));
        assert!(err.message.contains("[redacted]"));
        assert_eq!(err.code, "[redacted]");
    }
}

#[tokio::test]
async fn non_json_redaction_precedes_truncation() {
    let token = "test-credential-too-long";
    let server = Server::configured(ClientOptions {
        token: Some(token.into()),
        ..Default::default()
    })
    .await;
    let body = format!("{}{token}{}", "a".repeat(185), "z".repeat(100));
    let (result, _) = tokio::join!(server.client.me(Default::default()), async {
        server.request().await.send(400, &body, body.len()).await;
    });
    let err = result.unwrap_err();
    assert_eq!(
        err.message,
        format!("getMe: {}[redacted]zzzzz", "a".repeat(185))
    );
}

#[tokio::test]
async fn server_codes_follow_http_status_even_for_sdk_names() {
    let server = Server::new().await;
    for code in [
        "timeout",
        "network_error",
        "stream_lost",
        "bad_response",
        "exec_error",
        "caller_error",
    ] {
        let (result, _) = tokio::join!(
            server.client.me(Default::default()),
            server.reply(401, json!({"error":code}))
        );
        let err = result.unwrap_err();
        assert_eq!(err.code, code);
        assert_eq!(
            (err.class, err.status, err.retryable),
            (Class::Auth, 401, false)
        );
    }
    let (result, _) = tokio::join!(server.client.health(Default::default()), async {
        server
            .reply(503, json!({"error":"timeout","retryAfterMs":0}))
            .await;
        server.reply(200, json!(Health::default())).await;
    });
    result.unwrap();
}

#[tokio::test]
async fn invalid_exec_cancellation_rejects_null_running() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let (result, _) = tokio::join!(
        exec.cancel("s", "e", Default::default()),
        server.reply(200, json!({"cancelled":true, "running":null}))
    );
    let err = result.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("bad_response", 200));
}

async fn expect_closed(socket: &mut TcpStream) {
    let mut buf = [0];
    let read = timeout(Duration::from_secs(2), socket.read(&mut buf))
        .await
        .expect("client kept the response open");
    assert!(matches!(read, Ok(0) | Err(_)));
}

#[tokio::test]
async fn a_compressed_object_keeps_its_size_and_its_bytes() {
    let server = Server::new().await;
    let objects = server.client.storage().objects();
    let answers = async {
        for body in ["", "bytes"] {
            let mut socket = server.request().await.stream;
            let head = "HTTP/1.1 200 Test\r\ncontent-encoding: gzip\r\ncontent-length: 5\r\n";
            let answer = format!("{head}connection: close\r\n\r\n{body}");
            socket.write_all(answer.as_bytes()).await.unwrap();
        }
    };
    let asks = async {
        let info = objects.head("b", "k", Default::default()).await;
        assert_eq!(info.unwrap().size, 5);
        let read = objects.get("b", "k", Default::default()).await;
        assert_eq!(read.unwrap(), "bytes");
    };
    tokio::join!(answers, asks);
}

#[tokio::test]
async fn redirect_discards_open_body_and_location() {
    let server = Server::new().await;
    let (result, mut socket) = tokio::join!(
        timeout(Duration::from_secs(2), server.client.me(Default::default())),
        async {
            let mut socket = server.request().await.stream;
            socket.write_all(b"HTTP/1.1 307 Test\r\nLocation: /private-target\r\nContent-Length: 100\r\n\r\nx").await.unwrap();
            socket
        }
    );
    let err = result.unwrap().unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("bad_response", 307));
    assert!(!format!("{err:?}").contains("private-target"));
    expect_closed(&mut socket).await;
}

#[tokio::test]
async fn paused_download_keeps_first_failure() {
    for files in [true, false] {
        for expected in ["network_error", "cancelled", "timeout"] {
            let server = Server::new().await;
            let cancel = CancellationToken::new();
            let call = CallOptions {
                cancel: cancel.clone(),
                deadline: Some(Instant::now() + Duration::from_secs(30)),
                ..Default::default()
            };
            let (mut stream, mut socket) = tokio::join!(
                async {
                    if files {
                        server.client.files().download_tar("s", &[], call).await
                    } else {
                        server
                            .client
                            .storage()
                            .objects()
                            .get_stream("b", "k", call)
                            .await
                    }
                    .unwrap()
                },
                async { server.request().await.send(200, "x", 100).await }
            );
            assert_eq!(stream.try_next().await.unwrap().unwrap(), "x");
            match expected {
                "network_error" => socket.shutdown().await.unwrap(),
                "cancelled" => cancel.cancel(),
                _ => {
                    time::pause();
                    time::advance(Duration::from_secs(31)).await;
                    time::resume();
                }
            }
            expect_closed(&mut socket).await;
            time::pause();
            time::advance(Duration::from_secs(31)).await;
            cancel.cancel();
            let err = stream.try_next().await.unwrap_err();
            assert_eq!(err.code, expected);
            assert_eq!(err.status, 0);
            assert!(stream.next().await.is_none());
            time::resume();
        }
    }
}

#[tokio::test]
async fn cancelled_or_expired_download_drops_buffered_bytes() {
    for expected in ["cancelled", "timeout"] {
        let server = Server::new().await;
        let cancel = CancellationToken::new();
        let call = CallOptions {
            cancel: cancel.clone(),
            deadline: Some(Instant::now() + Duration::from_secs(30)),
            ..Default::default()
        };
        let (stream, _socket) = tokio::join!(
            async { server.client.files().download_tar("s", &[], call).await },
            async { server.request().await.send(200, "x", 1).await }
        );
        let mut stream = stream.unwrap();
        time::sleep(Duration::from_millis(100)).await;
        if expected == "cancelled" {
            cancel.cancel();
        } else {
            time::pause();
            time::advance(Duration::from_secs(31)).await;
        }
        assert_eq!(stream.try_next().await.unwrap_err().code, expected);
        assert!(stream.next().await.is_none());
    }
}

#[tokio::test]
async fn broken_error_keeps_status_and_broken_download_fails() {
    let server = Server::new().await;
    let (result, _) = tokio::join!(server.client.me(Default::default()), async {
        server.request().await.send(404, "{", 100).await;
    });
    let err = result.unwrap_err();
    assert_eq!(
        (err.code.as_str(), err.class, err.status, err.retryable),
        ("http_404", Class::NotFound, 404, false)
    );
    for files in [true, false] {
        let (result, _) = tokio::join!(
            async {
                let stream = if files {
                    server
                        .client
                        .files()
                        .download_tar("s", &[], Default::default())
                        .await
                } else {
                    server
                        .client
                        .storage()
                        .objects()
                        .get_stream("b", "k", Default::default())
                        .await
                };
                stream.unwrap().try_collect::<Vec<_>>().await
            },
            async {
                server.request().await.send(200, "abc", 100).await;
            }
        );
        assert_eq!(result.unwrap_err().code, "network_error");
    }
}

async fn expires<T: std::fmt::Debug>(seconds: u64, call: impl Future<Output = Result<T>>) {
    let start = Instant::now();
    let expected = Duration::from_secs(seconds);
    let error = timeout(expected + Duration::from_secs(1), call)
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code, "timeout");
    let elapsed = start.elapsed();
    assert!(
        elapsed.abs_diff(expected) < Duration::from_secs(1),
        "{elapsed:?} vs {expected:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn default_request_timers_are_applied() {
    let server = Server::new().await;
    let c = &server.client;
    expires(30, c.health(Default::default())).await;
    expires(
        120,
        c.sandboxes().create(Default::default(), Default::default()),
    )
    .await;
    let spec = CreateSandboxRequest {
        wait: Some(12),
        ..Default::default()
    };
    expires(72, c.sandboxes().create(spec, Default::default())).await;
    expires(
        120,
        c.snapshots()
            .create("s", Default::default(), Default::default()),
    )
    .await;
    expires(600, c.files().upload_tar("s", "data", Default::default())).await;
    expires(
        600,
        c.storage()
            .objects()
            .put("b", "o", "data", Default::default()),
    )
    .await;
    expires(30, c.exec().attach("s", "id", Default::default())).await;
    let slow = Server::configured(ClientOptions {
        timeout: Duration::from_secs(7200),
        token: None,
        ..Default::default()
    })
    .await;
    expires(
        3600,
        slow.client
            .sandboxes()
            .wait_until_running("s", Default::default()),
    )
    .await;
}

async fn poll_response<T: std::fmt::Debug>(call: &mut (impl Future<Output = T> + Unpin)) {
    time::pause();
    tokio::select! {
        result = call => panic!("unexpected early result {result:?}"),
        _ = async {
            for _ in 0..32 {
                tokio::task::yield_now().await;
            }
        } => {}
    }
}

#[tokio::test]
async fn stalled_error_bodies_respect_call_and_header_limits() {
    for method in ["files", "objects", "exec", "get", "download", "long_exec"] {
        let server = Server::new().await;
        let c = &server.client;
        let mut call = std::pin::pin!(async {
            match method {
                "files" => c
                    .files()
                    .download_tar("s", &[], Default::default())
                    .await
                    .map(drop),
                "objects" => c
                    .storage()
                    .objects()
                    .get_stream("b", "k", Default::default())
                    .await
                    .map(drop),
                "long_exec" => c
                    .exec()
                    .run(
                        "s",
                        Default::default(),
                        ExecOptions {
                            call: CallOptions {
                                timeout: Some(Duration::from_secs(300)),
                                ..Default::default()
                            },
                            ..Default::default()
                        },
                    )
                    .await
                    .map(drop),
                "exec" => c
                    .exec()
                    .run("s", Default::default(), Default::default())
                    .await
                    .map(drop),
                "get" => c
                    .storage()
                    .objects()
                    .get("b", "k", Default::default())
                    .await
                    .map(drop),
                _ => c
                    .files()
                    .download("s", &[], Default::default())
                    .await
                    .map(drop),
            }
        });
        let _socket = tokio::select! {
            result = &mut call => panic!("unexpected early result {result:?}"),
            request = server.request() => request.send(500,"{",100).await,
        };
        poll_response(&mut call).await;
        expires(if method == "long_exec" { 120 } else { 30 }, &mut call).await;
        time::resume();
    }
}

#[tokio::test]
async fn a_download_that_breaks_hands_out_what_came_before() {
    for late in [false, true] {
        let server = Server::new().await;
        let options = CallOptions {
            deadline: Some(Instant::now() + Duration::from_secs(60)),
            ..Default::default()
        };
        let objects = server.client.storage().objects();
        let (stream, _) = tokio::join!(objects.get_stream("b", "k", options), async {
            let mut socket = server.request().await.send(200, "a", 2).await;
            socket.shutdown().await.unwrap();
            // the client closes its side once it has seen the break
            expect_closed(&mut socket).await;
        });
        let mut stream = stream.unwrap();
        if late {
            time::pause();
            time::advance(Duration::from_secs(61)).await;
            time::resume();
        }
        assert_eq!(stream.next().await.unwrap().unwrap(), "a");
        let error = stream.next().await.unwrap().unwrap_err();
        assert_eq!(error.code, "network_error");
        assert!(stream.next().await.is_none());
    }
}

#[tokio::test]
async fn silent_start_recovers_by_key_and_attach_collects_output() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let request = ExecRequest {
        stdin: Some("x".repeat(17)),
        ..Default::default()
    };
    let mut run = std::pin::pin!(exec.run("s", request, Default::default()));
    let first = tokio::select! {
        result = &mut run => panic!("unexpected early result {result:?}"),
        request = server.request() => request,
    };
    time::pause();
    time::advance(Duration::from_secs(119)).await;
    assert!(futures::poll!(&mut run).is_pending());
    time::advance(Duration::from_secs(2)).await;
    assert!(futures::poll!(&mut run).is_pending());
    time::resume();
    let exit =
        "{\"type\":\"stdout\",\"data\":\"ok\"}\n{\"type\":\"exit\",\"code\":0,\"durationMs\":1}\n";
    let (result, _) = tokio::join!(&mut run, async {
        let second = server.request().await;
        assert_eq!(first.target, second.target);
        assert_eq!(first.body, second.body);
        second.send(200, exit, exit.len()).await;
    });
    let result = result.unwrap();
    assert!(result.key.unwrap().starts_with("sdk-"));
    assert_eq!(result.stdout, b"ok");
    let (attached, _) = tokio::join!(exec.attach("s", "id", Default::default()), async {
        server.request().await.send(200, exit, exit.len()).await;
    });
    assert_eq!(attached.unwrap().stdout, b"ok");
}

#[tokio::test]
async fn iteration_restarts_page_timeout_but_keeps_deadline() {
    let server = Server::new().await;
    let c = &server.client;
    let options = ListOptions {
        call: CallOptions {
            timeout: Some(Duration::from_secs(1)),
            ..Default::default()
        },
        ..Default::default()
    };
    let mut sandboxes = c.sandboxes().iterate(options.clone());
    let mut snapshots = c.snapshots().iterate(options);
    let mut objects = c.storage().objects().iterate("b", Default::default());
    for cursor in [Some("next"), None] {
        let (sb, _) = tokio::join!(
            sandboxes.try_next(),
            server.reply(
                200,
                json!({"sandboxes":[sandbox("running")],"next_cursor":cursor})
            )
        );
        assert!(sb.unwrap().is_some());
        let (snap, _) = tokio::join!(
            snapshots.try_next(),
            server.reply(
                200,
                json!({"snapshots":[Snapshot::default()],"next_cursor":cursor})
            )
        );
        assert!(snap.unwrap().is_some());
        let (obj, _) = tokio::join!(
            objects.try_next(),
            server.reply(
                200,
                json!({"objects":[ObjectListObjectsItem::default()],"prefixes":[],"cursor":cursor})
            )
        );
        assert!(obj.unwrap().is_some());
        time::pause();
        time::advance(Duration::from_secs(31)).await;
        time::resume();
    }
    let mut stream = c.sandboxes().iterate(ListOptions {
        call: CallOptions {
            deadline: Some(Instant::now() + Duration::from_secs(2)),
            ..Default::default()
        },
        ..Default::default()
    });
    let (first, _) = tokio::join!(
        stream.try_next(),
        server.reply(
            200,
            json!({"sandboxes":[sandbox("running")],"next_cursor":"next"})
        )
    );
    assert!(first.unwrap().is_some());
    time::pause();
    time::advance(Duration::from_secs(3)).await;
    assert_eq!(stream.next().await.unwrap().unwrap_err().code, "timeout");
}

#[tokio::test(start_paused = true)]
async fn default_recovery_window_and_stdin_allowance() {
    let server = Server::new().await;
    let start = Instant::now();
    let command = ExecRequest {
        stdin: Some("a".repeat(16000)),
        ..Default::default()
    };
    let result = timeout(
        Duration::from_secs(245),
        server.client.exec().run("s", command, Default::default()),
    )
    .await
    .unwrap();
    assert_eq!(result.unwrap_err().code, "stream_lost");
    assert!(start.elapsed().abs_diff(Duration::from_secs(241)) < Duration::from_millis(10));
}

#[tokio::test]
async fn default_idle_breaks_an_attached_stream() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let mut call = std::pin::pin!(exec.attach(
        "s",
        "id",
        ExecOptions {
            reattach_window: Some(Duration::ZERO),
            ..Default::default()
        }
    ));
    let _socket = tokio::select! {
        result = &mut call => panic!("unexpected early result {result:?}"),
        request = server.request() => request.send(200,"{\"type\":\"attached\"}\n",100).await,
    };
    poll_response(&mut call).await;
    let start = Instant::now();
    let result = timeout(Duration::from_secs(61), call).await.unwrap();
    assert_eq!(result.unwrap_err().code, "stream_lost");
    assert!(start.elapsed().abs_diff(Duration::from_secs(60)) < Duration::from_millis(10));
}

const CLOUD_PING: &str = "{\"type\":\"ping\",\"from\":\"cloud\"}\n";

/// a command's events after its first output, which came with a keepalive of kyora cloud
async fn after_output(server: &Server, started: &str) -> (ExecStream, TcpStream) {
    let options = ExecOptions {
        reattach_window: Some(Duration::ZERO),
        ..Default::default()
    };
    let exec = server.client.exec();
    let mut events = exec.run_stream("s", ExecRequest::default(), options);
    let output = format!("{started}{CLOUD_PING}{{\"type\":\"stdout\",\"data\":\"hi\"}}\n");
    let (first, socket) = tokio::join!(events.next(), async {
        server.request().await.send(200, &output, 1000).await
    });
    assert!(matches!(first, Some(Ok(ExecEvent::Stdout(_)))));
    (events, socket)
}

/// far longer than an exec may be silent; the clock stands still after it
async fn three_minutes() {
    time::pause();
    time::advance(Duration::from_secs(180)).await;
}

const UNNAMED: &str = "{\"type\":\"started\"}\n";
const EXIT: &str = "{\"type\":\"exit\",\"code\":0,\"durationMs\":1}\n";

fn assert_finished(last: Option<Result<ExecEvent>>) {
    assert!(
        matches!(last, Some(Ok(ExecEvent::Finished(_)))),
        "unexpected {last:?}"
    );
}

#[tokio::test]
async fn the_time_a_caller_holds_output_is_not_silence() {
    let named = "{\"type\":\"started\",\"resumable\":true,\"id\":\"e\"}\n";
    for started in [UNNAMED, named] {
        let server = Server::new().await;
        let (mut events, mut socket) = after_output(&server, started).await;
        three_minutes().await;
        time::resume();
        let (last, sent) = tokio::join!(events.next(), socket.write_all(EXIT.as_bytes()));
        sent.unwrap();
        assert_finished(last);
    }
}

#[tokio::test]
async fn silence_after_held_output_still_ends_the_stream() {
    let server = Server::new().await;
    let (mut events, mut socket) = after_output(&server, UNNAMED).await;
    three_minutes().await;
    let back = Instant::now();
    socket.write_all(CLOUD_PING.as_bytes()).await.unwrap();
    let last = timeout(Duration::from_secs(61), events.next())
        .await
        .unwrap();
    assert_eq!(last.unwrap().unwrap_err().code, "stream_lost");
    assert!(back.elapsed().abs_diff(Duration::from_secs(60)) < Duration::from_secs(1));
}

#[tokio::test]
async fn raw_call_preserves_input_stream_errors() {
    let server = Server::new().await;
    let source = futures::stream::iter([
        Ok(bytes::Bytes::from_static(b"prefix")),
        Err(std::io::Error::other("private data")),
    ]);
    let input = Input {
        body: Some(Body::stream(source)),
        ..Default::default()
    }
    .path("id", "s");
    let err = timeout(
        Duration::from_secs(5),
        server.client.call("pushFiles", input, Default::default()),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err.code, "caller_error");
    assert_eq!(err.class, Class::Invalid);
    assert!(!err.retryable);
    assert_eq!(err.operation, None);
    assert!(!format!("{err:?}").contains("private data"));
}

#[tokio::test]
async fn exec_recovery_honors_call_retry_after_cap() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let options = ExecOptions {
        call: CallOptions {
            retry: Some(RetryOptions {
                max_retry_after: Some(Duration::from_millis(100)),
                ..Default::default()
            }),
            timeout: Some(Duration::from_secs(2)),
            ..Default::default()
        },
        ..Default::default()
    };
    let (result, _) = tokio::join!(
        exec.run("s", Default::default(), options),
        server.reply(503, json!({"error":"do_reset","retryAfterMs":500}))
    );
    let err = result.unwrap_err();
    assert_eq!(err.code, "do_reset");
    assert_eq!(err.retry_after_ms, Some(500));
    assert!(err.detached.unwrap().key.is_some());
}

#[tokio::test]
async fn queue_honors_call_retry_after_cap() {
    let server = Server::new().await;
    let options = WaitOptions {
        call: CallOptions {
            retry: Some(RetryOptions {
                max_retry_after: Some(Duration::from_millis(10)),
                ..Default::default()
            }),
            ..Default::default()
        },
        ..Default::default()
    };
    let sandboxes = server.client.sandboxes();
    let (result, _) = tokio::join!(sandboxes.create(Default::default(), options), async {
        server.reply(202, queued()).await;
        server
            .reply(503, json!({"error":"do_reset","retryAfterMs":500}))
            .await;
        assert_eq!(server.reply(200, json!({})).await, "DELETE /v1/queue/t");
    });
    let err = result.unwrap_err();
    assert_eq!(err.retry_after_ms, Some(500));
}

const STARTED: &str = concat!(
    "{\"type\":\"started\",\"resumable\":true,\"id\":\"e\",\"key\":\"k\"}\n",
    "{\"type\":\"stdout\",\"data\":\"ab\"}\n",
    "{\"type\":\"stderr\",\"data\":\"c\"}\n",
);

async fn first_reattach(server: &Server) -> Request {
    server
        .request()
        .await
        .send(200, STARTED, STARTED.len())
        .await;
    let request = server.request().await;
    assert_eq!(
        request.target,
        "GET /v1/sandboxes/s/execs/e/stream?from=2%2C1"
    );
    request
}

async fn recover_damaged_reattach(status: u16) {
    let server = Server::new().await;
    let exec = server.client.exec();
    let mut run = std::pin::pin!(exec.run("s", Default::default(), Default::default()));
    let first = tokio::select! {
        result = &mut run => panic!("unexpected early result {result:?}"),
        request = first_reattach(&server) => request,
    };
    let target = first.target.clone();
    let socket = first.send(status, "{", 100).await;
    if status == 503 {
        poll_response(&mut run).await;
        time::advance(Duration::from_secs(31)).await;
        time::resume();
    } else {
        drop(socket);
    }
    tokio::select! {
        result = &mut run => panic!("reattach ended the call {result:?}"),
        next = server.request() => {
            assert_eq!(next.target,target);
            let exit = "{\"type\":\"stdout\",\"data\":\"d\"}\n{\"type\":\"exit\",\"durationMs\":1,\"code\":0}\n";
            next.send(200,exit,exit.len()).await;
        }
    }
    let result = run.await.unwrap();
    assert_eq!(result.stdout, b"abd");
    assert_eq!(result.stderr, b"c");
    assert_eq!(result.exec_id.as_deref(), Some("e"));
    assert_eq!(result.key.as_deref(), Some("k"));
}

#[tokio::test]
async fn rejoin_by_key_recovers_stalled_error() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let mut run = std::pin::pin!(exec.run("s", Default::default(), Default::default()));
    let (body, _socket) = tokio::select! {
        result = &mut run => panic!("unexpected early result {result:?}"),
        pair = async {
            let first = server.request().await;
            let body = first.body.clone();
            first.send(200, "", 0).await;
            let second = server.request().await;
            assert_eq!(second.body, body);
            (body, second.send(401, "{", 100).await)
        } => pair,
    };
    poll_response(&mut run).await;
    time::advance(Duration::from_secs(31)).await;
    time::resume();
    let (result, _) = tokio::join!(run, async {
        let third = server.request().await;
        assert_eq!(third.body, body);
        let exit = "{\"type\":\"exit\",\"code\":0,\"durationMs\":1}\n";
        third.send(200, exit, exit.len()).await;
    });
    let result = result.unwrap();
    assert_eq!(result.exit_code, Some(0));
    assert_eq!(
        json!(result.key),
        serde_json::from_slice::<Value>(&body).unwrap()["key"]
    );
}

#[tokio::test]
async fn reattach_recovers_cut_500() {
    recover_damaged_reattach(500).await;
}

#[tokio::test]
async fn reattach_recovers_stalled_503() {
    recover_damaged_reattach(503).await;
}

fn assert_resume_info(err: Error, code: &str) {
    assert_eq!(err.code, code);
    let detached = err.detached.unwrap();
    assert_eq!(detached.exec_id.as_deref(), Some("e"));
    assert_eq!(detached.key.as_deref(), Some("k"));
    assert_eq!((detached.offsets.stdout, detached.offsets.stderr), (2, 1));
}

#[tokio::test]
async fn invalid_exec_paths_keep_resume_info_only_after_start() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let options = ExecOptions {
        from: Some(Offsets {
            stdout: 1,
            stderr: 0,
        }),
        ..Default::default()
    };
    let err = exec.attach("..", "e", options).await.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("invalid_request", 0));
    assert!(err.detached.is_none());

    let body = STARTED.replace(r#""e""#, r#""..""#);
    let (result, _) = tokio::join!(
        exec.run("s", Default::default(), Default::default()),
        async { server.request().await.send(200, &body, body.len()).await }
    );
    let err = result.unwrap_err();
    assert_eq!((err.code.as_str(), err.status), ("invalid_request", 0));
    let detached = err.detached.unwrap();
    assert_eq!(detached.exec_id.as_deref(), Some(".."));
    assert_eq!(detached.key.as_deref(), Some("k"));
    assert_eq!((detached.offsets.stdout, detached.offsets.stderr), (2, 1));
}

#[tokio::test]
async fn exec_not_found_keeps_class_and_resume_info() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let (result, _) = tokio::join!(
        exec.run("s", Default::default(), Default::default()),
        async {
            let body = r#"{"error":"exec_not_found"}"#;
            first_reattach(&server)
                .await
                .send(404, body, body.len())
                .await;
        }
    );
    let err = result.unwrap_err();
    assert_eq!((err.class, err.status), (Class::NotFound, 404));
    assert_resume_info(err, "exec_not_found");

    let options = ExecOptions {
        from: Some(Offsets {
            stdout: 2,
            stderr: 1,
        }),
        ..Default::default()
    };
    let (result, _) = tokio::join!(
        exec.attach("s", "e", options),
        server.reply(404, json!({"error":"exec_not_found"}))
    );
    let err = result.unwrap_err();
    assert_eq!((err.class, err.status), (Class::NotFound, 404));
    let detached = err.detached.unwrap();
    assert_eq!(detached.exec_id.as_deref(), Some("e"));
    assert!(detached.key.is_none());
    assert_eq!((detached.offsets.stdout, detached.offsets.stderr), (2, 1));
}

#[tokio::test]
async fn reattach_preserves_final_refusal_and_offsets() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let (result, _) = tokio::join!(
        exec.run("s", Default::default(), Default::default()),
        async {
            let body = r#"{"error":"internal","retryable":false}"#;
            first_reattach(&server)
                .await
                .send(500, body, body.len())
                .await;
        }
    );
    let err = result.unwrap_err();
    assert_eq!(err.status, 500);
    assert!(!err.retryable);
    assert_resume_info(err, "internal");
}

#[tokio::test]
async fn reattach_stops_at_window_deadline_or_cancellation() {
    for expected in ["stream_lost", "timeout", "cancelled"] {
        let server = Server::new().await;
        let cancel = CancellationToken::new();
        let options = ExecOptions {
            call: CallOptions {
                cancel: cancel.clone(),
                deadline: (expected == "timeout").then(|| Instant::now() + Duration::from_secs(5)),
                ..Default::default()
            },
            cancel_on_abort: Some(false),
            reattach_window: Some(Duration::from_secs(10)),
            ..Default::default()
        };
        let exec = server.client.exec();
        let mut run = std::pin::pin!(exec.run("s", Default::default(), options));
        let _socket = tokio::select! {
            result = &mut run => panic!("unexpected early result {result:?}"),
            request = first_reattach(&server) => request.send(503,"{",100).await,
        };
        poll_response(&mut run).await;
        if expected == "cancelled" {
            cancel.cancel();
        }
        let limit = match expected {
            "cancelled" => 1,
            "timeout" => 6,
            _ => 11,
        };
        let result = timeout(Duration::from_secs(limit), run).await.unwrap();
        time::resume();
        assert_resume_info(result.unwrap_err(), expected);
    }
}

#[tokio::test]
async fn terminal_exec_frame_preserves_offsets() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let (result, _) = tokio::join!(
        exec.run("s", Default::default(), Default::default()),
        async {
            let body = format!("{STARTED}{{\"type\":\"error\",\"message\":\"failed\"}}\n");
            server.request().await.send(200, &body, body.len()).await;
        }
    );
    assert_resume_info(result.unwrap_err(), "exec_error");
}

#[tokio::test]
async fn reattach_preserves_retry_after_on_cut_body() {
    let server = Server::new().await;
    let exec = server.client.exec();
    let (result, _) = tokio::join!(
        exec.run("s", Default::default(), Default::default()),
        async {
            let mut request = first_reattach(&server).await;
            request.stream.write_all(b"HTTP/1.1 500 Test\r\nRetry-After: 150\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{").await.unwrap();
        }
    );
    let err = result.unwrap_err();
    assert_eq!(err.retry_after_ms, Some(150_000));
    assert_resume_info(err, "http_500");
}
