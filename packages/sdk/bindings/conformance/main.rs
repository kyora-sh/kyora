//! The shared suite's adapter over this crate alone. It does what a package does on its side: words
//! for its own errors, paging, packing files and models. With `--fetch` it also sends the requests,
//! as a package does for a caller's own HTTP client.

use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use futures::{StreamExt, stream::BoxStream};
use kyora::{
    CREATE_TIMEOUT, ClientOptions, EXEC_ATTACH_TIMEOUT, EXEC_IDLE, EXEC_START_TIMEOUT,
    POLL_TIMEOUT, QUEUE_GRACE, REATTACH_WINDOW, STREAM_TIMEOUT, TRANSFER_TIMEOUT, wire,
};
use kyora_bindings::*;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    io::{self, BufRead, Write},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel},
    task::AbortHandle,
};

type Fallible<T> = Result<T, Box<dyn std::error::Error>>;

/// A method that is one request: its operation, then `name` or `name:argument` in the path, `?name`
/// in the query, `=argument` for the body, `.field` of the answer, `-` for no answer and `!` for a
/// delete that says whether there was something.
const PLAIN: &[(&str, &str)] = &[
    ("health", "getHealth"),
    ("regions", "listRegions"),
    ("me", "getMe"),
    ("usage", "getUsage ?month"),
    ("setDefaultRegion", "setDefaultRegion =* .region"),
    ("sandboxes.cancelTicket", "cancelQueueTicket ticket -"),
    ("sandboxes.get", "getSandbox id"),
    ("sandboxes.update", "updateSandbox id =change"),
    ("sandboxes.resolve", "resolveSandbox id"),
    ("sandboxes.setNetwork", "setSandboxNetwork id =change"),
    ("sandboxes.delete", "deleteSandbox id !"),
    ("snapshots.get", "getSnapshot id"),
    ("snapshots.delete", "deleteSnapshot id !"),
    ("exec.cancel", "cancelExec id:sandbox execId"),
    ("ports.list", "listSandboxPorts id:sandbox .ports"),
    ("ports.held", "listPorts .ports"),
    ("ports.unexpose", "unexposePort id:sandbox label -"),
    ("ports.release", "deletePort label -"),
    ("ports.login", "createPortLogin id:sandbox label"),
    ("storage.audit", "getStorageAudit ?limit .events"),
    ("storage.buckets.list", "listBuckets .buckets"),
    ("storage.buckets.get", "getBucket name"),
    ("storage.buckets.cors", "getBucketCors name"),
    ("storage.buckets.setCors", "setBucketCors name =*"),
    ("storage.buckets.clearCors", "deleteBucketCors name"),
    (
        "storage.objects.delete",
        "deleteObject name:bucket objectKey:key -",
    ),
    (
        "storage.objects.presign",
        "presignObject name:bucket =request",
    ),
    ("storage.keys.list", "listStorageKeys .keys"),
    ("storage.keys.create", "createStorageKey =request"),
    ("storage.keys.revoke", "deleteStorageKey id"),
    ("domains.list", "listDomains .domains"),
    ("domains.get", "getDomain hostname"),
    ("domains.delete", "deleteDomain hostname !"),
    ("pages.publish", "publishPage =request"),
    ("pages.list", "listPages .pages"),
    ("pages.get", "getPage name"),
    ("pages.delete", "deletePage name !"),
    ("pages.login", "createPageLogin name"),
    ("networks.list", "listNetworks .networks"),
    ("networks.create", "createNetwork =request"),
    ("networks.get", "getNetwork id"),
    ("networks.delete", "deleteNetwork id -"),
    ("secrets.list", "listSecrets .secrets"),
    ("secrets.get", "getSecret id"),
    ("secrets.create", "createSecret =request"),
    ("secrets.rotate", "rotateSecret id =request"),
    ("secrets.delete", "deleteSecret id -"),
    ("secrets.createBinding", "createSecretBinding id =request"),
    (
        "secrets.updateBinding",
        "updateSecretBinding id binding =change",
    ),
    ("secrets.deleteBinding", "deleteSecretBinding id binding -"),
    ("secrets.createDelivery", "createSecretDelivery id =request"),
    (
        "secrets.updateDelivery",
        "updateSecretDelivery id delivery =change",
    ),
    (
        "secrets.deleteDelivery",
        "deleteSecretDelivery id delivery -",
    ),
];

const OTHERS: &[&str] = &[
    "call",
    "sandboxes.create",
    "sandboxes.ticket",
    "sandboxes.list",
    "sandboxes.iterate",
    "sandboxes.stats",
    "sandboxes.waitUntilRunning",
    "snapshots.create",
    "snapshots.list",
    "snapshots.iterate",
    "snapshots.restore",
    "exec.run",
    "exec.attach",
    "files.upload",
    "files.uploadTar",
    "files.downloadTar",
    "files.download",
    "files.read",
    "ports.expose",
    "storage.buckets.create",
    "storage.buckets.delete",
    "storage.objects.list",
    "storage.objects.iterate",
    "storage.objects.get",
    "storage.objects.getStream",
    "storage.objects.head",
    "storage.objects.put",
    "domains.create",
    "tokens.list",
    "tokens.create",
    "tokens.delete",
];

