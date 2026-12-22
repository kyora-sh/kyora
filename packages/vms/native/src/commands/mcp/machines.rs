//! VMs: creating them, running commands in them, and moving files

use super::files::{local, project_files};
use super::tail::Tail;
use super::tools::{Answer, Args, Context, input, lifetime, refuse};
use crate::commands::vms::exec::{WORK, remote_path};
use crate::commands::vms::options::{egress_allow, locked_image, preset};
use crate::commands::vms::stream::{self, Command, Deadline, Options, Stream};
use crate::commands::vms::transfer::{self, Check, PullOptions, Pulled, UploadOptions};
use crate::core::names::{id_of, resolve_target, valid_name};
use crate::core::output::{Error, Result, note};
use crate::core::sandboxes::{CreateOptions, Spec};
use crate::core::units::{disk_gb, memory_mb};
use kyora_switch::json::object;
use serde_json::{Map, Value, json};
use std::cell::Cell;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// how long an upload or a download may take
pub const TRANSFER: Duration = Duration::from_secs(30 * 60);

/// creates sent and not answered yet
static CREATING: AtomicUsize = AtomicUsize::new(0);

pub fn creates_in_flight() -> usize {
    CREATING.load(Ordering::Relaxed)
}

fn spec(args: &Args, context: &Context) -> Answer<Spec> {
    let mut spec = Spec::new();
    let mut set = |name: &str, value: Value| spec.insert(name.into(), value);
    if let Some(name) = args.text("name") {
        set("name", input(valid_name(name))?.into());
    }
    if let Some((vcpus, memory)) = args.text("size").and_then(preset) {
        set("vcpus", vcpus.into());
        set("memoryMb", memory.into());
    }
    if args.has("cpus") {
        set("vcpus", args.value("cpus"));
    }
    if let Some(memory) = args.text("memory") {
        set("memoryMb", input(memory_mb(memory))?.into());
    }
    if let Some(disk) = args.text("disk") {
        set("diskGb", input(disk_gb(disk))?.into());
    }
    let network = args.text("network");
    if let Some(network) = network {
        set("network", network.into());
    }
    if args.has("allow") {
        if network == Some("open") {
            return refuse("allow goes with network none or registries");
        }
        let hosts: Vec<String> = args.texts("allow").into_iter().map(str::to_owned).collect();
        set("egressAllow", input(egress_allow(&hosts))?);
    }
    if let Some(region) = args.text("region") {
        set("region", region.into());
    }
    for (name, field) in [("ttl", "ttlSeconds"), ("idle", "idleSeconds")] {
        if let Some(time) = args.text(name) {
            set(field, input(lifetime(time, name))?.into());
        }
    }
    if let Some(image) = args.text("image") {
        set("image", input(locked_image(image, &context.cwd))?.into());
    }
    if args.is_on("no_share") {
        set("shareable", false.into());
    }
    Ok(spec)
}

fn command(args: &Args) -> Answer<Command> {
    let cwd = args.text("cwd").map_or(Ok(WORK.into()), remote_path);
    Ok(Command {
        cmd: ["sh", "-c", args.required("command")]
            .map(Into::into)
            .into(),
        cwd: Some(input(cwd)?),
        env: args.value("env").as_object().cloned(),
        timeout_seconds: Some(args.whole("timeout_seconds").unwrap_or(600)),
        stdin: args.text("stdin").map(str::to_owned),
        ..Command::default()
    })
}

/// A create that counts as in flight until it is answered. A cancel ends its wait in line, but not the create itself, whose VM would be
/// lost.
async fn create_vm(args: &Args, context: &Context, spec: &Spec) -> Result<Value> {
    CREATING.fetch_add(1, Ordering::Relaxed);
    let options = CreateOptions {
        wait: args.whole("wait_seconds").unwrap_or(300),
        cancel: Some(&context.cancel),
        on_queued: None,
    };
    let sandbox = context.api.create(spec, &options).await;
    CREATING.fetch_sub(1, Ordering::Relaxed);
    sandbox
}

async fn destroy(context: &Context, id: &str) {
    if let Err(error) = context.api.destroy(id).await {
        note(format_args!("could not destroy {id}: {error}"));
    }
}

