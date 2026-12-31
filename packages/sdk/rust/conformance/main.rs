use base64::{Engine, engine::general_purpose::STANDARD};
use futures::{StreamExt, TryStreamExt, stream};
use kyora::{
    wire::{CreateDomainRequest, ExposePortRequest},
    *,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    time::Duration,
};
use tokio::time::Instant;

type Reply<T> = Result<T, Box<dyn std::error::Error>>;

fn describe() -> Value {
    let default = ClientOptions::default();
    let retry = default.retry.unwrap_or_default();
    json!({"methods":METHODS,"defaults":{
        "baseUrl":default.base_url,"timeoutMs":default.timeout.as_millis(),"retry":{
            "maxAttempts":retry.max_attempts,"baseDelayMs":retry.base_delay.as_millis(),
            "maxDelayMs":retry.max_delay.as_millis(),"maxRetryAfterMs":retry.max_retry_after.as_millis()
        },
        "timeouts":{
            "createMs":CREATE_TIMEOUT.as_millis(),"queueGraceMs":QUEUE_GRACE.as_millis(),
            "pollMs":POLL_TIMEOUT.as_millis(),"transferMs":TRANSFER_TIMEOUT.as_millis(),
            "streamMs":STREAM_TIMEOUT.map(|d|d.as_millis()),"execStartMs":EXEC_START_TIMEOUT.as_millis(),
            "execAttachMs":EXEC_ATTACH_TIMEOUT.as_millis(),"execIdleMs":EXEC_IDLE.as_millis(),
            "reattachWindowMs":REATTACH_WINDOW.as_millis()
        }
    }})
}

fn parse<T: DeserializeOwned>(v: &Value) -> Reply<T> {
    Ok(serde_json::from_value(v.clone())?)
}
fn field<T: DeserializeOwned + Default>(v: &Value, key: &str) -> Reply<T> {
    v.get(key)
        .map(parse)
        .transpose()
        .map(Option::unwrap_or_default)
}
fn text<'a>(v: &'a Value, k: &str) -> Reply<&'a str> {
    v[k].as_str().ok_or_else(|| format!("missing {k}").into())
}
fn ms(v: &Value, key: &str) -> Reply<Option<Duration>> {
    Ok(field::<Option<u64>>(v, key)?.map(Duration::from_millis))
}
fn retry(value: &Value) -> Reply<Option<RetryOptions>> {
    if value == false {
        Ok(Some(RetryOptions::DISABLED))
    } else if value.is_null() {
        Ok(None)
    } else if value.is_object() {
        Ok(Some(RetryOptions {
            max_attempts: field(value, "maxAttempts")?,
            base_delay: ms(value, "baseDelayMs")?,
            max_delay: ms(value, "maxDelayMs")?,
            max_retry_after: ms(value, "maxRetryAfterMs")?,
        }))
    } else {
        Err("retry must be an object or false".into())
    }
}
fn client(v: &Value) -> Reply<Client> {
    let defaults = ClientOptions::default();
    let options = ClientOptions {
        token: v
            .get("token")
            .map(parse)
            .transpose()?
            .unwrap_or(defaults.token),
        base_url: text(v, "baseUrl")?.into(),
        region: parse(&v["region"])?,
        user_agent: v["userAgent"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or(defaults.user_agent),
        timeout: ms(v, "timeoutMs")?.unwrap_or(defaults.timeout),
        retry: if v["retry"] == false {
            None
        } else {
            let options = retry(&v["retry"])?.unwrap_or_default();
            defaults.retry.map(|base| options.apply(base))
        },
    };
    Ok(Client::new(options)?)
}

fn list(o: &Value, call: CallOptions) -> Reply<ListOptions> {
    Ok(ListOptions {
        call,
        labels: field(o, "labels")?,
        cursor: field(o, "cursor")?,
        limit: field(o, "limit")?,
    })
}
fn objects(o: &Value, call: CallOptions) -> Reply<ObjectListOptions> {
    Ok(ObjectListOptions {
        call,
        prefix: field(o, "prefix")?,
        cursor: field(o, "cursor")?,
        limit: field(o, "limit")?,
    })
}
fn wait<'a>(o: &Value, call: CallOptions, events: &'a mut Vec<Value>) -> Reply<WaitOptions<'a>> {
    Ok(WaitOptions {
        call,
        interval: ms(o, "intervalMs")?,
        idempotency_key: field(o, "idempotencyKey")?,
        wait: field(o, "wait")?,
        on_progress: Some(Box::new(move |progress| {
            events.push(match progress {
                Progress::Replayed(v) => json!({"type":"replayed","value":v}),
                Progress::Queued(v) => json!({"type":"queued","value":v}),
                Progress::Sandbox(v) => json!({"type":"progress","value":v}),
                Progress::Snapshot(v) => json!({"type":"progress","value":v}),
                _ => panic!("unknown progress event"),
            })
        })),
    })
}
fn exec(o: &Value, call: CallOptions) -> Reply<ExecOptions> {
    Ok(ExecOptions {
        call,
        from: field(o, "from")?,
        max_output_bytes: field(o, "maxOutputBytes")?,
        reattach_window: ms(o, "reattachWindowMs")?,
        idle: ms(o, "idleMs")?,
        cancel_on_abort: field(o, "cancelOnAbort")?,
    })
}
fn scope(o: &Value, call: CallOptions) -> Reply<Scope> {
    Ok(Scope {
        call,
        org: field(o, "org")?,
    })
}
fn upload(o: &Value, call: CallOptions) -> Reply<UploadOptions> {
    Ok(UploadOptions {
        call,
        content_type: field(o, "contentType")?,
        dest: field(o, "dest")?,
    })
}
fn bytes(v: &Value) -> Reply<Vec<u8>> {
    if let Some(s) = v.as_str() {
        return Ok(s.as_bytes().to_vec());
    }
    if let Some(fill) = v.get("fill") {
        return Ok(vec![parse::<u8>(fill)?; parse::<usize>(&v["size"])?]);
    }
    Ok(STANDARD.decode(text(v, "base64")?)?)
}
fn source(v: &Value) -> Reply<Upload> {
    if let Some(chunks) = v["chunks"].as_array() {
        let mut data = Vec::new();
        for chunk in chunks {
            data.push(Ok(STANDARD
                .decode(chunk.as_str().ok_or("invalid chunk")?)?
                .into()));
        }
        Ok(Upload::Stream(Box::pin(stream::iter(data))))
    } else {
        Ok(bytes(v)?.into())
    }
}
fn files(v: &Value) -> Reply<Vec<File>> {
    if let Some(files) = v.as_array() {
        files
            .iter()
            .map(|f| {
                Ok(File {
                    path: text(f, "path")?.into(),
                    data: bytes(&f["data"])?,
                    mode: field(f, "mode")?,
                })
            })
            .collect()
    } else {
        v.as_object()
            .ok_or("invalid file map")?
            .iter()
            .map(|(path, data)| {
                Ok(File {
                    path: path.clone(),
                    data: bytes(data)?,
                    mode: None,
                })
            })
            .collect()
    }
}
fn encode(data: impl AsRef<[u8]>) -> Value {
    json!({"base64":STANDARD.encode(data)})
}
async fn drain(mut stream: ByteStream) -> Reply<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.try_next().await? {
        bytes.extend_from_slice(&chunk)
    }
    Ok(encode(bytes))
}
#[derive(Debug)]
struct CallbackError;
impl std::fmt::Display for CallbackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("output callback failed")
    }
}
impl std::error::Error for CallbackError {}

