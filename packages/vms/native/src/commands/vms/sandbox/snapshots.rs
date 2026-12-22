use super::{filled, shown, text};
use crate::commands::vms::options::{sandbox_spec, wait_seconds};
use crate::commands::vms::{Ctx, usage};
use crate::core::client::{Api, ApiError, LONG, SHORT, encode, pause, sandbox_path};
use crate::core::interrupt::Interrupt;
use crate::core::names::{id_of, resolve_target};
use crate::core::output::{Error, Result, note, print_json, println, table};
use crate::core::sandboxes::{CreateOptions, Spec, describe, queue_notes, region_note};
use crate::core::units::{
    env_ms, format_bytes, format_ms, now_ms, parse_seconds, parse_time, relative_time,
};
use reqwest::Method;
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// how long a snapshot or a restore is waited on: as long as the server gives its own work on it
const POLL_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// that many failed polls in a row end the wait
const POLL_RETRIES: u32 = 20;
/// a busy server's Retry-After is waited out up to this long per poll
const POLL_MAX_RETRY_AFTER: Duration = Duration::from_secs(30);
const DAY: u64 = 86_400;

const CREATE_FLAGS: &[&str] = &["full", "name", "ttl", "no-wait"];
const RESTORE_FLAGS: &[&str] = &[
    "no-share",
    "size",
    "network",
    "allow",
    "cpus",
    "allocated-cpus",
    "cpu-limit",
    "max-memory",
    "autoscale",
    "memory",
    "disk",
    "ttl",
    "idle",
    "display",
    "region",
    "strict",
    "wait",
    "no-wait",
    "name",
    "no-resume",
];

/// snapshot, snapshots and restore
pub async fn snapshot(ctx: &Ctx) -> Result<i32> {
    let words: Vec<&str> = ctx.positionals.iter().map(String::as_str).collect();
    let plural = ctx.verb == "snapshots";
    if ctx.verb == "restore" {
        return restore(ctx, &words).await;
    }
    let Some((first, rest)) = words.split_first() else {
        if plural {
            return list(ctx).await;
        }
        return Err(usage(
            "usage: kyora vms snapshot <sandbox> [--full] [--name NAME] [--ttl 7d] [--no-wait] [--json], or kyora vms snapshot ls | show <snapshot> | rm <snapshot>...",
        ));
    };
    match *first {
        "restore" => restore(ctx, rest).await,
        "create" if rest.len() > 1 => Err(usage(
            "usage: kyora vms snapshot create <sandbox> [--full] [--name NAME] [--ttl 7d] [--no-wait] [--json]",
        )),
        "create" => create(ctx, rest.first().copied()).await,
        "ls" | "list" if !rest.is_empty() => Err(usage("usage: kyora vms snapshot ls [--json]")),
        "ls" | "list" => list(ctx).await,
        "show" => show(ctx, rest).await,
        "rm" | "delete" => remove(ctx, rest).await,
        _ if plural => Err(usage(format!(
            "unknown snapshot command \"{first}\"; run `kyora vms --help`"
        ))),
        _ if !rest.is_empty() => Err(usage(
            "usage: kyora vms snapshot <sandbox> [--full] [--name NAME] [--ttl 7d] [--no-wait] [--json]",
        )),
        sandbox => create(ctx, Some(sandbox)).await,
    }
}

fn check_flags(ctx: &Ctx, allowed: &[&str], label: &str) -> Result<()> {
    let refused = ctx
        .values
        .names()
        .find(|name| *name != "json" && !allowed.contains(name));
    match refused {
        Some(name) => Err(usage(format!("{label} does not take --{name}"))),
        None => Ok(()),
    }
}

async fn snapshots(api: &Api) -> Result<Vec<Value>> {
    api.pages("list snapshots", "/v1/snapshots", "snapshots", &[])
        .await
}