fn describe() -> Value {
    let options = ClientOptions::default();
    let retry = options.retry.unwrap_or_default();
    let ms = |duration: Duration| duration.as_millis() as u64;
    let methods: Vec<_> = PLAIN.iter().map(|(name, _)| name).chain(OTHERS).collect();
    json!({"methods": methods, "defaults": {
        "baseUrl": options.base_url, "timeoutMs": ms(options.timeout), "retry": {
            "maxAttempts": retry.max_attempts, "baseDelayMs": ms(retry.base_delay),
            "maxDelayMs": ms(retry.max_delay), "maxRetryAfterMs": ms(retry.max_retry_after),
        },
        "timeouts": {
            "createMs": ms(CREATE_TIMEOUT), "queueGraceMs": ms(QUEUE_GRACE),
            "pollMs": ms(POLL_TIMEOUT), "transferMs": ms(TRANSFER_TIMEOUT),
            "streamMs": STREAM_TIMEOUT.map(ms), "execStartMs": ms(EXEC_START_TIMEOUT),
            "execAttachMs": ms(EXEC_ATTACH_TIMEOUT), "execIdleMs": ms(EXEC_IDLE),
            "reattachWindowMs": ms(REATTACH_WINDOW),
        },
    }})
}

fn error(code: &str, status: u16, operation: Option<&str>, message: &str) -> Problem {
    let class = match code {
        "not_found" => "not_found",
        "bad_response" => "unavailable",
        _ => "invalid",
    };
    let data = json!({
        "code": code, "class": class, "status": status, "retryable": false,
        "retryAfterMs": null, "operation": operation, "message": message,
    });
    Problem { data, body: None }
}

fn caller(message: &str) -> Problem {
    error("caller_error", 0, None, message)
}

fn invalid(operation: &str, status: u16) -> Problem {
    error("bad_response", status, Some(operation), "invalid response")
}

/// the answer has to fit the model, and comes out as the server sent it
fn model<T: DeserializeOwned>(op: &str, status: u16, body: &[u8]) -> Result<Value, Problem> {
    let invalid = |_| invalid(op, status);
    serde_json::from_slice::<T>(body).map_err(invalid)?;
    serde_json::from_slice(body).map_err(invalid)
}

struct Inbox(UnboundedSender<Message>);
impl Host for Inbox {
    fn post(&self, message: Message) {
        let _ = self.0.send(message);
    }
}

fn inbox() -> (Arc<Inbox>, UnboundedReceiver<Message>) {
    let (sender, messages) = unbounded_channel();
    (Arc::new(Inbox(sender)), messages)
}

type Chunks = BoxStream<'static, Result<Bytes, reqwest::Error>>;

/// a caller's own HTTP client, and the bodies it is reading
fn client() -> reqwest::Client {
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never());
    http.build().unwrap()
}

/// sends the requests of one call
struct Sender {
    http: reqwest::Client,
    bodies: Arc<Mutex<HashMap<u64, Chunks>>>,
    /// by the number of what was asked
    running: Arc<Mutex<HashMap<u64, AbortHandle>>>,
}

impl Sender {
    fn new(http: reqwest::Client) -> Self {
        Self {
            http,
            bodies: Default::default(),
            running: Default::default(),
        }
    }
    fn begin(&self, id: u64, answers: impl Future<Output = ()> + Send + 'static) {
        let running = tokio::spawn(answers).abort_handle();
        self.running.lock().unwrap().insert(id, running);
    }
    /// ends what nobody waits for any more, and drops its reply with it
    fn withdraw(&self, id: u64) {
        if let Some(running) = self.running.lock().unwrap().remove(&id) {
            running.abort();
        }
    }
    fn send(&self, id: u64, request: Request, reply: Reply) {
        let (http, bodies) = (self.http.clone(), self.bodies.clone());
        self.begin(id, async move {
            let method = request.method.parse::<reqwest::Method>().unwrap();
            let built = http.request(method, request.url).headers(request.headers);
            let built = match request.body {
                Payload::Nothing => built,
                Payload::Bytes(bytes) => built.body(bytes),
                Payload::Stream(body) => built.body(reqwest::Body::wrap_stream(read(body))),
            };
            reply.answer(match built.send().await {
                Ok(response) => {
                    let (status, headers) =
                        (response.status().as_u16(), response.headers().clone());
                    let body = response.bytes_stream().boxed();
                    bodies.lock().unwrap().insert(id, body);
                    Answer::Fetched {
                        status,
                        headers,
                        source: id,
                    }
                }
                Err(error) => Answer::Lost(error.without_url().to_string()),
            });
        });
    }
    fn pull(&self, id: u64, source: u64, reply: Reply) {
        let bodies = self.bodies.clone();
        self.begin(id, async move {
            let body = bodies.lock().unwrap().remove(&source);
            let Some(mut body) = body else { return };
            let chunk = body.next().await.transpose();
            bodies.lock().unwrap().insert(source, body);
            reply.answer(match chunk {
                Ok(chunk) => Answer::Chunk(chunk),
                Err(error) => Answer::Lost(error.without_url().to_string()),
            });
        });
    }
}

/// every chunk of a stream that the crate reads out
fn read(body: Reading) -> BoxStream<'static, Result<Bytes, io::Error>> {
    futures::stream::unfold(Some(body), |body| async {
        let body = body?;
        let (host, mut messages) = inbox();
        body.next(host);
        match messages.recv().await {
            Some(Message::Ended(Ok(Output::Chunk(chunk)))) => chunk.map(|c| (Ok(c), Some(body))),
            _ => Some((Err(io::Error::other("the body broke off")), None)),
        }
    })
    .boxed()
}