async fn output(
    mut stream: ExecStream,
    events: &mut Vec<Value>,
    (fail, hold): (bool, Duration),
) -> Reply<Value> {
    while let Some(event) = stream.next().await {
        match event? {
            ExecEvent::Stdout(data) => events.push(json!({"type":"stdout","data":encode(data)})),
            ExecEvent::Stderr(data) => events.push(json!({"type":"stderr","data":encode(data)})),
            ExecEvent::Finished(r) => {
                return Ok(json!({
                    "exitCode":r.exit_code,"signal":r.signal,"timedOut":r.timed_out,"durationMs":r.duration_ms,
                    "execId":r.exec_id,"key":r.key,"truncated":r.truncated,"stdout":encode(r.stdout),"stderr":encode(r.stderr),
                }));
            }
            _ => return Err("unknown exec event".into()),
        }
        if fail {
            return Err(CallbackError.into());
        }
        if !hold.is_zero() {
            tokio::time::sleep(hold).await;
        }
    }
    Err("exec ended without a result".into())
}
async fn raw(client: &Client, a: &Value, call: CallOptions) -> Reply<Value> {
    let id = text(a, "operation")?;
    let v = &a["input"];
    let mut input = Input {
        path: field(v, "path")?,
        query: field(v, "query")?,
        headers: field(v, "headers")?,
        content_type: field(v, "contentType")?,
        body: None,
    };
    if let Some(body) = v.get("body") {
        input.body = Some(if Client::accepts_binary(id)? {
            match source(body)? {
                Upload::Bytes(b) => Body::Bytes(b),
                Upload::Stream(s) => Body::Stream(s),
                _ => return Err("unknown upload type".into()),
            }
        } else {
            Body::Json(body.clone())
        });
    }
    Ok(match client.call(id, input, call).await? {
        Answer::Json(v) => v,
        Answer::Stream { status, body, .. } => json!({"status":status,"body":drain(body).await?}),
        _ => return Err("unknown answer type".into()),
    })
}