async fn get(api: &Api, id: &str, cancel: Option<&CancellationToken>) -> Result<Value> {
    let path = format!("/v1/snapshots/{}", encode(id));
    let mut request = api
        .request(format!("get snapshot {id}"), Method::GET, path)
        .timeout(SHORT);
    if let Some(cancel) = cancel {
        request = request.cancel(cancel);
    }
    request.json().await
}

/// a snapshot's id from its id or name; `listed` keeps the one listing that however many names need
async fn resolve(api: &Api, listed: &mut Option<Vec<Value>>, given: &str) -> Result<String> {
    if given.starts_with("snap_") {
        return Ok(given.to_owned());
    }
    if listed.is_none() {
        *listed = Some(snapshots(api).await?);
    }
    let named: Vec<&Value> = listed
        .iter()
        .flatten()
        .filter(|snapshot| snapshot["name"] == given)
        .collect();
    // a name used again after a failed snapshot means the one that worked
    let ready = |snapshot: &&&Value| named.len() == 1 || snapshot["status"] == "ready";
    let matches: Vec<&&Value> = named.iter().filter(ready).collect();
    if let [only] = matches[..] {
        return Ok(id_of(only).to_owned());
    }
    if named.is_empty() {
        return Err(usage(format!("no snapshot named {given}")));
    }
    let ids: Vec<&str> = named.iter().map(|snapshot| id_of(snapshot)).collect();
    Err(usage(format!(
        "more than one snapshot named {given}: {}",
        ids.join(", ")
    )))
}

/// the first wait between polls; KYORA_VMS_POLL_MS shortens it in tests
fn first_wait() -> Duration {
    env_ms("KYORA_VMS_POLL_MS").unwrap_or(Duration::from_secs(1))
}

/// Asks `next` again, 1 s backing off to 5 s, until `done`: a 404 is `gone`, the deadline `late`. Transient failures and a busy server
/// (429 and 503, after its Retry-After) are asked again, up to POLL_RETRIES in a row.
async fn poll(
    mut current: Value,
    next: impl AsyncFn() -> Result<Value>,
    done: impl Fn(&Value) -> Result<bool>,
    [gone, late]: [ApiError; 2],
    cancel: &CancellationToken,
) -> Result<Value> {
    let deadline = Instant::now() + POLL_TIMEOUT;
    let mut delay = first_wait();
    let mut wait = delay;
    let mut failures = 0;
    while !done(&current)? {
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            pause(wait.min(left), Some(cancel)).await?;
            if Instant::now() >= deadline {
                return Err(late.into());
            }
            delay = (delay * 2).min(Duration::from_secs(5));
            wait = delay;
            let error = match next().await {
                Ok(answer) => {
                    current = answer;
                    break;
                }
                Err(Error::Api(error)) if !error.partial => error,
                Err(error) => return Err(error),
            };
            failures += 1;
            if error.status == 404 {
                return Err(gone.into());
            }
            let passing = error.is_transient() || matches!(error.status, 429 | 503);
            if error.is_final() || !passing || failures > POLL_RETRIES {
                return Err(Error::Api(error));
            }
            let asked = Duration::from_millis(error.retry_after_ms.unwrap_or(0));
            wait = delay.max(asked.min(POLL_MAX_RETRY_AFTER));
        }
        failures = 0;
    }
    Ok(current)
}