pub async fn create(args: &Args, context: &Context) -> Answer {
    let spec = spec(args, context)?;
    context.go_on()?;
    let sandbox = create_vm(args, context, &spec).await?;
    if context.cancel.is_cancelled() {
        destroy(context, id_of(&sandbox)).await;
        context.go_on()?;
    }
    Ok(sandbox)
}

/// a command run to its end or its timeout, with what it printed kept to a tail of each stream
async fn execute(
    args: &Args,
    context: &Context,
    id: &str,
    command: Command,
) -> Result<Map<String, Value>> {
    let limit = args.whole("output_limit").unwrap_or(20_000) as usize;
    let (mut stdout, mut stderr) = (Tail::new(limit), Tail::new(limit));
    let mut output = |stream, data: &[u8]| match stream {
        Stream::Stdout => stdout.push(data),
        Stream::Stderr => stderr.push(data),
    };
    let started = Instant::now();
    let options = Options {
        cancel: Some(&context.cancel),
        deadline: Deadline::of(&command),
        output: Some(&mut output),
        ..Options::default()
    };
    let outcome = stream::run(&context.api, id, command, options).await?;
    let truncated = [&stdout, &stderr].map(Tail::is_truncated);
    let [is_stdout_cut, is_stderr_cut] = truncated;
    Ok(object([
        ("exit_code", Some(outcome.code.into())),
        ("timed_out", (outcome.code == 124).then_some(true.into())),
        ("error", outcome.error.map(Value::from)),
        (
            "duration_ms",
            Some((started.elapsed().as_millis() as u64).into()),
        ),
        ("stdout", Some(stdout.text().into())),
        ("stderr", Some(stderr.text().into())),
        ("stdout_bytes", Some(stdout.total().into())),
        ("stderr_bytes", Some(stderr.total().into())),
        (
            "truncated",
            truncated
                .contains(&true)
                .then(|| json!({ "stdout": is_stdout_cut, "stderr": is_stderr_cut })),
        ),
    ]))
}

pub async fn exec(args: &Args, context: &Context) -> Answer {
    let command = command(args)?;
    let id = resolve_target(&context.api, args.required("sandbox")).await?;
    context.go_on()?;
    let done = execute(args, context, &id, command).await?;
    let mut answer = object([("sandbox", Some(id.into()))]);
    answer.extend(done);
    Ok(answer.into())
}

/// the first of a list that may be long, and how many are left out
fn sample(paths: Vec<String>) -> Value {
    const SHOWN: usize = 20;
    let rest = paths.len().saturating_sub(SHOWN);
    let more = (rest > 0).then(|| format!("… and {rest} more"));
    paths.into_iter().take(SHOWN).chain(more).collect()
}

fn pulled(pulled: Pulled, to: &Path) -> Value {
    let some = |paths: Vec<String>| (!paths.is_empty()).then(|| sample(paths));
    let answer = object([
        ("path", Some(pulled.path.into())),
        ("to", Some(to.to_string_lossy().into())),
        ("entries", Some(pulled.entries.into())),
        ("bytes", Some(pulled.received.into())),
        ("written", Some(sample(pulled.written))),
        ("refused", some(pulled.refused)),
        ("failed", some(pulled.failed)),
    ]);
    answer.into()
}

/// downloads each path; one that fails says so and does not stop the rest
async fn pull_all(context: &Context, id: &str, paths: &[String], to: &Path) -> Result<Vec<Value>> {
    let (cwd, target) = (context.cwd.clone(), to.to_string_lossy().into_owned());
    let check: Check = Arc::new(move || {
        local(&cwd, &target)
            .map(drop)
            .map_err(|refusal| Error::failed(refusal.to_string()))
    });
    let pulls = async |cancel: CancellationToken| {
        let mut answers = Vec::new();
        for path in paths {
            let options = PullOptions {
                cancel: Some(&cancel),
                retry: None,
                check: Some(check.clone()),
            };
            answers.push(
                match transfer::pull(&context.api, id, path, to, &options).await {
                    Ok(done) => pulled(done, to),
                    Err(error) if cancel.is_cancelled() => return Err(error),
                    Err(error) => json!({ "path": path, "error": error.to_string() }),
                },
            );
        }
        Ok(answers)
    };
    context.within(TRANSFER, pulls).await
}

fn remote_paths(paths: &[&str]) -> Answer<Vec<String>> {
    input(paths.iter().map(|path| remote_path(path)).collect())
}