macro_rules! routes {
    (|$c:ident, $a:ident, $o:ident, $call:ident, $events:ident, $taking:ident| $($name:literal => $result:expr),+ $(,)?) => {
        const METHODS: &[&str] = &[$($name),+];

        async fn dispatch(
            method: &str,
            $c: &Client,
            $a: &Value,
            $o: &Value,
            $call: CallOptions,
            $events: &mut Vec<Value>,
            $taking: (bool, Duration),
        ) -> Reply<Value> {
            match method {
                $($name => Ok(serde_json::to_value($result)?),)+
                _ => Err("unknown method".into()),
            }
        }
    }
}

routes! { |c, a, o, call, events, taking|
    "health" => c.health(call).await?,
    "regions" => c.regions(call).await?,
    "me" => c.me(call).await?,
    "usage" => c.usage(UsageOptions { month:field(a, "month")?, call }).await?,
    "setDefaultRegion" => c.set_default_region(a["region"].as_str(), call).await?,
    "call" => raw(c, a, call).await?,
    "sandboxes.create" => c.sandboxes().create(field(a, "spec")?, wait(o, call, events)?).await?,
    "sandboxes.ticket" => c.sandboxes().ticket(text(a, "ticket")?, TicketOptions { wait:field(a, "wait")?, call }).await?,
    "sandboxes.cancelTicket" => c.sandboxes().cancel_ticket(text(a, "ticket")?, call).await?,
    "sandboxes.get" => c.sandboxes().get(text(a, "id")?, call).await?,
    "sandboxes.list" => c.sandboxes().list(list(o, call)?).await?,
    "sandboxes.iterate" => c.sandboxes().iterate(list(o, call)?).try_collect::<Vec<_>>().await?,
    "sandboxes.stats" => c.sandboxes().stats(call).await?,
    "sandboxes.update" => c.sandboxes().update(text(a, "id")?, parse(&a["change"])?, call).await?,
    "sandboxes.resolve" => c.sandboxes().resolve(text(a, "id")?, call).await?,
    "sandboxes.setNetwork" => c.sandboxes().set_network(text(a, "id")?, parse(&a["change"])?, call).await?,
    "sandboxes.delete" => c.sandboxes().delete(text(a, "id")?, call).await?,
    "sandboxes.waitUntilRunning" => c.sandboxes().wait_until_running(parse::<SandboxRef>(&a["sandbox"])?, wait(o, call, events)?).await?,
    "snapshots.create" => c.snapshots().create(text(a, "sandbox")?, field(a, "request")?, wait(o, call, events)?).await?,
    "snapshots.get" => c.snapshots().get(text(a, "id")?, call).await?,
    "snapshots.list" => c.snapshots().list(list(o, call)?).await?,
    "snapshots.iterate" => c.snapshots().iterate(list(o, call)?).try_collect::<Vec<_>>().await?,
    "snapshots.delete" => c.snapshots().delete(text(a, "id")?, call).await?,
    "snapshots.restore" => c.snapshots().restore(text(a, "snapshot")?, field(a, "spec")?, wait(o, call, events)?).await?,
    "exec.run" => output(c.exec().run_stream(text(a, "sandbox")?, parse(&a["request"])?, exec(o, call)?), events, taking).await?,
    "exec.attach" => output(c.exec().attach_stream(text(a, "sandbox")?, text(a, "execId")?, exec(o, call)?), events, taking).await?,
    "exec.cancel" => c.exec().cancel(text(a, "sandbox")?, text(a, "execId")?, call).await?,
    "files.upload" => c.files().upload(text(a, "sandbox")?, files(&a["files"])?, upload(o, call)?).await?,
    "files.uploadTar" => c.files().upload_tar(text(a, "sandbox")?, source(&a["archive"])?, upload(o, call)?).await?,
    "files.downloadTar" => drain(c.files().download_tar(text(a, "sandbox")?, &parse::<Vec<_>>(&a["paths"])?, call).await?).await?,
    "files.download" => c.files().download(text(a, "sandbox")?, &parse::<Vec<_>>(&a["paths"])?, call).await?.into_iter().map(|e|json!({
        "name":e.name,"type":e.kind,"mode":e.mode,"size":e.size,"mtime":e.mtime,"linkname":e.linkname,"data":encode(e.data)
    })).collect::<Vec<_>>(),
    "files.read" => encode(c.files().read(text(a, "sandbox")?, text(a, "path")?, call).await?),
    "ports.expose" => c.ports().expose(text(a, "sandbox")?, ExposePortRequest{port:parse(&a["port"])?, name:field(o, "name")?, public:field(o, "public")?, trusted:field(o, "trusted")?}, call).await?,
    "ports.list" => c.ports().list(text(a, "sandbox")?, call).await?,
    "ports.held" => c.ports().held(call).await?,
    "ports.unexpose" => c.ports().unexpose(text(a, "sandbox")?, text(a, "label")?, call).await?,
    "ports.release" => c.ports().release(text(a, "label")?, call).await?,
    "ports.login" => c.ports().login(text(a, "sandbox")?, text(a, "label")?, call).await?,
    "storage.audit" => c.storage().audit(AuditOptions { limit:field(o, "limit")?, call }).await?,
    "storage.buckets.list" => c.storage().buckets().list(call).await?,
    "storage.buckets.create" => c.storage().buckets().create(text(a, "name")?, CreateBucketOptions { region:field(o, "region")?, call }).await?,
    "storage.buckets.get" => c.storage().buckets().get(text(a, "name")?, call).await?,
    "storage.buckets.delete" => c.storage().buckets().delete(text(a, "name")?, DeleteBucketOptions { force:field(o, "force")?, call }).await?,
    "storage.buckets.cors" => c.storage().buckets().cors(text(a, "name")?, call).await?,
    "storage.buckets.setCors" => c.storage().buckets().set_cors(text(a, "name")?, parse(&a["origins"])?, call).await?,
    "storage.buckets.clearCors" => c.storage().buckets().clear_cors(text(a, "name")?, call).await?,
    "storage.objects.list" => c.storage().objects().list(text(a, "bucket")?, objects(o, call)?).await?,
    "storage.objects.iterate" => c.storage().objects().iterate(text(a, "bucket")?, objects(o, call)?).try_collect::<Vec<_>>().await?,
    "storage.objects.get" => encode(c.storage().objects().get(text(a, "bucket")?, text(a, "key")?, call).await?),
    "storage.objects.getStream" => drain(c.storage().objects().get_stream(text(a, "bucket")?, text(a, "key")?, call).await?).await?,
    "storage.objects.head" => c.storage().objects().head(text(a, "bucket")?, text(a, "key")?, call).await?,
    "storage.objects.put" => c.storage().objects().put(text(a, "bucket")?, text(a, "key")?, source(&a["data"])?, upload(o, call)?).await?,
    "storage.objects.delete" => c.storage().objects().delete(text(a, "bucket")?, text(a, "key")?, call).await?,
    "storage.objects.presign" => c.storage().objects().presign(text(a, "bucket")?, parse(&a["request"])?, call).await?,
    "storage.keys.list" => c.storage().keys().list(call).await?,
    "storage.keys.create" => c.storage().keys().create(parse(&a["request"])?, call).await?,
    "storage.keys.revoke" => c.storage().keys().revoke(text(a, "id")?, call).await?,
    "domains.create" => c.domains().create(CreateDomainRequest{hostname:parse(&a["hostname"])?, label:field(&a["target"], "label")?, page:field(&a["target"], "page")?, dcv:field(o, "dcv")?}, call).await?,
    "domains.list" => c.domains().list(call).await?,
    "domains.get" => c.domains().get(text(a, "hostname")?, call).await?,
    "domains.delete" => c.domains().delete(text(a, "hostname")?, call).await?,
    "pages.publish" => c.pages().publish(parse(&a["request"])?, call).await?,
    "pages.list" => c.pages().list(call).await?,
    "pages.get" => c.pages().get(text(a, "name")?, call).await?,
    "pages.delete" => c.pages().delete(text(a, "name")?, call).await?,
    "pages.login" => c.pages().login(text(a, "name")?, call).await?,
    "tokens.list" => c.tokens().list(scope(o, call)?).await?,
    "tokens.create" => c.tokens().create(parse(&a["request"])?, scope(o, call)?).await?,
    "tokens.delete" => c.tokens().delete(text(a, "id")?, scope(o, call)?).await?,
    "networks.list" => c.networks().list(call).await?,
    "networks.create" => c.networks().create(parse(&a["request"])?, call).await?,
    "networks.get" => c.networks().get(text(a, "id")?, call).await?,
    "networks.delete" => c.networks().delete(text(a, "id")?, call).await?,
    "secrets.list" => c.secrets().list(call).await?,
    "secrets.get" => c.secrets().get(text(a, "id")?, call).await?,
    "secrets.create" => c.secrets().create(parse(&a["request"])?, call).await?,
    "secrets.rotate" => c.secrets().rotate(text(a, "id")?, parse(&a["request"])?, call).await?,
    "secrets.delete" => c.secrets().delete(text(a, "id")?, call).await?,
    "secrets.createBinding" => c.secrets().create_binding(text(a, "id")?, parse(&a["request"])?, call).await?,
    "secrets.updateBinding" => c.secrets().update_binding(text(a, "id")?, text(a, "binding")?, parse(&a["change"])?, call).await?,
    "secrets.deleteBinding" => c.secrets().delete_binding(text(a, "id")?, text(a, "binding")?, call).await?,
    "secrets.createDelivery" => c.secrets().create_delivery(text(a, "id")?, parse(&a["request"])?, call).await?,
    "secrets.updateDelivery" => c.secrets().update_delivery(text(a, "id")?, text(a, "delivery")?, parse(&a["change"])?, call).await?,
    "secrets.deleteDelivery" => c.secrets().delete_delivery(text(a, "id")?, text(a, "delivery")?, call).await?,
}

