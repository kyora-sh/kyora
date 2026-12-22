#![cfg(feature = "transfer")]

mod support;

use futures::{TryStreamExt, future::BoxFuture};
use kyora::{transfers::*, *};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};
use support::{Fake, Reply, Request};
use tokio::time::timeout;

const MIB: usize = 1024 * 1024;

fn data(len: usize, seed: usize) -> Vec<u8> {
    (0..len).map(|i| ((i + seed) * 31 % 251) as u8).collect()
}

#[derive(Default)]
struct Upload {
    parts: BTreeMap<usize, Vec<u8>>,
    content_type: String,
    status: &'static str,
    object: Vec<u8>,
}

type Fault = Box<dyn Fn(&str, usize) -> Option<Reply> + Send + Sync>;

/// the upload side of kyora cloud, with its answers replaceable by request and try
struct Cloud {
    part_size: usize,
    uploads: Mutex<Vec<Upload>>,
    requests: Mutex<Vec<String>>,
    directs: Mutex<Vec<(Vec<u8>, bool)>>,
    in_flight: AtomicUsize,
    most_in_flight: AtomicUsize,
    /// parts are answered once this many were here at the same time
    together: AtomicUsize,
    /// the upload whose start is answered late
    slow_start: AtomicUsize,
    /// the upload whose start is never answered
    stuck_start: AtomicUsize,
    /// the upload whose abort is never answered
    stuck_abort: AtomicUsize,
    fault: Fault,
}

impl Cloud {
    async fn start(part_size: usize, fault: Fault) -> (Arc<Self>, Fake) {
        let cloud = Arc::new(Self {
            part_size,
            uploads: Mutex::default(),
            requests: Mutex::default(),
            directs: Mutex::default(),
            in_flight: AtomicUsize::new(0),
            most_in_flight: AtomicUsize::new(0),
            together: AtomicUsize::new(0),
            slow_start: AtomicUsize::new(usize::MAX),
            stuck_start: AtomicUsize::new(usize::MAX),
            stuck_abort: AtomicUsize::new(usize::MAX),
            fault,
        });
        let answer = cloud.clone();
        let fake = Fake::start(Arc::new(move |request| {
            let cloud = answer.clone();
            Box::pin(async move { cloud.answer(request).await })
        }))
        .await;
        (cloud, fake)
    }

    async fn plain(part_size: usize) -> (Arc<Self>, Fake) {
        Self::start(part_size, Box::new(|_, _| None)).await
    }