/// one line of the driver
struct Turn<'a> {
    session: Session,
    region: Value,
    /// the host's own client, for `--fetch`
    http: Option<reqwest::Client>,
    options: &'a Map<String, Value>,
    deadline: Option<Instant>,
    cancel: Option<Instant>,
    fail: bool,
    /// how long each output event is held
    hold: Duration,
    events: Vec<Value>,
}

/// the source of an upload has one number, the bodies of answers have those of their requests
const SOURCE: u64 = u64::MAX;

impl Turn<'_> {
    fn arguments(&self, own: Value) -> Value {
        let mut args = own;
        for name in ["timeoutMs", "retry", "headers"] {
            if let Some(value) = self.options.get(name) {
                args[name] = value.clone();
            }
        }
        if let Some(deadline) = self.deadline {
            let left = deadline.saturating_duration_since(Instant::now());
            args["endsInMs"] = json!(left.as_secs_f64() * 1000.0);
        }
        args
    }

    async fn cancelled(at: Option<Instant>) {
        match at {
            Some(at) => tokio::time::sleep_until(at.into()).await,
            None => std::future::pending().await,
        }
    }

    async fn run(
        &mut self,
        method: &str,
        args: Value,
        given: Given,
        source: Vec<Bytes>,
    ) -> Result<(Output, Call), Problem> {
        if self.cancel.is_some_and(|at| at <= Instant::now()) {
            return Err(error("cancelled", 0, None, "call cancelled"));
        }
        let args = self.arguments(args).to_string();
        let (host, mut messages) = inbox();
        let sender = self.http.clone().map(Sender::new);
        let call = self.session.start(method, args.into(), given, host)?;
        let mut source = source.into_iter();
        let mut asked = false;
        loop {
            let message = tokio::select! {
                message = messages.recv() => message.expect("a call ends once"),
                _ = Self::cancelled(self.cancel), if !asked => {
                    asked = true;
                    call.cancel();
                    continue;
                }
            };
            match message {
                Message::Ask { id, ask, reply } => match ask {
                    Ask::Report(event) => {
                        self.events.push(reported(event)?);
                        reply.answer(Answer::Done);
                    }
                    Ask::Output(batch) => {
                        while let Some((stdio, data)) = batch.next() {
                            let kind = match stdio {
                                Stdio::Stdout => "stdout",
                                Stdio::Stderr => "stderr",
                            };
                            self.events
                                .push(json!({"type": kind, "data": encode(data)}));
                            if self.fail {
                                break;
                            }
                            if !self.hold.is_zero() {
                                tokio::time::sleep(self.hold).await;
                            }
                        }
                        reply.answer(match self.fail {
                            true => Answer::Failed,
                            false => Answer::Done,
                        });
                    }
                    Ask::Pull(SOURCE) => reply.answer(Answer::Chunk(source.next())),
                    ask => serve(sender.as_ref(), Message::Ask { id, ask, reply }),
                },
                Message::Ended(Ok(output)) => {
                    // the bodies of streams and cleanups are still asked for
                    tokio::spawn(async move {
                        while let Some(message) = messages.recv().await {
                            serve(sender.as_ref(), message);
                        }
                    });
                    return Ok((output, call));
                }
                Message::Ended(Err(problem)) => {
                    call.settled();
                    while let Some(message) = messages.recv().await
                        && !matches!(message, Message::Settled)
                    {
                        serve(sender.as_ref(), message);
                    }
                    return Err(match problem.kind() {
                        "failed" => error("callback_error", 0, None, "output callback failed"),
                        _ => problem,
                    });
                }
                message => serve(sender.as_ref(), message),
            }
        }
    }

    async fn output(&mut self, method: &str, args: Value) -> Result<Output, Problem> {
        let (output, _) = self.run(method, args, Given::Nothing, Vec::new()).await?;
        Ok(output)
    }

    async fn request(&mut self, args: Value) -> Result<(u16, HeaderMap, Bytes), Problem> {
        match self.output("request", args).await? {
            Output::Answer {
                status,
                headers,
                body,
            } => Ok((status, headers, body)),
            _ => unreachable!("a request has an answer"),
        }
    }

    async fn json<T: DeserializeOwned>(&mut self, args: Value) -> Result<(u16, Value), Problem> {
        let op = args["operation"].as_str().unwrap_or_default().to_owned();
        let (status, _, body) = self.request(args).await?;
        let body: &[u8] = if body.is_empty() { b"null" } else { &body };
        Ok((status, model::<T>(&op, status, body)?))
    }

    async fn drain(&mut self, output: (Output, Call)) -> Result<(u16, Value), Problem> {
        let (Output::Stream { status, body, .. }, call) = output else {
            unreachable!("this opens a stream")
        };
        let mut data = Vec::new();
        let mut asked = false;
        loop {
            let (host, mut messages) = inbox();
            body.next(host);
            let message = loop {
                tokio::select! {
                    message = messages.recv() => break message,
                    _ = Self::cancelled(self.cancel), if !asked => {
                        asked = true;
                        call.cancel();
                    }
                }
            };
            match message {
                Some(Message::Ended(Ok(Output::Chunk(Some(chunk))))) => data.extend(chunk),
                Some(Message::Ended(Ok(_))) => return Ok((status, encode(data))),
                Some(Message::Ended(Err(problem))) => return Err(problem),
                _ => unreachable!("a next ends once"),
            }
        }
    }

    async fn plain(&mut self, method: &str, spec: &str, args: &Value) -> Result<Value, Problem> {
        let mut words = spec.split(' ');
        let operation = words.next().unwrap_or_default();
        let mut request = json!({"operation": operation, "path": {}, "query": {}});
        let (mut field, mut void, mut delete) = (None, false, false);
        for word in words {
            match word.split_at(1) {
                ("?", name) => {
                    let value = args.get(name).or(self.options.get(name));
                    request["query"][name] = value.cloned().unwrap_or_default();
                }
                ("=", "*") if method == "storage.buckets.setCors" => {
                    request["body"] = json!({"origins": args["origins"]});
                }
                ("=", "*") => request["body"] = args.clone(),
                ("=", name) => request["body"] = args[name].clone(),
                (".", name) => field = Some(name),
                ("-", _) => void = true,
                ("!", _) => delete = true,
                _ => {
                    let (name, arg) = word.split_once(':').unwrap_or((word, word));
                    request["path"][name] = args[arg].clone();
                }
            }
        }
        if delete {
            let Output::Deleted(deleted) = self.output("delete", request).await? else {
                unreachable!("a delete says so")
            };
            return Ok(deleted.into());
        }
        let (_, mut value) = match method {
            "exec.cancel" => self.json::<wire::ExecCancelResponse>(request).await?,
            _ => self.json::<Value>(request).await?,
        };
        Ok(match field {
            _ if void => Value::Null,
            Some(field) => value[field].take(),
            None => value,
        })
    }

    async fn page(&mut self, request: &Value, field: &str) -> Result<Value, Problem> {
        let (_, mut page) = match field {
            "sandboxes" => self.json::<wire::SandboxList>(request.clone()).await?,
            "snapshots" => self.json::<wire::SnapshotList>(request.clone()).await?,
            _ => self.json::<wire::ObjectList>(request.clone()).await?,
        };
        let mut items = page[field].take();
        if let (Some(labels), "sandboxes") = (self.options.get("labels"), field) {
            let labels = labels.as_object().unwrap();
            let fits = |item: &Value| labels.iter().all(|(k, v)| &item["labels"][k] == v);
            items.as_array_mut().unwrap().retain(fits);
        }
        let cursor = match field {
            "objects" => page["cursor"].take(),
            _ => page["next_cursor"].take(),
        };
        let mut out = json!({"items": items, "nextCursor": null});
        if cursor.as_str().is_some_and(|c| !c.is_empty()) {
            out["nextCursor"] = cursor;
        }
        if field == "objects" {
            out["prefixes"] = page["prefixes"].take();
        }
        Ok(out)
    }

    async fn pages(&mut self, op: &str, field: &str, all: bool, bucket: &Value) -> Json {
        let mut request = json!({"operation": op, "query": {}, "path": {}});
        if field == "objects" {
            request["path"]["name"] = bucket.clone();
        }
        for name in ["limit", "cursor", "prefix"] {
            request["query"][name] = self.options.get(name).cloned().unwrap_or_default();
        }
        if let Some(labels) = self.options.get("labels").and_then(Value::as_object) {
            let labels = labels
                .iter()
                .map(|(k, v)| format!("{k}={}", v.as_str().unwrap()));
            request["query"]["label"] = labels.collect();
        }
        if !all {
            return self.page(&request, field).await;
        }
        let (mut items, mut seen) = (Vec::new(), Vec::new());
        loop {
            let mut page = self.page(&request, field).await?;
            items.append(page["items"].as_array_mut().unwrap());
            let next = page["nextCursor"].take();
            if next.is_null() {
                return Ok(items.into());
            }
            if seen.contains(&next) {
                return Err(invalid(op, 0));
            }
            request["query"]["cursor"] = next.clone();
            seen.push(next);
        }
    }

    async fn remove_bucket(&mut self, name: &Value) -> Json {
        const OP: &str = "deleteBucket";
        let force = self.options.get("force") == Some(&Value::Bool(true));
        let end = self.options.get("timeoutMs").and_then(Value::as_u64);
        let end = Instant::now() + Duration::from_millis(end.unwrap_or(30_000));
        self.deadline = Some(self.deadline.map_or(end, |deadline| deadline.min(end)));
        let mut total = 0;
        loop {
            let mut request = json!({"operation": OP, "path": {"name": name}, "query": {}});
            if force {
                request["query"]["force"] = true.into();
            }
            let (status, mut answer) = self.json::<wire::DeleteBucketResponse>(request).await?;
            let flags = (status, &answer["done"] == true, &answer["deleted"] == true);
            let count = answer["objectsDeleted"].as_u64().filter(|n| *n < 1 << 53);
            let (Some(count), (200, true, true) | (202, false, false)) = (count, flags) else {
                return Err(invalid(OP, status));
            };
            total += count;
            match (flags.1, force) {
                (true, _) => {
                    answer["objectsDeleted"] = total.into();
                    return Ok(answer);
                }
                (false, true) => {}
                (false, false) => return Err(invalid(OP, status)),
            }
        }
    }

    async fn sandbox(&mut self, method: &str, mut body: Value) -> Json {
        if body.get("region").is_none() && !self.region.is_null() {
            body["region"] = self.region.clone();
        }
        let own = json!({
            "seconds": body["wait"], "body": body, "report": true,
            "idempotencyKey": self.options.get("idempotencyKey"),
            "intervalMs": self.options.get("intervalMs"), "wait": self.options.get("wait"),
        });
        let Output::Sandbox(mut placed) = self.output(method, own).await? else {
            unreachable!("a create has a sandbox")
        };
        let body = placed.body().cloned().unwrap_or_default();
        let sandbox = model::<wire::Sandbox>("createSandbox", 0, &body)?;
        placed.keep();
        Ok(sandbox)
    }

    async fn exec(&mut self, mut own: Value) -> Json {
        for name in [
            "maxOutputBytes",
            "reattachWindowMs",
            "idleMs",
            "cancelOnAbort",
            "from",
        ] {
            own[name] = self.options.get(name).cloned().unwrap_or_default();
        }
        own["output"] = "handed".into();
        let output = self.output("exec", own).await?;
        let Output::Exited {
            data,
            stdout,
            stderr,
        } = output
        else {
            unreachable!("an exec exits")
        };
        let exit = &data["exit"];
        Ok(json!({
            "exitCode": exit["code"], "signal": exit["signal"],
            "timedOut": exit["timedOut"] == true, "durationMs": exit["durationMs"],
            "execId": data["execId"], "key": data["key"], "truncated": data["truncated"],
            "stdout": encode(stdout), "stderr": encode(stderr),
        }))
    }

    async fn upload(&mut self, mut own: Value, data: Data) -> Json {
        for name in ["dest", "contentType"] {
            own[name] = self.options.get(name).cloned().unwrap_or_default();
        }
        let op = match own.get("bucket") {
            Some(_) => "putObject",
            None => "pushFiles",
        };
        let (given, source) = data.given();
        match self.run("upload", own, given, source).await?.0 {
            Output::Json(body) if op == "putObject" => {
                model::<wire::PutObjectResponse>(op, 0, &body)
            }
            Output::Json(body) => model::<wire::PushFilesResponse>(op, 0, &body),
            _ => unreachable!("an upload has an answer"),
        }
    }

    async fn download(&mut self, sandbox: &Value, paths: Value) -> Result<Vec<Entry>, Problem> {
        let own = json!({"sandbox": sandbox, "paths": paths});
        match self.output("download", own).await? {
            Output::Entries(entries) => Ok(entries),
            _ => unreachable!("a download has entries"),
        }
    }

    async fn raw(&mut self, args: &Value) -> Json {
        let mut request = args["input"].clone();
        if !request.is_object() {
            request = json!({});
        }
        let operation = args["operation"].as_str().unwrap_or_default();
        let binary = kyora::Client::accepts_binary(operation)?;
        request["operation"] = operation.into();
        let headers = request.as_object_mut().unwrap().remove("headers");
        let mut merged = self.options.clone();
        if let Some(Value::Object(over)) = headers {
            let same = |name: &str| over.keys().any(|k| k.eq_ignore_ascii_case(name));
            let base = merged.get("headers").and_then(Value::as_object).cloned();
            let mut all: Map<_, _> = base.unwrap_or_default();
            all.retain(|name, _| !same(name));
            all.extend(over);
            merged.insert("headers".into(), all.into());
        }
        let body = request.as_object_mut().unwrap().remove("body");
        let (given, source) = match body {
            Some(body) if binary => data(&body).map_err(|e| caller(&e.to_string()))?.given(),
            Some(body) => {
                request["body"] = body;
                (Given::Nothing, Vec::new())
            }
            None => (Given::Nothing, Vec::new()),
        };
        let merged = Value::Object(merged);
        let mut inner = Turn {
            session: std::mem::replace(&mut self.session, nobody()),
            region: Value::Null,
            http: self.http.clone(),
            options: merged.as_object().unwrap(),
            deadline: self.deadline,
            cancel: self.cancel,
            fail: false,
            hold: self.hold,
            events: Vec::new(),
        };
        let result = async {
            let streamed = [
                "pullFiles",
                "getObject",
                "headObject",
                "execCommand",
                "attachExec",
            ];
            let streamed = streamed.contains(&operation) || operation.starts_with("stream");
            if streamed {
                let output = inner.run("open", request, given, source).await?;
                let (status, body) = inner.drain(output).await?;
                return Ok(json!({"status": status, "body": body}));
            }
            match inner.run("request", request, given, source).await?.0 {
                Output::Answer { body, .. } if body.is_empty() => Ok(Value::Null),
                Output::Answer { status, body, .. } => model::<Value>(operation, status, &body),
                _ => unreachable!("a request has an answer"),
            }
        }
        .await;
        self.session = inner.session;
        result
    }

    async fn call(&mut self, method: &str, a: &Value) -> Json {
        if let Some((_, spec)) = PLAIN.iter().find(|(name, _)| *name == method) {
            return self.plain(method, spec, a).await;
        }
        let option = |name: &str| self.options.get(name).cloned();
        match method {
            "call" => self.raw(a).await,
            "sandboxes.create" => self.sandbox("create", object(&a["spec"])).await,
            "snapshots.restore" => {
                let mut spec = object(&a["spec"]);
                spec["fromSnapshot"] = a["snapshot"].clone();
                self.sandbox("restore", spec).await
            }
            "sandboxes.ticket" => {
                let request = json!({"operation": "getQueueTicket", "path": {"ticket": a["ticket"]}, "query": {"wait": a["wait"]}});
                let (status, answer) = self.json::<Value>(request).await?;
                let named = |name: &str| {
                    answer[name]
                        .as_str()
                        .is_some_and(|id| !id.trim().is_empty())
                };
                let fits = match status {
                    202 => answer["status"] == "queued" && named("ticket"),
                    _ => named("id"),
                };
                match fits {
                    true => Ok(answer),
                    false => Err(invalid("getQueueTicket", status)),
                }
            }
            "sandboxes.stats" => {
                let request = json!({"operation": "listSandboxes", "query": {"stats": 1}});
                Ok(self.json::<Value>(request).await?.1)
            }
            "sandboxes.list" | "sandboxes.iterate" => {
                let all = method == "sandboxes.iterate";
                self.pages("listSandboxes", "sandboxes", all, a).await
            }
            "snapshots.list" | "snapshots.iterate" => {
                let all = method == "snapshots.iterate";
                self.pages("listSnapshots", "snapshots", all, a).await
            }
            "storage.objects.list" | "storage.objects.iterate" => {
                let all = method == "storage.objects.iterate";
                self.pages("listObjects", "objects", all, &a["bucket"])
                    .await
            }
            "sandboxes.waitUntilRunning" => {
                let sandbox = &a["sandbox"];
                let mut own = json!({"intervalMs": option("intervalMs"), "report": true});
                match sandbox.is_string() {
                    true => own["id"] = sandbox.clone(),
                    false => {
                        own["seen"] = json!({"id": sandbox["id"], "status": sandbox["status"], "body": sandbox});
                    }
                }
                match self.output("wait", own).await? {
                    Output::Json(body) => model::<wire::Sandbox>("getSandbox", 0, &body),
                    _ => unreachable!("a wait has a sandbox"),
                }
            }
            "snapshots.create" => {
                let own = json!({
                    "sandbox": a["sandbox"], "body": object(&a["request"]), "report": true,
                    "intervalMs": option("intervalMs"), "wait": option("wait"),
                });
                match self.output("snapshot", own).await? {
                    Output::Json(body) => model::<wire::Snapshot>("createSnapshot", 0, &body),
                    _ => unreachable!("a snapshot has an answer"),
                }
            }
            "exec.run" => {
                let mut body = a["request"].clone();
                if body["key"] == "" {
                    return Err(caller("exec key cannot be empty"));
                }
                if body["key"].is_null() {
                    body["key"] = format!("sdk-{}", uuid()).into();
                }
                body["resumable"] = true.into();
                let stdin = body["stdin"].as_str().map_or(0, str::len);
                let run = json!({"key": body["key"], "stdin": stdin, "body": body});
                self.exec(json!({"sandbox": a["sandbox"], "run": run}))
                    .await
            }
            "exec.attach" => {
                self.exec(json!({"sandbox": a["sandbox"], "attach": a["execId"]}))
                    .await
            }
            "files.upload" => {
                let tar = pack(&a["files"]).map_err(|_| caller("invalid archive path or file"))?;
                let own = json!({"sandbox": a["sandbox"]});
                self.upload(own, Data::Whole(tar.into())).await
            }
            "files.uploadTar" => {
                let data = data(&a["archive"]).map_err(|e| caller(&e.to_string()))?;
                self.upload(json!({"sandbox": a["sandbox"]}), data).await
            }
            "storage.objects.put" => {
                let data = data(&a["data"]).map_err(|e| caller(&e.to_string()))?;
                self.upload(json!({"bucket": a["bucket"], "key": a["key"]}), data)
                    .await
            }
            "files.downloadTar" => {
                let request = json!({"operation": "pullFiles", "path": {"id": a["sandbox"]}, "query": {"path": a["paths"]}});
                let output = self
                    .run("open", request, Given::Nothing, Vec::new())
                    .await?;
                Ok(self.drain(output).await?.1)
            }
            "storage.objects.getStream" => {
                let output = self.run("open", get(a), Given::Nothing, Vec::new()).await?;
                Ok(self.drain(output).await?.1)
            }
            "storage.objects.get" => Ok(encode(self.request(get(a)).await?.2)),
            "files.download" => {
                let entries = self.download(&a["sandbox"], a["paths"].clone()).await?;
                Ok(entries.into_iter().map(entry).collect())
            }
            "files.read" => {
                let entries = self.download(&a["sandbox"], json!([a["path"]])).await?;
                let file = entries.into_iter().find(|entry| entry.kind == "file");
                let missing = || error("not_found", 404, Some("pullFiles"), "not a file");
                Ok(encode(file.ok_or_else(missing)?.data))
            }
            "storage.objects.head" => {
                let mut request = get(a);
                request["operation"] = "headObject".into();
                let (status, headers, _) = self.request(request).await.map_err(|mut problem| {
                    if problem.data["status"] == 404 {
                        problem.data["code"] = "not_found".into();
                    }
                    problem
                })?;
                let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
                let size = text("content-length").unwrap_or("0").parse::<u64>();
                Ok(json!({
                    "size": size.map_err(|_| invalid("headObject", status))?, "etag": text("etag"),
                    "contentType": text("content-type"), "lastModified": text("last-modified"),
                }))
            }
            "ports.expose" => {
                let mut body = json!({"port": a["port"]});
                for name in ["name", "public", "trusted"] {
                    if let Some(value) = option(name) {
                        body[name] = value;
                    }
                }
                let request =
                    json!({"operation": "exposePort", "path": {"id": a["sandbox"]}, "body": body});
                Ok(self.json::<Value>(request).await?.1)
            }
            "storage.buckets.create" => {
                let region = option("region").or(Some(self.region.clone()));
                let mut body = json!({"name": a["name"]});
                if let Some(region) = region.filter(|region| !region.is_null()) {
                    body["region"] = region;
                }
                let request = json!({"operation": "createBucket", "body": body});
                Ok(self.json::<Value>(request).await?.1)
            }
            "storage.buckets.delete" => self.remove_bucket(&a["name"]).await,
            "domains.create" => {
                let mut body = object(&a["target"]);
                if body.get("label").is_some() == body.get("page").is_some() {
                    return Err(caller("provide exactly one of label and page"));
                }
                body["hostname"] = a["hostname"].clone();
                if let Some(dcv) = option("dcv") {
                    body["dcv"] = dcv;
                }
                let request = json!({"operation": "createDomain", "body": body});
                Ok(self.json::<Value>(request).await?.1)
            }
            "tokens.list" | "tokens.create" | "tokens.delete" => {
                let org = option("org").unwrap_or_default();
                if org == "" {
                    return Err(caller("organization cannot be empty"));
                }
                let (own, theirs) = match method {
                    "tokens.list" => ("listTokens", "listOrgTokens"),
                    "tokens.create" => ("createToken", "createOrgToken"),
                    _ => ("deleteToken", "deleteOrgToken"),
                };
                let operation = if org.is_null() { own } else { theirs };
                let mut request =
                    json!({"operation": operation, "path": {"id": a["id"], "org": org}});
                if method == "tokens.create" {
                    request["body"] = a["request"].clone();
                }
                let (_, mut answer) = self.json::<Value>(request).await?;
                Ok(match method {
                    "tokens.list" => answer["tokens"].take(),
                    "tokens.create" => answer,
                    _ => Value::Null,
                })
            }
            _ => panic!("unknown method {method}"),
        }
    }
}