async fn invoke(input: &Value) -> Reply<Value> {
    let now = Instant::now();
    let o = &input["options"];
    let cancel = CancellationToken::new();
    let call = CallOptions {
        timeout: ms(o, "timeoutMs")?,
        deadline: field::<Option<i64>>(o, "deadlineMs")?
            .map(|d| {
                now.checked_add(Duration::from_millis(d.max(0) as u64))
                    .ok_or("deadlineMs out of range")
            })
            .transpose()?,
        cancel: cancel.clone(),
        headers: field(o, "headers")?,
        retry: retry(&o["retry"])?,
    };
    let mut events = Vec::new();
    let mut reply = json!({});
    let result = async {
        let client = client(&input["client"])?;
        if input["inspect"] == true {
            reply["inspection"] = format!("{client:?}").into();
        }
        let timer = ms(o, "cancelAfterMs")?.map(|duration| {
            if duration.is_zero() {
                cancel.cancel()
            }
            tokio::spawn(async move {
                tokio::time::sleep_until(now + duration).await;
                cancel.cancel()
            })
        });
        let result = dispatch(
            text(input, "method")?,
            &client,
            &input["args"],
            o,
            call,
            &mut events,
            (
                input["failOutput"] == true,
                ms(input, "outputDelayMs")?.unwrap_or_default(),
            ),
        )
        .await;
        if let Some(timer) = timer {
            timer.abort()
        }
        result
    }
    .await;
    match result {
        Ok(value) => reply["result"] = value,
        Err(err) if err.is::<CallbackError>() => {
            reply["error"] = json!({
                "code":"callback_error", "class":"invalid", "status":0, "retryable":false,
                "retryAfterMs":null, "operation":null, "message":err.to_string()
            });
        }
        Err(err) => reply["error"] = serde_json::to_value(err.downcast::<Error>()?)?,
    }
    reply["events"] = events.into();
    Ok(reply)
}