/// takes a snapshot, and with `wait` sees it through; `seen` is its id from the moment the server gave one
async fn take(
    api: &Api,
    sandbox: &str,
    body: Value,
    wait: bool,
    seen: &mut Option<String>,
    cancel: &CancellationToken,
) -> Result<Value> {
    if cancel.is_cancelled() {
        return Err(Error::Interrupted);
    }
    // not tied to Ctrl-C: a snapshot taken under an id nobody heard of would hold the sandbox busy
    let snapshot: Value = api
        .request(
            format!("snapshot {sandbox}"),
            Method::POST,
            format!("{}/snapshots", sandbox_path(sandbox)),
        )
        .body_json(body)
        .timeout(LONG)
        .json()
        .await?;
    let id = id_of(&snapshot).to_owned();
    *seen = Some(id.clone());
    if !wait {
        return Ok(snapshot);
    }
    let done = |current: &Value| match current["status"].as_str() {
        Some("failed") => {
            let why = current["error"].as_str().unwrap_or("no reason given");
            let message = format!("snapshot {id} failed: {why}");
            Err(ApiError::new(message, 0, Some("snapshot_failed")).into())
        }
        Some("deleted") => {
            Err(ApiError::new(format!("snapshot {id} was deleted"), 404, Some("not_found")).into())
        }
        status => Ok(status == Some("ready")),
    };
    let ends = [
        ApiError::new(format!("snapshot {id} not found"), 404, Some("not_found")),
        ApiError::new(
            format!("snapshot {id} timed out; it may still finish (kyora vms snapshot show {id})"),
            0,
            Some("snapshot_timeout"),
        ),
    ];
    let next = async || get(api, &id, Some(cancel)).await;
    poll(snapshot, next, done, ends, cancel).await
}

/// a snapshot's lifetime, which the server counts in days
fn ttl_days(ttl: &str) -> Result<u64> {
    let seconds = parse_seconds(ttl, "--ttl").map_err(|error| usage(error.to_string()))?;
    if seconds % DAY != 0 {
        return Err(usage(
            "--ttl for a snapshot must be a whole number of days, e.g. 7d",
        ));
    }
    Ok(seconds / DAY)
}

fn size(snapshot: &Value, unknown: &str) -> String {
    snapshot["bytes"]
        .as_f64()
        .map_or_else(|| unknown.to_owned(), |bytes| format_bytes(bytes as u64))
}

async fn create(ctx: &Ctx, sandbox: Option<&str>) -> Result<i32> {
    check_flags(ctx, CREATE_FLAGS, "snapshot")?;
    let sandbox = filled(sandbox).ok_or_else(|| {
        usage("usage: kyora vms snapshot <sandbox> [--full] [--name NAME] [--ttl 7d] [--no-wait] [--json]")
    })?;
    let wait = !ctx.values.has("no-wait");
    let mut body = Map::new();
    if ctx.values.has("full") {
        body.insert("kind".into(), "full".into());
    }
    if let Some(name) = ctx.values.text("name") {
        body.insert("name".into(), name.into());
    }
    if let Some(ttl) = ctx.values.text("ttl") {
        body.insert("ttlDays".into(), ttl_days(ttl)?.into());
    }
    let sandbox = resolve_target(&ctx.api, sandbox).await?;
    let interrupt = Interrupt::new();
    let mut seen = None;
    let taken = take(
        &ctx.api,
        &sandbox,
        body.into(),
        wait,
        &mut seen,
        interrupt.token(),
    )
    .await;
    if let Some(code) = interrupt.code() {
        note(match seen {
            Some(id) => format!(
                "stopped waiting; snapshot {id} continues server side (kyora vms snapshot show {id})"
            ),
            None => "stopped before the snapshot was asked for; nothing was taken".into(),
        });
        return Ok(code);
    }
    let snapshot = taken?;
    if ctx.json {
        print_json(&snapshot);
        return Ok(0);
    }
    let id = id_of(&snapshot);
    println(id);
    if wait {
        let name = text(&snapshot, "name").map_or_else(String::new, |name| format!("{name} · "));
        note(format_args!(
            "{name}{id} · {} · {} · expires {}",
            shown(&snapshot, "kind"),
            size(&snapshot, "size unknown"),
            relative_time(snapshot["expiresAt"].as_str())
        ));
    } else {
        note(format_args!(
            "snapshot {id} is being taken (kyora vms snapshot show {id})"
        ));
    }
    Ok(0)
}