pub async fn run(args: &Args, context: &Context) -> Answer {
    let dir = local(&context.cwd, args.text("dir").unwrap_or("."))?;
    let spec = spec(args, context)?;
    let command = command(args)?;
    let outs = remote_paths(&args.texts("out"))?;
    let to = match args.text("to") {
        Some(to) if !outs.is_empty() => local(&context.cwd, to)?,
        _ => dir.clone(),
    };
    let use_git = args.value("git") != false;
    let listing = project_files(context, &dir, use_git).await?;
    context.go_on()?;
    let sandbox = create_vm(args, context, &spec).await?;
    let id = id_of(&sandbox);

    let steps = async {
        let push = async |cancel: CancellationToken| {
            let options = UploadOptions::default();
            let cancel = Some(&cancel);
            transfer::push(&context.api, id, &listing, WORK, &options, cancel, None).await
        };
        let pushed = context.within(TRANSFER, push).await?;
        let done = execute(args, context, id, command).await?;
        let downloads = if outs.is_empty() {
            None
        } else {
            Some(pull_all(context, id, &outs, &to).await?)
        };
        let known = |name: &str| sandbox.get(name).cloned();
        let vm = object([
            ("id", Some(id.into())),
            ("name", known("name")),
            ("region", known("region")),
        ]);
        let entries = pushed.entries.unwrap_or(listing.len() as u64);
        let mut answer = object([
            ("sandbox", Some(vm.into())),
            ("kept", Some(args.is_on("keep").into())),
            (
                "upload",
                Some(json!({ "entries": entries, "bytes": pushed.sent })),
            ),
        ]);
        answer.extend(done);
        answer.extend(object([("downloads", downloads.map(Value::from))]));
        Ok(Value::from(answer))
    };
    // a cancel destroys the VM at once, not after the transfer in flight has cleaned up after itself
    let (ended, is_destroyed) = (CancellationToken::new(), Cell::new(false));
    let destroy_early = async {
        tokio::select! {
            biased;
            () = context.cancel.cancelled() => {
                is_destroyed.set(true);
                destroy(context, id).await;
            }
            () = ended.cancelled() => {}
        }
    };
    let steps = async {
        let done: Result<Value> = steps.await;
        ended.cancel();
        done
    };
    let (done, ()) = tokio::join!(steps, destroy_early);
    let is_kept = done.is_ok() && args.is_on("keep");
    if !is_kept && !is_destroyed.get() {
        destroy(context, id).await;
    }
    Ok(done?)
}

pub async fn push(args: &Args, context: &Context) -> Answer {
    let dest = input(remote_path(args.text("dest").unwrap_or(WORK)))?;
    let id = resolve_target(&context.api, args.required("sandbox")).await?;
    context.go_on()?;
    let dir = local(&context.cwd, args.text("dir").unwrap_or("."))?;
    let use_git = args.value("git") != false;
    let listing = project_files(context, &dir, use_git).await?;
    let push = async |cancel: CancellationToken| {
        let options = UploadOptions::default();
        let cancel = Some(&cancel);
        transfer::push(&context.api, &id, &listing, &dest, &options, cancel, None).await
    };
    let pushed = context.within(TRANSFER, push).await?;
    let entries = pushed.entries.unwrap_or(listing.len() as u64);
    let warnings = pushed.warnings;
    let answer = object([
        ("sandbox", Some(id.as_str().into())),
        ("dest", Some(dest.as_str().into())),
        ("entries", Some(entries.into())),
        ("bytes", Some(pushed.sent.into())),
        ("raw_bytes", Some(listing.bytes.into())),
        (
            "duration_ms",
            Some((pushed.duration.as_millis() as u64).into()),
        ),
        ("warnings", (!warnings.is_empty()).then(|| sample(warnings))),
    ]);
    Ok(answer.into())
}

pub async fn pull(args: &Args, context: &Context) -> Answer {
    let paths = remote_paths(&args.texts("paths"))?;
    let id = resolve_target(&context.api, args.required("sandbox")).await?;
    context.go_on()?;
    let to = local(&context.cwd, args.text("to").unwrap_or("."))?;
    let downloads = pull_all(context, &id, &paths, &to).await?;
    Ok(json!({ "sandbox": id, "downloads": downloads }))
}