/// several threads, so a cleanup in the background goes on while this one waits for the next line
#[tokio::main]
async fn main() -> Reply<()> {
    for line in io::stdin().lock().lines() {
        let input: Value = serde_json::from_str(&line?)?;
        let reply = match text(&input, "op")? {
            "describe" => describe(),
            "call" => invoke(&input).await?,
            "shutdown" => json!({"ok":true}),
            _ => return Err("unknown request".into()),
        };
        println!("{reply}");
        io::stdout().flush()?;
        if input["op"] == "shutdown" {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn malformed_timing_and_retry_options_fail_adapter_parsing() {
        for options in [
            json!({"timeoutMs":"fast"}),
            json!({"deadlineMs":1.5}),
            json!({"cancelAfterMs":-1}),
            json!({"retry":"never"}),
            json!({"retry":true}),
            json!({"retry":[]}),
            json!({"retry":{"baseDelayMs":-1}}),
        ] {
            let request = json!({
                "client":{"baseUrl":"https://example.org"},
                "method":"call","args":{"operation":"unknown","input":{}},"options":options
            });
            assert!(invoke(&request).await.is_err(), "{options}");
        }
    }

    #[tokio::test]
    async fn malformed_arguments_are_adapter_failures() {
        let request = json!({
            "client":{"baseUrl":"https://example.org"},
            "method":"storage.buckets.delete","args":{"name":"b"},"options":{"force":"yes"}
        });
        let error = invoke(&request).await.unwrap_err();
        assert!(error.is::<serde_json::Error>());
    }
}