async fn list(ctx: &Ctx) -> Result<i32> {
    check_flags(ctx, &[], "snapshot ls")?;
    let snapshots = snapshots(&ctx.api).await?;
    if ctx.json {
        print_json(&json!({ "snapshots": snapshots }));
        return Ok(0);
    }
    if snapshots.is_empty() {
        println("no snapshots");
        return Ok(0);
    }
    let titles = [
        "ID", "NAME", "KIND", "STATUS", "SANDBOX", "SIZE", "AGE", "EXPIRES",
    ];
    let mut cells = vec![titles.map(str::to_owned).to_vec()];
    for snapshot in &snapshots {
        let age = snapshot["createdAt"]
            .as_str()
            .and_then(parse_time)
            .map_or_else(|| "-".into(), |at| format_ms((now_ms() - at).max(0) as f64));
        cells.push(vec![
            shown(snapshot, "id"),
            snapshot["name"].as_str().unwrap_or("-").to_owned(),
            shown(snapshot, "kind"),
            shown(snapshot, "status"),
            shown(snapshot, "sandbox"),
            size(snapshot, "-"),
            age,
            relative_time(snapshot["expiresAt"].as_str()),
        ]);
    }
    table(&cells);
    Ok(0)
}

async fn show(ctx: &Ctx, given: &[&str]) -> Result<i32> {
    check_flags(ctx, &[], "snapshot show")?;
    let [given] = given[..] else {
        return Err(usage("usage: kyora vms snapshot show <snapshot> [--json]"));
    };
    let given = filled(Some(given))
        .ok_or_else(|| usage("usage: kyora vms snapshot show <snapshot> [--json]"))?;
    let id = resolve(&ctx.api, &mut None, given).await?;
    let snapshot = get(&ctx.api, &id, None).await?;
    if ctx.json {
        print_json(&snapshot);
        return Ok(0);
    }
    let or_dash = |name: &str| snapshot[name].as_str().unwrap_or("-").to_owned();
    for (label, value) in [
        ("id", shown(&snapshot, "id")),
        ("name", or_dash("name")),
        ("kind", shown(&snapshot, "kind")),
        ("status", shown(&snapshot, "status")),
        ("sandbox", shown(&snapshot, "sandbox")),
        ("size", size(&snapshot, "-")),
        ("image", or_dash("image")),
        ("resumable", shown(&snapshot, "resumable")),
        ("created", shown(&snapshot, "createdAt")),
        ("ready", or_dash("readyAt")),
        ("expires", shown(&snapshot, "expiresAt")),
    ] {
        println(format_args!("{label}: {value}"));
    }
    if let Some(error) = text(&snapshot, "error") {
        println(format_args!("error: {error}"));
    }
    Ok(0)
}