type Json = Result<Value, Problem>;
type HeaderMap = http::HeaderMap;

/// what comes for a call at any time, also after it has ended
fn serve(sender: Option<&Sender>, message: Message) {
    match (message, sender) {
        (Message::Ask { id, ask, reply }, sender) => match (ask, sender) {
            (Ask::Fetch(request), Some(sender)) => sender.send(id, request, reply),
            (Ask::Pull(from), Some(sender)) => sender.pull(id, from, reply),
            (Ask::Close(from), sender) => {
                if let Some(sender) = sender {
                    sender.bodies.lock().unwrap().remove(&from);
                }
                reply.answer(Answer::Done);
            }
            _ => {}
        },
        (Message::Withdrawn(id), Some(sender)) => sender.withdraw(id),
        _ => {}
    }
}

fn reported(event: Event) -> Json {
    let parse = |body: &[u8]| serde_json::from_slice::<Value>(body).unwrap_or_default();
    Ok(match event {
        Event::Replayed(value) => json!({"type": "replayed", "value": value}),
        Event::Queued(ticket) => json!({"type": "queued", "value": parse(&ticket.body)}),
        Event::Sandbox(seen) | Event::Snapshot(seen) => {
            json!({"type": "progress", "value": parse(&seen.body)})
        }
    })
}