    async fn answer(&self, request: Request) -> Reply {
        assert_eq!(request.headers["authorization"], "Bearer test-credential");
        let path = request.path.strip_prefix("/v1/sandboxes/sb/").unwrap();
        let line = format!("{} {path}", request.method);
        let tries = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(line.clone());
            requests.iter().filter(|r| **r == line).count()
        };
        if path == "files" {
            assert_eq!(request.query, "dest=%2Fwork");
            let mut directs = self.directs.lock().unwrap();
            directs.push((request.body.clone(), request.cut));
        }
        if let Some(reply) = (self.fault)(&line, tries) {
            return reply;
        }
        let done = |bytes: usize| json!({"bytes": bytes, "entries": 1, "durationMs": bytes});
        let segments: Vec<&str> = path.split('/').collect();
        match (request.method.as_str(), segments.as_slice()) {
            ("PUT", ["files"]) => Reply::json(200, done(request.body.len())),
            ("POST", ["uploads"]) => {
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["dest"], "/work");
                let id = {
                    let mut uploads = self.uploads.lock().unwrap();
                    uploads.push(Upload {
                        content_type: body["contentType"].as_str().unwrap().into(),
                        status: "open",
                        ..Default::default()
                    });
                    uploads.len() - 1
                };
                if id == self.slow_start.load(SeqCst) {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                if id == self.stuck_start.load(SeqCst) {
                    std::future::pending::<()>().await;
                }
                Reply::json(
                    201,
                    json!({"uploadId": id.to_string(), "partSize": self.part_size}),
                )
            }
            ("PUT", ["uploads", id, "parts", n]) => {
                let now = self.in_flight.fetch_add(1, SeqCst) + 1;
                self.most_in_flight.fetch_max(now, SeqCst);
                let _ = timeout(Duration::from_secs(5), async {
                    while self.most_in_flight.load(SeqCst) < self.together.load(SeqCst) {
                        tokio::time::sleep(Duration::from_millis(1)).await;
                    }
                })
                .await;
                tokio::time::sleep(Duration::from_millis(20)).await;
                self.in_flight.fetch_sub(1, SeqCst);
                let length = request.headers["content-length"].parse::<usize>().unwrap();
                assert_eq!(length, request.body.len());
                let mut uploads = self.uploads.lock().unwrap();
                let upload = &mut uploads[id.parse::<usize>().unwrap()];
                upload.parts.insert(n.parse().unwrap(), request.body);
                Reply::json(
                    200,
                    json!({"n": n.parse::<usize>().unwrap(), "etag": format!("e{n}")}),
                )
            }
            ("POST", ["uploads", id, "complete"]) => {
                let mut uploads = self.uploads.lock().unwrap();
                let upload = &mut uploads[id.parse::<usize>().unwrap()];
                let parts: Vec<Value> = (upload.parts.keys())
                    .map(|n| json!({"n": n, "etag": format!("e{n}")}))
                    .collect();
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body, json!({ "parts": parts }));
                let last = upload.parts.len();
                assert!(
                    upload
                        .parts
                        .iter()
                        .all(|(n, part)| *n == last || part.len() == self.part_size)
                );
                upload.status = "complete";
                upload.object = upload.parts.values().flatten().copied().collect();
                Reply::json(200, done(upload.object.len()))
            }
            ("DELETE", ["uploads", id]) => {
                let id = id.parse::<usize>().unwrap();
                if id == self.stuck_abort.load(SeqCst) {
                    std::future::pending::<()>().await;
                }
                self.uploads.lock().unwrap()[id].status = "aborted";
                Reply {
                    status: 204,
                    ..Default::default()
                }
            }
            _ => panic!("unexpected {line}"),
        }
    }

    fn statuses(&self) -> Vec<&'static str> {
        self.uploads
            .lock()
            .unwrap()
            .iter()
            .map(|u| u.status)
            .collect()
    }

    async fn all_aborted(&self, count: usize) {
        timeout(Duration::from_secs(5), async {
            while self.statuses() != vec!["aborted"; count] {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{:?}", self.statuses()));
    }
}

async fn push(client: &Client, archives: &[Archive], options: PushOptions<'_>) -> Result<Pushed> {
    let transfers = client.transfers();
    transfers.push("sb", "/work", archives, options).await
}
async fn pull(client: &Client, paths: &[String], options: DownloadOptions<'_>) -> Result<Download> {
    client.transfers().download("sb", paths, options).await
}

/// written in odd pieces, so parts are cut inside them
fn archive(data: Vec<u8>) -> Archive {
    Archive::new("application/zstd", move |feed| {
        data.chunks(100_003)
            .try_for_each(|chunk| feed.write_all(chunk))
    })
}

fn endless() -> Archive {
    Archive::new("application/zstd", |feed| {
        let chunk = vec![7; MIB];
        loop {
            feed.write_all(&chunk)?;
        }
    })
}

/// everything a push told its caller
#[derive(Default)]
struct Seen {
    parts: Mutex<Vec<(usize, PartProgress)>>,
    sent: Mutex<Vec<(usize, Sent)>>,
    restarts: Mutex<Vec<(Option<usize>, u16)>>,
    disk: Mutex<Vec<String>>,
    started: AtomicUsize,
}
impl Hooks for Seen {
    fn started(&self, _: &Started) -> Result<()> {
        self.started.fetch_add(1, SeqCst);
        Ok(())
    }
    fn part(&self, shard: usize, progress: PartProgress) {
        self.parts.lock().unwrap().push((shard, progress));
    }
    fn sent(&self, shard: usize, sent: Sent) {
        self.sent.lock().unwrap().push((shard, sent));
    }
    fn restart(&self, shard: Option<usize>, error: &Error) {
        self.restarts.lock().unwrap().push((shard, error.status));
    }
    fn disk_unusable(&self, cause: &io::Error) {
        self.disk.lock().unwrap().push(cause.to_string());
    }
}

fn options<'h>(hooks: Arc<dyn Hooks + 'h>) -> PushOptions<'h> {
    PushOptions {
        hooks,
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn shards_go_up_side_by_side_within_the_shared_part_slots() {
    let (cloud, fake) = Cloud::plain(5 * MIB).await;
    cloud.together.store(2, SeqCst);
    let bodies = [data(12 * MIB + 7, 1), data(5 * MIB, 2), data(3, 3)];
    let seen = Arc::new(Seen::default());
    let archives = bodies.clone().map(archive);
    let options = PushOptions {
        parts_in_flight: Some(2),
        ..options(seen.clone())
    };
    let client = fake.client();
    let pushed = push(&client, &archives, options);
    let pushed = pushed.await.unwrap();

    let total: usize = bodies.iter().map(Vec::len).sum();
    assert_eq!(pushed.reply.bytes, total as i64);
    assert_eq!(pushed.reply.entries, 3);
    assert_eq!(pushed.reply.duration_ms, bodies[0].len() as f64);
    assert_eq!(pushed.sent, total as u64);
    assert_eq!(pushed.parts, Some(5));
    assert_eq!(cloud.most_in_flight.load(SeqCst), 2);
    let uploads = cloud.uploads.lock().unwrap();
    assert_eq!(uploads.len(), 3);
    for body in &bodies {
        assert!(uploads.iter().any(|upload| upload.object == *body));
    }
    assert!(uploads.iter().all(|u| u.content_type == "application/zstd"));
    assert_eq!(seen.started.load(SeqCst), 3);
    assert_eq!(seen.parts.lock().unwrap().len(), 5);
    let mut sent: Vec<_> = (seen.sent.lock().unwrap().iter())
        .map(|(shard, sent)| (*shard, sent.parts, sent.bytes as usize))
        .collect();
    sent.sort_unstable();
    assert_eq!(sent, [(0, 3, 12 * MIB + 7), (1, 1, 5 * MIB), (2, 1, 3)]);
}

#[tokio::test]
async fn an_empty_archive_is_one_empty_part() {
    let (cloud, fake) = Cloud::plain(MIB).await;
    let archives = [archive(Vec::new())];
    let client = fake.client();
    let pushed = push(&client, &archives, Default::default());
    assert_eq!(pushed.await.unwrap().parts, Some(1));
    assert_eq!(cloud.statuses(), ["complete"]);
}

#[tokio::test]
async fn a_failed_part_is_sent_again_from_where_it_was_kept() {
    let fault = |line: &str, tries| match line {
        "PUT uploads/0/parts/1" if tries == 1 => Some(Reply::json(503, json!({}))),
        // no etag anywhere is a failed part too
        "PUT uploads/0/parts/2" if tries == 1 => Some(Reply::json(200, json!({"n": 2}))),
        _ => None,
    };
    let (cloud, fake) = Cloud::start(6 * MIB, Box::new(fault)).await;
    let body = data(13 * MIB, 4);
    let packed = Arc::new(AtomicUsize::new(0));
    let (count, source) = (packed.clone(), body.clone());
    let archives = [Archive::new("application/x-tar", move |feed| {
        count.fetch_add(1, SeqCst);
        feed.write_all(&source)
    })];
    let client = fake.client();
    let pushed = push(&client, &archives, Default::default());
    assert_eq!(pushed.await.unwrap().parts, Some(3));
    assert!(cloud.uploads.lock().unwrap()[0].object == body);
    assert_eq!(packed.load(SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_part_stops_every_shard_and_aborts_its_upload() {
    let asked = AtomicUsize::new(0);
    let fault = move |line: &str, tries| {
        if line == "POST uploads" {
            asked.fetch_max(tries, SeqCst);
        }
        (line.contains("/parts/") && asked.load(SeqCst) == 3)
            .then(|| Reply::json(400, json!({"error": "storage_rejected", "message": "no"})))
    };
    let (cloud, fake) = Cloud::start(MIB, Box::new(fault)).await;
    // this one starts after another was refused
    cloud.slow_start.store(2, SeqCst);
    let archives = [0, 1, 2].map(|seed| archive(data(40 * MIB, seed)));
    let client = fake.client();
    let error = push(&client, &archives, Default::default())
        .await
        .unwrap_err();
    assert_eq!((error.status, error.detail()), (400, "no"));
    assert_eq!(error.message, "uploadPart: no");
    assert_eq!(cloud.statuses(), ["aborted"; 3]);
    let requests = cloud.requests.lock().unwrap();
    assert!(!requests.iter().any(|r| r.ends_with("complete")));
}

#[tokio::test]
async fn a_cut_off_start_or_complete_packs_that_shard_again_as_a_new_upload() {
    let fault = |line: &str, tries| match line {
        "POST uploads" if tries == 1 => Some(Reply::json(502, json!({}))),
        "DELETE uploads/0" if tries == 1 => Some(Reply::json(502, json!({}))),
        "POST uploads/0/complete" => Some(Reply {
            status: 200,
            body: b"{}".into(),
            cut: Some(1),
            ..Default::default()
        }),
        _ => None,
    };
    let (cloud, fake) = Cloud::start(MIB, Box::new(fault)).await;
    let seen = Arc::new(Seen::default());
    let body = data(MIB + 1, 5);
    let archives = [archive(body.clone())];
    let client = fake.client();
    let pushed = push(&client, &archives, options(seen.clone()));
    let pushed = pushed.await.unwrap();
    assert_eq!(pushed.sent, body.len() as u64);
    assert_eq!(cloud.statuses(), ["aborted", "complete"]);
    assert!(cloud.uploads.lock().unwrap()[1].object == body);
    assert_eq!(
        *seen.restarts.lock().unwrap(),
        [(Some(0), 502), (Some(0), 0)]
    );
}

#[tokio::test]
async fn a_refusal_the_server_calls_final_is_not_asked_again() {
    for path in ["POST uploads", "POST uploads/0/complete"] {
        let fault = move |line: &str, _| {
            (line == path).then(|| Reply::json(503, json!({"error": "x", "retryable": false})))
        };
        let (cloud, fake) = Cloud::start(MIB, Box::new(fault)).await;
        let archives = [archive(data(9, 0))];
        let client = fake.client();
        let error = push(&client, &archives, Default::default());
        assert_eq!(error.await.unwrap_err().status, 503);
        let requests = cloud.requests.lock().unwrap();
        assert_eq!(requests.iter().filter(|r| *r == path).count(), 1);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_or_dropping_a_push_aborts_every_upload() {
    for cancel in [true, false] {
        let (cloud, fake) = Cloud::plain(MIB).await;
        let call = CallOptions::default();
        let token = call.cancel.clone();
        let client = fake.client();
        let task = tokio::spawn(async move {
            let archives = [endless(), endless()];
            let options = PushOptions {
                call,
                ..Default::default()
            };
            push(&client, &archives, options).await
        });
        timeout(Duration::from_secs(5), async {
            while cloud
                .uploads
                .lock()
                .unwrap()
                .iter()
                .filter(|u| !u.parts.is_empty())
                .count()
                < 2
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        if cancel {
            token.cancel();
            assert_eq!(task.await.unwrap().unwrap_err().code, "cancelled");
            assert_eq!(cloud.statuses(), ["aborted", "aborted"]);
        } else {
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            cloud.all_aborted(2).await;
        }
    }
}

#[tokio::test]
async fn a_packer_stops_inside_a_part_nobody_wants_any_more() {
    let (_cloud, fake) = Cloud::plain(64 * MIB).await;
    let call = CallOptions::default();
    let token = call.cancel.clone();
    let (stopped, stop) = tokio::sync::oneshot::channel();
    let stopped = Mutex::new(Some(stopped));
    let archives = [Archive::new("application/zstd", move |feed| {
        let end = loop {
            if let Err(error) = feed.write_all(b"slow") {
                break error;
            }
            std::thread::sleep(Duration::from_millis(1));
        };
        let _ = stopped.lock().unwrap().take().unwrap().send(end.kind());
        Err(end)
    })];
    let options = PushOptions {
        call,
        ..Default::default()
    };
    let client = fake.client();
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        token.cancel();
    };
    let (pushed, ()) = tokio::join!(push(&client, &archives, options), cancel);
    assert_eq!(pushed.unwrap_err().code, "cancelled");
    let end = timeout(Duration::from_secs(5), stop).await.unwrap();
    assert_eq!(end.unwrap(), io::ErrorKind::BrokenPipe);
}

#[tokio::test]
async fn an_upload_the_client_cannot_use_is_aborted_before_the_next() {
    let fault = |line: &str, tries| match line {
        "POST uploads" if tries == 1 => {
            let odd = json!({"uploadId": "odd", "partSize": 1});
            Some(Reply::json(201, odd))
        }
        "DELETE uploads/odd" => Some(Reply::json(200, json!({}))),
        _ => None,
    };
    let (cloud, fake) = Cloud::start(MIB, Box::new(fault)).await;
    let client = fake.client();
    let pushed = push(&client, &[archive(data(9, 1))], Default::default()).await;
    assert_eq!(pushed.unwrap().sent, 9);
    let requests = cloud.requests.lock().unwrap();
    let first = ["POST uploads", "DELETE uploads/odd", "POST uploads"];
    assert_eq!(requests[..3], first);
}

#[tokio::test]
async fn a_stored_part_counts_though_its_answer_broke_off() {
    let fault = |line: &str, _| match line {
        "PUT uploads/0/parts/1" => Some(Reply {
            headers: vec![("etag", "e1".into())],
            cut: Some(1),
            ..Reply::json(200, json!({"n": 1}))
        }),
        "POST uploads/0/complete" => {
            let done = json!({"bytes": 9, "entries": 1, "durationMs": 1});
            Some(Reply::json(200, done))
        }
        _ => None,
    };
    let (cloud, fake) = Cloud::start(MIB, Box::new(fault)).await;
    let client = fake.client();
    let pushed = push(&client, &[archive(data(9, 1))], Default::default()).await;
    assert_eq!(pushed.unwrap().parts, Some(1));
    let requests = cloud.requests.lock().unwrap();
    let puts = requests.iter().filter(|r| r.starts_with("PUT")).count();
    assert_eq!(puts, 1);
}

#[tokio::test]
async fn a_packer_that_fails_or_panics_is_the_error() {
    for route in [Route::Parts, Route::Direct] {
        for (text, panics) in [("a.txt changed during upload", false), ("panicked", true)] {
            let (cloud, fake) = Cloud::plain(MIB).await;
            let archives = [Archive::new("application/zstd", move |feed| {
                feed.write_all(&data(2 * MIB, 0))?;
                assert!(!panics, "a test panic");
                Err(io::Error::other(text))
            })];
            let options = PushOptions {
                route,
                ..Default::default()
            };
            let client = fake.client();
            let error = push(&client, &archives, options);
            let error = error.await.unwrap_err();
            assert!(error.message.contains(text), "{error}");
            assert_eq!(error.code, "caller_error");
            match route {
                Route::Parts => assert_eq!(cloud.statuses(), ["aborted"]),
                Route::Direct => {
                    timeout(Duration::from_secs(5), async {
                        while cloud.directs.lock().unwrap().is_empty() {
                            tokio::time::sleep(Duration::from_millis(5)).await;
                        }
                    })
                    .await
                    .unwrap();
                    assert!(cloud.directs.lock().unwrap()[0].1, "the body looked whole");
                }
            }
        }
    }
}

#[tokio::test]
async fn a_direct_push_streams_each_archive_and_packs_them_all_again() {
    let fault = |_: &str, tries| (tries == 1).then(|| Reply::json(503, json!({})));
    let (cloud, fake) = Cloud::start(MIB, Box::new(fault)).await;
    let seen = Arc::new(Seen::default());
    let bodies = [data(3 * MIB + 5, 1), data(10, 2)];
    let archives = bodies.clone().map(archive);
    let options = PushOptions {
        route: Route::Direct,
        ..options(seen.clone())
    };
    let client = fake.client();
    let pushed = push(&client, &archives, options);
    let pushed = pushed.await.unwrap();
    assert_eq!(pushed.parts, None);
    assert_eq!(pushed.sent, 3 * MIB as u64 + 15);
    assert_eq!(pushed.reply.entries, 2);
    assert_eq!(*seen.restarts.lock().unwrap(), [(None, 503)]);
    let directs = cloud.directs.lock().unwrap();
    for body in &bodies {
        assert!(directs.iter().any(|(sent, cut)| sent == body && !cut));
    }
}

/// what the CLI's wait for the network does: it sends again on its own terms
struct Twice(Mutex<Vec<Step>>);
impl Hooks for Twice {
    fn attempt<'a>(&'a self, step: Step, send: Attempt<'a>) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            self.0.lock().unwrap().push(step);
            match send().await {
                Err(error) if error.status == 503 => send().await,
                done => done,
            }
        })
    }
}

#[tokio::test]
async fn hooks_wrap_every_request_and_may_send_it_again() {
    for route in [Route::Parts, Route::Direct] {
        let fault = |_: &str, tries| (tries == 1).then(|| Reply::json(503, json!({})));
        let (_, fake) = Cloud::start(MIB, Box::new(fault)).await;
        let hooks = Arc::new(Twice(Mutex::default()));
        let archives = [archive(data(99, 0))];
        let options = PushOptions {
            route,
            ..options(hooks.clone())
        };
        let client = fake.client();
        let pushed = push(&client, &archives, options);
        assert_eq!(pushed.await.unwrap().sent, 99);
        let steps = hooks.0.lock().unwrap();
        match route {
            Route::Parts => assert_eq!(*steps, [Step::Start, Step::Part(1), Step::Complete]),
            Route::Direct => assert_eq!(*steps, [Step::Direct]),
        }
    }
}

#[tokio::test]
async fn an_abort_that_hangs_holds_up_no_other() {
    let (cloud, fake) = Cloud::plain(MIB).await;
    cloud.stuck_abort.store(0, SeqCst);
    cloud.slow_start.store(1, SeqCst);
    let mut options = PushOptions::default();
    options.call.timeout = Some(Duration::from_millis(300));
    let client = fake.client();
    let pushed = push(&client, &[endless(), endless()], options).await;
    assert_eq!(pushed.unwrap_err().code, "timeout");
    timeout(Duration::from_secs(5), async {
        while cloud.statuses() != ["open", "aborted"] {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{:?}", cloud.statuses()));
}

#[tokio::test]
async fn a_start_that_hangs_holds_up_no_abort() {
    let (cloud, fake) = Cloud::plain(MIB).await;
    cloud.slow_start.store(0, SeqCst);
    cloud.stuck_start.store(1, SeqCst);
    let options = PushOptions::default();
    let token = options.call.cancel.clone();
    let cancel = async {
        while cloud.statuses().len() < 2 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        token.cancel();
    };
    let client = fake.client();
    let archives = [endless(), endless()];
    let (pushed, ()) = tokio::join!(push(&client, &archives, options), cancel);
    assert_eq!(pushed.unwrap_err().code, "cancelled");
    assert_eq!(cloud.statuses(), ["aborted", "open"]);
}

/// gives a start up after a moment and asks again
struct Impatient(AtomicUsize);
impl Hooks for Impatient {
    fn attempt<'a>(&'a self, step: Step, send: Attempt<'a>) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            if step == Step::Start && self.0.fetch_add(1, SeqCst) == 0 {
                let first = timeout(Duration::from_millis(100), send()).await;
                assert!(first.is_err());
            }
            send().await
        })
    }
}

#[tokio::test]
async fn an_upload_that_starts_after_the_caller_gave_up_is_aborted() {
    let (cloud, fake) = Cloud::plain(MIB).await;
    cloud.slow_start.store(0, SeqCst);
    let archives = [archive(data(9, 1))];
    let client = fake.client();
    let hooks = options(Arc::new(Impatient(AtomicUsize::new(0))));
    let pushed = push(&client, &archives, hooks).await;
    assert_eq!(pushed.unwrap().sent, 9);
    assert_eq!(cloud.statuses(), ["aborted", "complete"]);

    // the deadline is over by then, so the abort goes on behind the push
    let (cloud, fake) = Cloud::plain(MIB).await;
    cloud.slow_start.store(0, SeqCst);
    let mut late = PushOptions::default();
    late.call.timeout = Some(Duration::from_millis(200));
    let client = fake.client();
    let error = push(&client, &archives, late).await.unwrap_err();
    assert_eq!(error.code, "timeout");
    cloud.all_aborted(1).await;
}

#[tokio::test]
async fn an_answer_may_leave_out_what_it_counted() {
    for route in [Route::Direct, Route::Parts] {
        for (shards, raw) in [
            (1, json!({"entries": 1, "note": "new"})),
            (2, json!({"bytes": 0, "entries": 2, "durationMs": 0})),
        ] {
            let fault: Fault = Box::new(|line, _| {
                let last = line == "PUT files" || line.ends_with("/complete");
                last.then(|| Reply::json(200, json!({"entries": 1, "note": "new"})))
            });
            let (_cloud, fake) = Cloud::start(MIB, fault).await;
            let archives: Vec<_> = (0..shards).map(|_| archive(data(9, 1))).collect();
            let options = PushOptions {
                route,
                ..Default::default()
            };
            let pushed = push(&fake.client(), &archives, options).await.unwrap();
            assert_eq!(pushed.raw, raw);
            assert_eq!((pushed.reply.entries, pushed.reply.bytes), (shards, 0));
        }
    }
}

/// counts in something of the caller's
struct Borrows<'a>(&'a AtomicUsize);
impl Hooks for Borrows<'_> {
    fn part(&self, _: usize, _: PartProgress) {
        self.0.fetch_add(1, SeqCst);
    }
}

#[tokio::test]
async fn hooks_may_borrow_from_the_caller() {
    let (_cloud, fake) = Cloud::plain(MIB).await;
    let count = AtomicUsize::new(0);
    let client = fake.client();
    let archives = [archive(data(2 * MIB, 1))];
    let counts = options(Arc::new(Borrows(&count)));
    push(&client, &archives, counts).await.unwrap();
    assert_eq!(count.load(SeqCst), 2);

    let fake = Stored::new(17 * MIB).serve().await;
    let options = DownloadOptions {
        use_ranges: Some(Arc::new(|| {
            Box::pin(async { Ok(count.fetch_add(1, SeqCst) == 0) })
        })),
        ..Default::default()
    };
    let client = fake.client();
    let paths = ["/work/out".to_owned()];
    assert!(!pull(&client, &paths, options).await.unwrap().ranged);
    assert_eq!(count.load(SeqCst), 3);
}

struct Refuses;
impl Hooks for Refuses {
    fn started(&self, upload: &Started) -> Result<()> {
        assert_eq!(upload.part_size, MIB);
        Err(Error::other("a Windows sandbox can't take these files"))
    }
}

#[tokio::test]
async fn a_started_upload_can_be_refused_before_anything_is_packed() {
    let (cloud, fake) = Cloud::plain(MIB).await;
    let archives = [Archive::new("application/zstd", |_| panic!("packed"))];
    let client = fake.client();
    let error = push(&client, &archives, options(Arc::new(Refuses)));
    let error = error.await.unwrap_err();
    assert_eq!(error.message, "a Windows sandbox can't take these files");
    assert_eq!(cloud.statuses(), ["aborted"]);
}

#[tokio::test]
async fn without_a_temporary_directory_parts_stay_in_memory() {
    let (cloud, fake) = Cloud::plain(6 * MIB).await;
    let seen = Arc::new(Seen::default());
    let body = data(20 * MIB, 8);
    let options = PushOptions {
        temp_dir: Some("/nonexistent/kyora".into()),
        ..options(seen.clone())
    };
    let archives = [archive(body.clone())];
    let client = fake.client();
    let pushed = push(&client, &archives, options);
    pushed.await.unwrap();
    assert!(cloud.uploads.lock().unwrap()[0].object == body);
    let disk = seen.disk.lock().unwrap();
    assert_eq!(disk.len(), 1);
    assert!(disk[0].starts_with("cannot keep upload parts in /nonexistent/kyora: "));
}

/// the way a command line tool calls it: no async outside, on either kind of runtime
#[test]
fn a_push_and_a_pull_from_blocking_code() {
    let mut current = tokio::runtime::Builder::new_current_thread();
    let mut threads = tokio::runtime::Builder::new_multi_thread();
    for builder in [&mut current, &mut threads] {
        // one blocking thread is enough: a packer waiting for a slot does not take it
        let builder = builder.enable_all().max_blocking_threads(1);
        let runtime = builder.build().unwrap();
        let (cloud, fake) = runtime.block_on(Cloud::plain(5 * MIB));
        let body = data(11 * MIB, 6);
        let client = fake.client();
        let archives = [archive(body.clone())];
        let options = PushOptions {
            parts_in_flight: Some(1),
            ..Default::default()
        };
        let push = push(&client, &archives, options);
        let pushed = runtime.block_on(async { timeout(Duration::from_secs(30), push).await });
        assert_eq!(pushed.unwrap().unwrap().parts, Some(3));
        assert!(cloud.uploads.lock().unwrap()[0].object == body);

        let stored = Stored::new(40 * MIB);
        let fake = runtime.block_on(stored.clone().serve());
        let client = fake.client();
        let read = runtime.block_on(async {
            let paths = ["/work/out".to_owned()];
            let download = pull(&client, &paths, Default::default());
            let mut reader = Reader::new(download.await.unwrap().body);
            tokio::task::spawn_blocking(move || {
                let mut read = Vec::new();
                reader.read_to_end(&mut read).map(|_| read)
            })
            .await
            .unwrap()
        });
        assert!(read.unwrap() == stored.data);
    }
}

/// a download kyora cloud keeps, with its ranges
struct Stored {
    data: Vec<u8>,
    location: String,
    ranges: Mutex<Vec<(usize, usize, u16)>>,
    fault: Fault,
}

impl Stored {
    fn new(size: usize) -> Arc<Self> {
        Self::with(size, "/v1/transfers/t1", |_, _| None)
    }
    fn with(
        size: usize,
        location: &str,
        fault: impl Fn(&str, usize) -> Option<Reply> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            data: data(size, 9),
            location: location.into(),
            ranges: Mutex::default(),
            fault: Box::new(fault),
        })
    }
    async fn serve(self: Arc<Self>) -> Fake {
        Fake::start(Arc::new(move |request| {
            let reply = self.answer(&request);
            Box::pin(async move { reply })
        }))
        .await
    }
    fn answer(&self, request: &Request) -> Reply {
        if request.path == "/v1/sandboxes/sb/files" {
            let query = request.query.trim_start_matches("compress=zstd&");
            assert_eq!(query, "path=%2Fwork%2Fout");
            let headers = vec![
                ("accept-ranges", "bytes".into()),
                ("content-location", self.location.clone()),
                ("etag", "\"v1\"".into()),
            ];
            return Reply {
                status: 200,
                headers,
                body: self.data.clone(),
                ..Default::default()
            };
        }
        assert_eq!(request.path, "/v1/transfers/t1");
        assert_eq!(request.headers["authorization"], "Bearer test-credential");
        assert_eq!(request.headers["if-match"], "\"v1\"");
        let range = &request.headers["range"];
        let (start, end) = range
            .strip_prefix("bytes=")
            .unwrap()
            .split_once('-')
            .unwrap();
        let (start, end) = (
            start.parse::<usize>().unwrap(),
            end.parse::<usize>().unwrap(),
        );
        let mut ranges = self.ranges.lock().unwrap();
        let tries = 1 + ranges.iter().filter(|(from, ..)| *from == start).count();
        let reply = (self.fault)(&start.to_string(), tries).unwrap_or_else(|| Reply {
            status: 206,
            headers: vec![(
                "content-range",
                format!("bytes {start}-{end}/{}", self.data.len()),
            )],
            body: self.data[start..=end].to_vec(),
            cut: None,
        });
        ranges.push((start, end, reply.status));
        reply
    }
    /// what arrived, whether it was ranged, and how it ended
    async fn pull(self: &Arc<Self>) -> (Vec<u8>, bool, Result<()>) {
        let fake = self.clone().serve().await;
        let options = DownloadOptions {
            zstd: true,
            ..Default::default()
        };
        let paths = ["/work/out".to_owned()];
        let client = fake.client();
        let download = pull(&client, &paths, options);
        let mut download = download.await.unwrap();
        let mut read = Vec::new();
        let end = loop {
            match download.body.try_next().await {
                Ok(Some(chunk)) => read.extend_from_slice(&chunk),
                Ok(None) => break Ok(()),
                Err(error) => break Err(error),
            }
        };
        (read, download.ranged, end)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_download_comes_as_ranges_in_order() {
    // one window's connection breaks, another's gateway does
    let stored = Stored::with(100 * MIB + 321, "/v1/transfers/t1", |start, tries| {
        let window = start.parse::<usize>().unwrap() / (16 * MIB);
        match (window, tries) {
            (2, 1) => Some(Reply::json(502, json!({}))),
            (4, 1) => Some(Reply {
                status: 206,
                headers: vec![(
                    "content-range",
                    format!("bytes {}-{}/*", 64 * MIB, 80 * MIB - 1),
                )],
                body: vec![0; 16 * MIB],
                cut: Some(5),
            }),
            _ => None,
        }
    });
    let (read, ranged, end) = stored.pull().await;
    end.unwrap();
    assert!(ranged && read == stored.data);
    let mut ranges = stored.ranges.lock().unwrap().clone();
    ranges.sort_unstable();
    ranges.dedup_by_key(|(start, ..)| *start);
    let size = stored.data.len();
    let expected: Vec<_> = (1..7)
        .map(|i| (i * 16 * MIB, size.min((i + 1) * 16 * MIB) - 1))
        .collect();
    let asked: Vec<_> = ranges
        .iter()
        .map(|(start, end, _)| (*start, *end))
        .collect();
    assert_eq!(asked, expected);
}

#[tokio::test(flavor = "multi_thread")]
async fn ranges_that_do_not_work_out_leave_the_first_response() {
    let faults: [fn(&str, usize) -> Option<Reply>; 2] = [
        |_, _| Some(Reply::json(200, json!("the whole thing"))),
        |_, _| Some(Reply::json(404, json!({}))),
    ];
    for fault in faults {
        let stored = Stored::with(50 * MIB, "/v1/transfers/t1", fault);
        let (read, _, end) = stored.pull().await;
        end.unwrap();
        assert!(read == stored.data);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_object_that_changed_later_on_fails_the_download() {
    let stored = Stored::with(120 * MIB, "/v1/transfers/t1", |start, _| {
        (start == (96 * MIB).to_string()).then(|| Reply::json(412, json!({})))
    });
    let (read, ranged, end) = stored.pull().await;
    assert!(ranged && read.len() == 96 * MIB);
    assert_eq!(end.unwrap_err().status, 412);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_range_that_failed_says_which_and_why() {
    let bytes = |count: usize, cut| Reply {
        status: 206,
        headers: vec![(
            "content-range",
            format!("bytes {}-{}/*", 96 * MIB, 112 * MIB - 1),
        )],
        body: vec![0; count],
        cut,
    };
    let cases: [(Reply, &str); 6] = [
        (
            Reply::json(200, json!("all")),
            ": the server answered 200 without a content-range",
        ),
        (
            Reply {
                headers: vec![("content-range", "bytes 0-4/9".into())],
                ..Reply::json(206, json!("odd"))
            },
            ": the server answered 206 bytes 0-4/9",
        ),
        (
            Reply {
                headers: vec![("content-range", "test-credential".into())],
                ..Reply::json(206, json!("odd"))
            },
            ": the server answered 206 [redacted]",
        ),
        (
            bytes(16 * MIB + 1, None),
            ": more bytes came than were asked for",
        ),
        (bytes(5, None), " ended after 5 of 16777216 bytes"),
        (
            Reply::json(412, json!({"error": "changed", "message": "it changed"})),
            ": it changed",
        ),
    ];
    for (reply, expected) in cases {
        let Reply {
            status,
            headers,
            body,
            cut,
        } = reply;
        let stored = Stored::with(120 * MIB, "/v1/transfers/t1", move |start, _| {
            (start == (96 * MIB).to_string()).then(|| Reply {
                status,
                headers: headers.clone(),
                body: body.clone(),
                cut,
            })
        });
        let (_, _, end) = stored.pull().await;
        let error = end.unwrap_err();
        let detail = format!("bytes 100663296-117440511{expected}");
        assert_eq!(error.detail(), detail);
        assert_eq!(error.message, format!("downloadRange: {detail}"));
    }
}

#[tokio::test]
async fn small_or_foreign_downloads_are_one_response() {
    for (size, location) in [
        (16 * MIB, "/v1/transfers/t1"),
        (17 * MIB, "https://elsewhere.example/v1/transfers/t1"),
    ] {
        let stored = Stored::with(size, location, |_, _| panic!("asked for a range"));
        let (read, ranged, end) = stored.pull().await;
        end.unwrap();
        assert!(!ranged && read == stored.data);
    }
}

#[tokio::test]
async fn the_caller_can_decline_the_ranges() {
    let stored = Stored::with(20 * MIB, "/v1/transfers/t1", |_, _| {
        panic!("asked for a range")
    });
    let fake = stored.clone().serve().await;
    let options = DownloadOptions {
        zstd: true,
        use_ranges: Some(Arc::new(|| Box::pin(async { Ok(false) }))),
        ..Default::default()
    };
    let client = fake.client();
    let paths = ["/work/out".to_owned()];
    let download = pull(&client, &paths, options).await.unwrap();
    assert!(!download.ranged);
    let read: Vec<_> = download.body.try_collect().await.unwrap();
    assert!(read.concat() == stored.data);
}

/// reads until the download ends, which it has to within a few seconds
async fn drain(mut body: ByteStream) -> Result<usize> {
    timeout(Duration::from_secs(5), async {
        let mut read = 0;
        while let Some(chunk) = body.try_next().await? {
            read += chunk.len();
        }
        Ok(read)
    })
    .await
    .expect("the download hangs")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_or_expired_download_ends_whatever_it_waits_for() {
    let failing = Stored::with(20 * MIB, "/v1/transfers/t1", |_, _| {
        Some(Reply::json(503, json!({})))
    });
    let working = Stored::new(40 * MIB);
    let paths = ["/work/out".to_owned()];
    // up to where the first response waits for a range, and into the ranges
    let (waiting, ranged) = (16 * MIB, 17 * MIB);
    for (stored, start, expires) in [
        (&failing, waiting, false),
        (&failing, waiting, true),
        (&working, ranged, false),
        (&working, ranged, true),
    ] {
        let fake = stored.clone().serve().await;
        let client = fake.client();
        let mut call = CallOptions::default();
        let token = call.cancel.clone();
        call.timeout = expires.then_some(Duration::from_secs(3));
        let options = DownloadOptions {
            call,
            ..Default::default()
        };
        let mut download = pull(&client, &paths, options).await.unwrap();
        assert!(download.ranged);
        let mut read = 0;
        while read < start {
            read += download.body.try_next().await.unwrap().unwrap().len();
        }
        assert_eq!(read, start);
        tokio::time::sleep(Duration::from_millis(if expires { 3100 } else { 300 })).await;
        if !expires {
            token.cancel();
        }
        let error = drain(download.body).await.unwrap_err();
        assert_eq!(error.code, if expires { "timeout" } else { "cancelled" });
    }
}

#[tokio::test]
async fn cancelling_does_not_wait_for_the_caller_to_choose() {
    let stored = Stored::new(20 * MIB);
    let fake = stored.serve().await;
    let call = CallOptions::default();
    let token = call.cancel.clone();
    let options = DownloadOptions {
        use_ranges: Some(Arc::new(move || {
            token.cancel();
            Box::pin(std::future::pending())
        })),
        call,
        ..Default::default()
    };
    let client = fake.client();
    let paths = ["/work/out".to_owned()];
    let download = timeout(Duration::from_secs(5), pull(&client, &paths, options));
    assert_eq!(download.await.unwrap().err().unwrap().code, "cancelled");
}

#[test]
fn a_runtime_that_shuts_down_ends_a_download_waiting_for_its_ranges() {
    let servers = tokio::runtime::Runtime::new().unwrap();
    let stored = Stored::new(20 * MIB);
    let fake = servers.block_on(Fake::start(Arc::new(move |request| {
        let stored = stored.clone();
        Box::pin(async move {
            if request.headers.contains_key("range") {
                std::future::pending::<()>().await;
            }
            stored.answer(&request)
        })
    })));
    let client = fake.client();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let (ended, end) = std::sync::mpsc::channel();
    let (waiting, waits) = tokio::sync::oneshot::channel();
    runtime.block_on(async {
        let paths = ["/work/out".to_owned()];
        let download = pull(&client, &paths, Default::default()).await.unwrap();
        let mut reader = Reader::new(download.body);
        tokio::task::spawn_blocking(move || {
            let mut first = vec![0; 16 * MIB];
            reader.read_exact(&mut first).unwrap();
            waiting.send(()).unwrap();
            ended.send(reader.read_to_end(&mut first)).unwrap();
        });
        waits.await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
    });
    std::thread::spawn(move || drop(runtime));
    let end = end.recv_timeout(Duration::from_secs(10));
    end.expect("the reader hangs").unwrap_err();
}