/// Every name resolves before anything is deleted, so a bad one fails the command with nothing done. One refusal, such as of a snapshot
/// still being taken, doesn't stop the others.
async fn remove(ctx: &Ctx, given: &[&str]) -> Result<i32> {
    check_flags(ctx, &[], "snapshot rm")?;
    if given.is_empty() {
        return Err(usage("usage: kyora vms snapshot rm <snapshot>... [--json]"));
    }
    let mut listed = None;
    let mut ids: Vec<String> = Vec::new();
    for given in given {
        let id = resolve(&ctx.api, &mut listed, given).await?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let (mut deleted, mut missing, mut failed) = (Vec::new(), Vec::new(), Vec::new());
    for id in ids {
        let answer = ctx
            .api
            .request(
                format!("delete snapshot {id}"),
                Method::DELETE,
                format!("/v1/snapshots/{}", encode(&id)),
            )
            .timeout(SHORT)
            .send()
            .await;
        match answer {
            Ok(_) => {
                if !ctx.json {
                    println(&id);
                }
                deleted.push(id);
            }
            Err(error) if error.status() == Some(404) => {
                note(format_args!("{id}: no such snapshot"));
                missing.push(id);
            }
            Err(error) => {
                note(format_args!("{id}: {error}"));
                failed.push(json!({ "id": id, "error": error.to_string() }));
            }
        }
    }
    let code = i32::from(!missing.is_empty() || !failed.is_empty());
    if ctx.json {
        let mut report = json!({ "deleted": deleted, "missing": missing });
        if !failed.is_empty() {
            report["failed"] = failed.into();
        }
        print_json(&report);
    }
    Ok(code)
}

/// A sandbox booted from a snapshot, once it runs. One that fails to, or is cut off, is destroyed: the caller may never have heard its id.
async fn boot(
    api: &Api,
    snapshot: &str,
    mut spec: Spec,
    wait: u64,
    cancel: &CancellationToken,
) -> Result<Value> {
    spec.insert("fromSnapshot".into(), snapshot.into());
    let on_queued = queue_notes(wait);
    let options = CreateOptions {
        wait,
        cancel: Some(cancel),
        on_queued: Some(&on_queued),
    };
    let sandbox = api.create(&spec, &options).await?;
    let id = id_of(&sandbox).to_owned();
    let into = format!("restore of {snapshot} into {id}");
    let failed = |why: &str| {
        let message = format!("{into} {why}");
        ApiError::new(message, 0, Some("restore_failed"))
    };
    let done = |current: &Value| match current["status"].as_str() {
        Some(status @ ("failed" | "lost" | "destroyed")) => {
            Err(failed(&format!("failed (status {status})")).into())
        }
        status => Ok(status == Some("running")),
    };
    let ends = [
        failed("failed (sandbox not found)"),
        ApiError::new(format!("{into} timed out"), 0, Some("restore_timeout")),
    ];
    let next = async || {
        api.request(format!("get {id}"), Method::GET, sandbox_path(&id))
            .timeout(SHORT)
            .cancel(cancel)
            .json()
            .await
    };
    let running = if cancel.is_cancelled() {
        Err(Error::Interrupted)
    } else {
        poll(sandbox, next, done, ends, cancel).await
    };
    let Err(error) = running else {
        return running;
    };
    let destroyed = api.destroy(&id).await.is_ok();
    let Error::Api(mut error) = error else {
        return Err(error);
    };
    error.message.push_str(&if destroyed {
        format!("; {id} was destroyed")
    } else {
        format!("; destroy {id} yourself (kyora vms rm {id}), it may still start")
    });
    Err(Error::Api(error))
}

async fn restore(ctx: &Ctx, given: &[&str]) -> Result<i32> {
    if ctx.values.has("image") {
        return Err(usage(
            "restore boots the snapshot's image; --image does not go with restore",
        ));
    }
    let mut spec = sandbox_spec(&ctx.values, false)?;
    let wait = wait_seconds(&ctx.values)?;
    check_flags(ctx, RESTORE_FLAGS, "restore")?;
    let given = match given {
        [given] if !given.is_empty() => *given,
        _ => {
            return Err(usage(
                "usage: kyora vms restore <snapshot> [create options] [--no-resume] [--json]",
            ));
        }
    };
    let snapshot = resolve(&ctx.api, &mut None, given).await?;
    if ctx.values.has("no-resume") {
        spec.insert("resume".into(), false.into());
    }
    let interrupt = Interrupt::new();
    let booted = boot(&ctx.api, &snapshot, spec, wait, interrupt.token()).await;
    if let Some(code) = interrupt.code() {
        if let Ok(sandbox) = &booted {
            ctx.api.destroy_quietly(id_of(sandbox), None).await;
        }
        return Ok(code);
    }
    let mut sandbox = booted?;
    if ctx.json {
        print_json(&sandbox);
        return Ok(0);
    }
    let id = id_of(&sandbox).to_owned();
    println(&id);
    // the region, never the machine it landed on
    if let Some(sandbox) = sandbox.as_object_mut() {
        sandbox.shift_remove("node");
    }
    let name = text(&sandbox, "name").map_or_else(String::new, |name| format!("{name} · "));
    note(format_args!("{name}{id} {}", describe(&sandbox)));
    region_note(&sandbox);
    Ok(0)
}