/// stands in for a session that is lent out
fn nobody() -> Session {
    let config = json!({"baseUrl": "http://nobody.invalid", "userAgent": "none", "timeoutMs": 1});
    Session::new(config.to_string().as_bytes(), None).unwrap()
}

fn object(value: &Value) -> Value {
    if value.is_object() {
        value.clone()
    } else {
        json!({})
    }
}

fn get(a: &Value) -> Value {
    json!({"operation": "getObject", "path": {"name": a["bucket"], "objectKey": a["key"]}})
}

fn uuid() -> String {
    let (a, b) = (rand(), rand());
    let hex = format!("{a:016x}{b:016x}");
    let (version, variant) = (&hex[13..16], &hex[17..20]);
    format!(
        "{}-{}-4{version}-a{variant}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[20..]
    )
}

fn rand() -> u64 {
    use std::hash::{BuildHasher, Hasher, RandomState};
    RandomState::new().build_hasher().finish()
}

fn encode(data: impl AsRef<[u8]>) -> Value {
    json!({"base64": STANDARD.encode(data)})
}

fn entry(entry: Entry) -> Value {
    json!({
        "name": entry.name, "type": entry.kind, "mode": entry.mode, "size": entry.size,
        "mtime": entry.mtime, "linkname": entry.linkname, "data": encode(entry.data),
    })
}

enum Data {
    Whole(Bytes),
    Chunks(Vec<Bytes>),
}

impl Data {
    fn given(self) -> (Given, Vec<Bytes>) {
        match self {
            Self::Whole(bytes) => (Given::Bytes(bytes), Vec::new()),
            Self::Chunks(chunks) => (Given::Source(SOURCE), chunks),
        }
    }
}

fn data(value: &Value) -> Fallible<Data> {
    if let Some(chunks) = value["chunks"].as_array() {
        let decode = |chunk: &Value| STANDARD.decode(chunk.as_str().unwrap_or_default());
        let chunks = chunks.iter().map(|chunk| Ok(decode(chunk)?.into()));
        return Ok(Data::Chunks(chunks.collect::<Fallible<_>>()?));
    }
    Ok(Data::Whole(whole(value)?.into()))
}

fn whole(value: &Value) -> Fallible<Vec<u8>> {
    Ok(match (value.as_str(), value["fill"].as_u64()) {
        (Some(text), _) => text.into(),
        (_, Some(fill)) => vec![fill as u8; value["size"].as_u64().ok_or("no size")? as usize],
        _ => STANDARD.decode(value["base64"].as_str().ok_or("no bytes")?)?,
    })
}

fn pack(files: &Value) -> Fallible<Vec<u8>> {
    let mut all = Vec::new();
    match (files.as_array(), files.as_object()) {
        (Some(files), _) => {
            for file in files {
                let path = file["path"].as_str().ok_or("no path")?;
                all.push((path, whole(&file["data"])?, file["mode"].as_u64()));
            }
        }
        (_, Some(files)) => {
            for (path, data) in files {
                all.push((path, whole(data)?, None));
            }
        }
        _ => return Err("no files".into()),
    }
    let mut tar = tar::Builder::new(Vec::new());
    let mut add = |name: &str, kind, mode: u64, data: &[u8]| {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(kind);
        header.set_mode((mode & 0o7777) as u32);
        header.set_uid(1000);
        header.set_gid(1000);
        header.set_mtime(0);
        header.set_size(data.len() as u64);
        tar.append_data(&mut header, name, data)
    };
    let mut dirs = Vec::new();
    for (path, data, mode) in all {
        let parts = path.split(['/', '\\']).filter(|p| !matches!(*p, "" | "."));
        let parts: Vec<_> = parts.collect();
        if parts.is_empty() || parts.contains(&"..") {
            return Err("invalid path".into());
        }
        for n in 1..parts.len() {
            let dir = format!("{}/", parts[..n].join("/"));
            if !dirs.contains(&dir) {
                add(&dir, tar::EntryType::Directory, 0o755, &[])?;
                dirs.push(dir);
            }
        }
        let mode = mode.unwrap_or(0o644);
        add(&parts.join("/"), tar::EntryType::Regular, mode, &data)?;
    }
    Ok(tar.into_inner()?)
}

fn session(client: &Value, fetch: bool) -> Result<Session, Problem> {
    let defaults = ClientOptions::default();
    let mut config = json!({
        "userAgent": defaults.user_agent, "timeoutMs": defaults.timeout.as_millis() as u64,
        "token": std::env::var("KYORA_TOKEN").ok().filter(|token| !token.is_empty()),
        "fetch": fetch,
    });
    for name in ["baseUrl", "token", "userAgent", "timeoutMs", "retry"] {
        if let Some(value) = client.get(name) {
            config[name] = value.clone();
        }
    }
    Session::new(config.to_string().as_bytes(), None)
}

async fn respond(input: &Value, fetch: bool) -> Value {
    let now = Instant::now();
    let options = input["options"].as_object().cloned().unwrap_or_default();
    let after = |name: &str| {
        let ms = options.get(name)?.as_i64()?;
        now.checked_add(Duration::from_millis(ms.max(0) as u64))
    };
    let mut reply = json!({"events": []});
    let result = match session(&input["client"], fetch) {
        Err(problem) => Err(problem),
        Ok(session) => {
            if input["inspect"] == true {
                reply["inspection"] = format!("{session:?}").into();
            }
            let mut request = Turn {
                session,
                region: input["client"]["region"].clone(),
                http: fetch.then(client),
                options: &options,
                deadline: after("deadlineMs"),
                cancel: after("cancelAfterMs"),
                fail: input["failOutput"] == true,
                hold: Duration::from_millis(input["outputDelayMs"].as_u64().unwrap_or_default()),
                events: Vec::new(),
            };
            let method = input["method"].as_str().unwrap_or_default();
            let result = request.call(method, &input["args"]).await;
            reply["events"] = request.events.into();
            result
        }
    };
    match result {
        Ok(value) => reply["result"] = value,
        Err(problem) => {
            assert_ne!(problem.kind(), "internal", "{}", problem.data);
            let mut data = problem.data;
            data.as_object_mut().unwrap().remove("reason");
            reply["error"] = data;
        }
    }
    reply
}

#[tokio::main]
async fn main() -> Fallible<()> {
    let fetch = std::env::args().any(|arg| arg == "--fetch");
    for line in io::stdin().lock().lines() {
        let input: Value = serde_json::from_str(&line?)?;
        let reply = match input["op"].as_str() {
            Some("describe") => describe(),
            Some("call") => respond(&input, fetch).await,
            Some("shutdown") => json!({"ok": true}),
            _ => return Err("unknown request".into()),
        };
        println!("{reply}");
        io::stdout().flush()?;
        if input["op"] == "shutdown" {
            exit(Duration::from_secs(5));
            break;
        }
    }
    Ok(())
}
