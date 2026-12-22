use super::exec::{WORK, command, remote_path, words};
use super::options::{create_spec, wait_seconds};
use super::stream::{self, Command, Deadline, End, Outcome, timeout_grace};
use super::transfer::history::{self, History, HistoryOptions, grouped};
use super::transfer::{self, Listing, PullOptions, UploadOptions, local, summarize};
use super::{Ctx, usage};
use crate::core::client::{Api, pause};
use crate::core::interrupt::Interrupt;
use crate::core::names::id_of;
use crate::core::net::{NetworkWait, Policy};
use crate::core::output::{Error, FAILED, Result, note};
use crate::core::sandboxes::{CreateOptions, Spec, queue_notes, region_note};
use crate::core::units::{env_ms, format_bytes, format_duration, now_ms, parse_time};
use serde_json::{Map, Value, json};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// a command refused for now is asked again this often at most, all of it within --timeout, or this budget without one
const START_TRIES: u32 = 5;
const START_BUDGET: Duration = Duration::from_secs(5 * 60);
/// the server's idle timeout when none is asked for, and the most it takes, in seconds
const DEFAULT_IDLE: u64 = 1200;
const MAX_IDLE: u64 = 28800;

struct Plan {
    dir: PathBuf,
    /// false for --no-git: the directory is walked even inside a repository
    git: bool,
    history: Option<HistoryOptions>,
    upload: UploadOptions,
    spec: Spec,
    wait: u64,
    command: Command,
    outs: Vec<String>,
    to: PathBuf,
    keep: bool,
    json: bool,
}

impl Plan {
    async fn of(ctx: &Ctx) -> Result<Self> {
        let values = &ctx.values;
        let cmd = words(ctx, &ctx.positionals)?;
        let dir = local(values.text("dir").unwrap_or("."))?;
        let outs = values.list("out").unwrap_or_default();
        let outs: Vec<String> = outs
            .iter()
            .map(|out| remote_path(out))
            .collect::<Result<_>>()?;
        let upload = transfer::upload_options(values)?;
        let history = transfer::history_options(values)?;
        if values.text("os") == Some("windows") {
            check_windows(values.text("cwd"), &outs, history.is_some())?;
        }
        let wait = wait_seconds(values)?;
        let command = command(values, cmd).await?;
        Ok(Self {
            git: !values.has("no-git"),
            history,
            upload,
            spec: create_spec(ctx).await?,
            wait,
            command,
            outs,
            to: values.text("to").map_or_else(|| Ok(dir.clone()), local)?,
            dir,
            keep: values.has("keep"),
            json: ctx.json,
        })
    }

    fn asked_idle(&self) -> Option<u64> {
        self.spec.get("idleSeconds").and_then(Value::as_u64)
    }

    /// the idle timeout a run with --out asks for when nobody chose one. It outlasts the keep: the TTL update after a failed download is
    /// no activity, and the last activity may be a retry window back.
    fn idle_for_outs(&self, policy: Policy) -> Option<u64> {
        let chosen = self.asked_idle().is_some() || self.spec.get("ttlSeconds") == Some(&0.into());
        let idle = keep_seconds() + seconds(policy.local_window);
        (!self.outs.is_empty() && !chosen).then(|| idle.clamp(DEFAULT_IDLE, MAX_IDLE))
    }
}

fn check_windows(cwd: Option<&str>, outs: &[String], history: bool) -> Result<()> {
    let in_work = |path: &str| path == WORK || path.starts_with("/work/");
    for out in outs {
        if !in_work(out) {
            return Err(usage(format!(
                "--out {out}: a Windows sandbox has files under /work only"
            )));
        }
        if out.contains(['\\', ':']) {
            return Err(usage(format!(
                "--out {out}: write it with /, below /work, e.g. target/release/app.exe"
            )));
        }
    }
    if let Some(cwd) = cwd.filter(|cwd| !cwd.is_empty())
        && !in_work(&remote_path(cwd)?)
    {
        return Err(usage(format!(
            "--cwd {cwd}: a Windows sandbox has no /tmp; use a path under /work"
        )));
    }
    if history {
        return Err(usage(
            "--git sets up .git with sh, which a Windows sandbox doesn't have",
        ));
    }
    Ok(())
}

fn seconds(duration: Duration) -> u64 {
    duration.as_nanos().div_ceil(1_000_000_000) as u64
}

/// how long a run keeps a sandbox it could not download from
fn keep_seconds() -> u64 {
    // it is in seconds, which env_ms reads as ms
    env_ms("KYORA_VMS_KEEP_ON_FAILURE_TTL")
        .map_or(3600, |ttl| ttl.as_nanos().div_ceil(1_000_000) as u64)
}

/// how long each step took; None for one that was not reached
#[derive(Default)]
struct Timings {
    create: Option<Duration>,
    queued: Option<Duration>,
    upload: Option<Duration>,
    git: Option<Duration>,
    exec: Option<Duration>,
    download: Option<Duration>,
}

/// the exit code is the remote command's. 125 means kyora itself failed, and a failed download turns a remote success into 125, so a
/// missing artifact is never mistaken for a build. A download that failed, a stream that was lost or a command refused on every try keeps
/// the sandbox for a while; anything else destroys it.
pub async fn run(ctx: &Ctx) -> Result<i32> {
    let plan = Plan::of(ctx).await?;
    let interrupt = Interrupt::new();
    let policy = Policy::from_env(None);
    let mut run = Run {
        api: &ctx.api,
        plan: &plan,
        interrupt: &interrupt,
        policy,
        network: NetworkWait::new(&ctx.api, policy),
        timings: Timings::default(),
        uploaded: (0, 0),
        downloaded: 0,
        sent_at: now_ms(),
        sandbox: Value::Null,
        idle: None,
        history: None,
        unfetched: Vec::new(),
        missing: Vec::new(),
        fetched: Vec::new(),
        ended: String::new(),
        lost: false,
        refused: false,
        gone: None,
        kept: false,
        code: FAILED,
    };
    if let Err(error) = run.steps().await
        && interrupt.code().is_none()
    {
        note(&error);
        if let Some(hint) = run
            .history
            .as_ref()
            .and_then(|history| history.hint(&error))
        {
            note(hint);
        }
        run.code = error.exit_code();
    }
    run.finish().await;
    // a Ctrl-C at any point wins
    run.code = interrupt.code().unwrap_or(run.code);
    run.summarize();
    Ok(run.code)
}

struct Run<'a> {
    api: &'a Api,
    plan: &'a Plan,
    interrupt: &'a Interrupt,
    policy: Policy,
    network: NetworkWait<'a>,
    timings: Timings,
    /// bytes on the wire, and entries
    uploaded: (u64, u64),
    downloaded: u64,
    /// when the create was sent, by the clock that goes on while this computer sleeps
    sent_at: i64,
    /// null until there is one
    sandbox: Value,
    /// the idle timeout the create asked for
    idle: Option<u64>,
    history: Option<History>,
    unfetched: Vec<String>,
    missing: Vec<String>,
    fetched: Vec<String>,
    /// how the command ended, for the line about --out paths it did not write
    ended: String,
    lost: bool,
    /// the command was refused for now on every try: it never ran
    refused: bool,
    /// the server's word that the sandbox ended: nothing left to fetch, keep or destroy
    gone: Option<String>,
    kept: bool,
    code: i32,
}

impl Run<'_> {
    fn id(&self) -> &str {
        id_of(&self.sandbox)
    }

    fn name(&self) -> Option<&str> {
        self.sandbox["name"]
            .as_str()
            .filter(|name| !name.is_empty())
    }

    fn cancel(&self) -> &CancellationToken {
        self.interrupt.token()
    }

    fn check(&self) -> Result<()> {
        if self.cancel().is_cancelled() {
            Err(Error::Interrupted)
        } else {
            Ok(())
        }
    }

    async fn steps(&mut self) -> Result<()> {
        let plan = self.plan;
        let mut listing = transfer::list_files(&plan.dir, plan.git).await?;
        self.check()?;
        if plan.spec.get("os") == Some(&"windows".into())
            && let Some(fault) = listing.windows_fault()
        {
            return Err(Error::failed(fault));
        }
        // before the sandbox: history that cannot go up stops the run with nothing created
        let started = Instant::now();
        if let Some(options) = &plan.history {
            let prepared =
                history::prepare(&plan.dir, &mut listing, options, Some(self.cancel())).await?;
            self.history = Some(prepared);
        }
        let prepared = started.elapsed();
        self.check()?;
        self.create().await?;
        self.check()?;
        self.upload(&listing, prepared).await?;
        let outcome = self.execute().await?;
        self.fetch(outcome).await
    }

    async fn create(&mut self) -> Result<()> {
        let plan = self.plan;
        let queued: Mutex<Option<(Instant, u64)>> = Mutex::new(None);
        let notes = queue_notes(plan.wait);
        let on_queued = |ticket: &Value| {
            let ahead = ticket["ahead"].as_u64().unwrap_or(0);
            let mut queued = queued.lock().unwrap_or_else(|error| error.into_inner());
            notes(ticket);
            if plan.json && queued.is_none_or(|(_, last)| last != ahead) {
                let mut event = Map::from_iter([("type".to_owned(), "queued".into())]);
                for name in ["ticket", "position", "ahead", "waitUntil"] {
                    if let Some(value) = ticket.get(name) {
                        event.insert(name.into(), value.clone());
                    }
                }
                stream::write_event(&event);
            }
            let since = queued.map_or_else(Instant::now, |(since, _)| since);
            *queued = Some((since, ahead));
        };
        // the create itself is not tied to Ctrl-C; a wait in line for room is, which takes the create out of it
        let options = CreateOptions {
            wait: plan.wait,
            cancel: Some(self.interrupt.token()),
            on_queued: Some(&on_queued),
        };
        self.sent_at = now_ms();
        let started = Instant::now();
        let mut idle = plan.idle_for_outs(self.policy);
        let shorter = DEFAULT_IDLE.max(keep_seconds() + seconds(self.policy.window));
        self.sandbox = loop {
            let mut spec = plan.spec.clone();
            if let Some(idle) = idle {
                spec.insert("idleSeconds".into(), idle.into());
            }
            match self.api.create(&spec, &options).await {
                // an account capped below that gets less, then the server's default
                Err(Error::Api(error))
                    if idle.is_some() && error.status == 403 && error.is("quota_exceeded") =>
                {
                    idle = idle.filter(|idle| *idle > shorter).map(|_| shorter);
                }
                answer => break answer?,
            }
        };
        self.idle = idle.or(plan.asked_idle());
        if let Some(expiry) = self.sandbox["expiresAt"].as_str().and_then(parse_time) {
            let left = Duration::from_millis((expiry - now_ms()).max(0) as u64);
            self.network.limit = Instant::now().checked_add(left);
        }
        self.timings.create = Some(started.elapsed());
        let queued = queued.lock().unwrap_or_else(|error| error.into_inner());
        self.timings.queued = queued.map(|(since, _)| since.elapsed());
        if plan.json {
            let mut event = Map::from_iter([("type".to_owned(), "sandbox".into())]);
            event.extend(self.sandbox.as_object().cloned().unwrap_or_default());
            stream::write_event(&event);
        } else {
            region_note(&self.sandbox);
        }
        Ok(())
    }

    async fn upload(&mut self, listing: &Listing, prepared: Duration) -> Result<()> {
        let plan = self.plan;
        let pushed = transfer::push(
            self.api,
            self.id(),
            listing,
            WORK,
            &plan.upload,
            Some(self.cancel()),
            Some(&self.network),
        )
        .await?;
        let entries = pushed.entries.unwrap_or(listing.len() as u64);
        self.timings.upload = Some(pushed.duration);
        self.uploaded = (pushed.sent, entries);
        if !pushed.warnings.is_empty() {
            note(format_args!("packing: {}", summarize(&pushed.warnings)));
        }
        if plan.json {
            let mut event = json!({
                "type": "upload",
                "bytes": pushed.sent,
                "entries": entries,
                "files": listing.mode.as_str(),
                "durationMs": millis(pushed.duration),
            });
            if let Some(event) = event.as_object_mut() {
                event.extend(pushed.shape());
            }
            stream::write_event(&event);
        }
        if let Some(history) = &self.history {
            let took =
                history::install(self.api, self.id(), history, WORK, Some(self.cancel())).await?;
            let took = prepared + took;
            if plan.json {
                let mut event = Map::from_iter([("type".to_owned(), "git".into())]);
                event.extend(history.event());
                event.insert("durationMs".into(), millis(took).into());
                stream::write_event(&event);
            }
            self.timings.git = Some(took);
        }
        Ok(())
    }

    /// runs the command; one a limiter refuses for now is asked again, since nothing ran
    async fn execute(&mut self) -> Result<Outcome> {
        let started = Instant::now();
        let deadline = Deadline::of(&self.plan.command);
        let waits_end = deadline.map_or(started + START_BUDGET, |deadline| deadline.start_by);
        for attempt in 1.. {
            let options = stream::Options {
                json: self.plan.json,
                cancel: Some(self.cancel()),
                deadline,
                network: Some(&self.network),
                output: None,
            };
            let command = self.plan.command.clone();
            let error = match stream::run(self.api, self.id(), command, options).await {
                Ok(outcome) => {
                    self.timings.exec = Some(started.elapsed());
                    return Ok(outcome);
                }
                Err(error) => error,
            };
            if self.cancel().is_cancelled() {
                return Err(error);
            }
            let told = error.api().filter(|error| error.status > 0);
            let refused =
                told.filter(|told| told.status == 429 && told.is("exec_limit") && !told.is_final());
            if let Some(refusal) = refused {
                let wait = Duration::from_millis(refusal.retry_after_ms.unwrap_or(5_000))
                    .clamp(Duration::from_secs(1), Duration::from_secs(60));
                if attempt < START_TRIES && Instant::now() + wait < waits_end {
                    note(format_args!(
                        "{error}; asking again in {} (try {} of {START_TRIES})",
                        format_duration(wait),
                        attempt + 1
                    ));
                    pause(wait, Some(self.cancel())).await?;
                    if Instant::now() < waits_end {
                        continue;
                    }
                }
                self.refused = true;
                self.timings.exec = Some(started.elapsed());
                return Err(error);
            }
            // this code on every try proves that the command never ran
            let never_ran = told.is_some_and(|told| told.is("exec_not_started"));
            if never_ran || !transfer::is_transient(&error) {
                return Err(error);
            }
            // only the answer may have been lost: --out still runs, and the sandbox stays
            self.timings.exec = Some(started.elapsed());
            return Ok(Outcome {
                code: FAILED,
                error: Some(format!(
                    "no answer to the command in {} ({error}); it may be running there",
                    self.id()
                )),
                end: End::Lost,
            });
        }
        unreachable!("the last attempt returns")
    }

    async fn fetch(&mut self, outcome: Outcome) -> Result<()> {
        self.code = outcome.code;
        if let Some(error) = outcome.error {
            note(error);
        }
        let mut late = None;
        match outcome.end {
            End::Exited(exit) => {
                self.ended = if exit.timed_out() {
                    "the command timed out; ".into()
                } else if self.code == 0 {
                    "the command succeeded (exit 0), but ".into()
                } else if exit.was_killed() {
                    "the command was killed; ".into()
                } else {
                    format!("the command failed (exit {}); ", self.code)
                };
            }
            End::Expired => {
                self.ended = "the command timed out; ".into();
                // the machine may be out of reach: --out gets what the grace allows, no more
                late = Instant::now().checked_add(timeout_grace());
            }
            End::NeverRan => return Ok(()),
            End::Failed => {}
            End::Lost => self.lost = true,
            End::Gone(words) => {
                self.lost = true;
                self.gone = Some(words);
            }
        }
        // one --out that ran out of retries on the network: the rest would only wait out the same window each
        let mut unreachable = false;
        for out in &self.plan.outs {
            let skipped = if self.gone.is_some() {
                Some(("has ended", "sandbox_gone"))
            } else if unreachable {
                self.unfetched.push(out.clone());
                Some(("is out of reach", "not tried, the sandbox is out of reach"))
            } else {
                None
            };
            if let Some((why, error)) = skipped {
                note(format_args!("--out {out}: not tried, {} {why}", self.id()));
                self.say_not_downloaded(out, error);
                continue;
            }
            let started = Instant::now();
            let fetched = self.fetch_one(out, late).await;
            *self.timings.download.get_or_insert_default() += started.elapsed();
            unreachable = fetched?;
        }
        Ok(())
    }

    fn say_not_downloaded(&self, out: &str, error: &str) {
        if self.plan.json {
            stream::write_event(&json!({ "type": "download", "path": out, "error": error }));
        }
    }

    /// downloads one --out; true when the network kept it from coming down
    async fn fetch_one(&mut self, out: &str, late: Option<Instant>) -> Result<bool> {
        let stop = self.cancel().child_token();
        let pulled = {
            let options = PullOptions {
                cancel: Some(&stop),
                retry: Some((self.policy, &self.network)),
                check: None,
            };
            let pull = transfer::pull(self.api, self.id(), out, &self.plan.to, &options);
            let mut pull = std::pin::pin!(pull);
            tokio::select! {
                biased;
                () = stream::until(late) => {
                    stop.cancel();
                    pull.await
                }
                pulled = &mut pull => pulled,
            }
        };
        let error = match pulled {
            Ok(pulled) => {
                self.downloaded += pulled.received;
                let incomplete = transfer::report_pull(&pulled);
                if self.plan.json {
                    let mut event = json!({
                        "type": "download",
                        "path": out,
                        "to": self.plan.to.to_string_lossy(),
                        "entries": pulled.entries,
                        "bytes": pulled.received,
                        "refused": pulled.refused,
                        "failed": pulled.failed,
                        "durationMs": millis(pulled.duration),
                    });
                    if pulled.ranged {
                        event["ranged"] = true.into();
                    }
                    stream::write_event(&event);
                }
                if incomplete {
                    self.fail();
                } else if pulled.entries > pulled.skipped.len() as u64 {
                    self.fetched.push(out.to_owned());
                }
                // an entry that could not be written here comes down again once that is fixed; a refused one never does
                if !pulled.failed.is_empty() {
                    self.unfetched.push(out.to_owned());
                }
                return Ok(false);
            }
            Err(error) => error,
        };
        self.check()?;
        let not_found = error.status() == Some(404);
        if not_found {
            self.gone = self.api.ended(self.id(), Some(self.cancel())).await;
            self.check()?;
        }
        let reason = if let Some(gone) = &self.gone {
            format!("not downloaded, {gone}{}", self.idle_note())
        } else if not_found {
            "not found in the sandbox".into()
        } else if late.is_some_and(|late| Instant::now() >= late) {
            format!(
                "not fetched within {} of giving up on the command",
                format_duration(timeout_grace())
            )
        } else {
            error.to_string()
        };
        note(format_args!("--out {out}: {reason}"));
        self.say_not_downloaded(
            out,
            match (&self.gone, not_found) {
                (Some(_), _) => "sandbox_gone",
                (None, true) => "not_found",
                (None, false) => &reason,
            },
        );
        self.fail();
        if !not_found {
            self.unfetched.push(out.to_owned());
        } else if self.gone.is_none() {
            self.missing.push(out.to_owned());
        }
        Ok(transfer::is_transient(&error) || matches!(error, Error::Unreachable(_)))
    }

    /// a remote success is none without its artifacts
    fn fail(&mut self) {
        if self.code == 0 {
            self.code = FAILED;
        }
    }

    fn idle_note(&self) -> String {
        match self.sandbox["idleSeconds"].as_u64().or(self.idle) {
            None | Some(0) => String::new(),
            Some(idle) => format!(
                "; a sandbox ends after {} without activity (--idle)",
                lifetime(idle)
            ),
        }
    }

    /// what the run leaves: the sandbox is gone, kept or destroyed
    async fn finish(&mut self) {
        if !self.missing.is_empty() {
            let fetched = if self.fetched.is_empty() {
                String::new()
            } else {
                format!("; fetched: {}", self.fetched.join(", "))
            };
            note(format_args!(
                "{}--out not found in the sandbox: {}{fetched}",
                self.ended,
                self.missing.join(", ")
            ));
        }
        if let Some(history) = &mut self.history {
            history.clean_up();
        }
        if self.sandbox.is_null() {
            return;
        }
        let noted = self.gone.is_some();
        let unfinished = !self.unfetched.is_empty() || self.lost || self.refused;
        // a sandbox already gone is no keep: a TTL update it refused would read as one, unconfirmed
        if unfinished && !noted && !self.cancel().is_cancelled() {
            self.gone = self.api.ended(self.id(), Some(self.cancel())).await;
        }
        if let Some(gone) = &self.gone {
            self.code = FAILED;
            if !noted {
                note(format_args!(
                    "{} not kept: {gone}{}",
                    self.id(),
                    self.idle_note()
                ));
            }
            if self.plan.json {
                stream::write_event(&json!({ "type": "gone", "id": self.id(), "reason": gone }));
            }
            return;
        }
        if self.plan.keep {
            self.kept = true;
            self.note_kept();
            return;
        }
        self.kept = unfinished && !self.cancel().is_cancelled() && self.keep_for_now().await;
        if !self.kept {
            self.api
                .destroy_quietly(self.id(), Some((&self.network, self.cancel())))
                .await;
        }
    }

    /// the --out paths still to be fetched from a sandbox that stays
    fn left_to_fetch(&self) -> &[String] {
        match (self.unfetched.is_empty(), self.lost) {
            (false, _) => &self.unfetched,
            (true, true) => &self.plan.outs,
            (true, false) => &[],
        }
    }

    /// the command that carries on with a kept sandbox
    fn later(&self, label: &str) -> String {
        let paths = self.left_to_fetch();
        if paths.is_empty() {
            return format!("kyora vms exec {label} -- …");
        }
        let paths: Vec<String> = paths.iter().map(|path| shell_word(path)).collect();
        format!(
            "kyora vms pull {} {} --to {}",
            self.id(),
            paths.join(" "),
            shell_word(&self.plan.to.to_string_lossy())
        )
    }

    fn named(&self) -> String {
        let name = self.name().map(|name| format!(" ({name})"));
        format!("{}{}", self.id(), name.unwrap_or_default())
    }

    fn note_kept(&self) {
        let label = match self.name().filter(|_| self.left_to_fetch().is_empty()) {
            Some(name) if name.starts_with('-') => format!("-- {name}"),
            Some(name) => name.to_owned(),
            None => self.id().to_owned(),
        };
        note(format_args!(
            "kept {}: `{}`, `kyora vms rm {label}` when done",
            self.named(),
            self.later(&label)
        ));
    }

    /// keeps the sandbox for a while instead of destroying it: outputs did not come down, or the command may still be making them. A TTL
    /// counts from a sandbox's creation, so it is set to the time since the create was sent and that much more. The note says only what the
    /// server stated: the expiry it answered, or, with no answer, the earliest the sandbox may go. False after a Ctrl-C.
    async fn keep_for_now(&self) -> bool {
        let label = self
            .name()
            .filter(|name| self.left_to_fetch().is_empty() && !name.starts_with('-'))
            .unwrap_or(self.id());
        let since = Duration::from_millis((now_ms() - self.sent_at).max(0) as u64);
        let ttl = seconds(since) + keep_seconds();
        let updated = tokio::select! {
            biased;
            () = self.cancel().cancelled() => return false,
            updated = self.api.update(self.id(), json!({ "ttlSeconds": ttl })) => updated,
        };
        if self.cancel().is_cancelled() {
            return false;
        }
        let (answer, failure) = match updated {
            Ok(answer) => (answer, None),
            Err(error) => (Value::Null, Some(error.to_string())),
        };
        let idle = answer["idleSeconds"]
            .as_u64()
            .or(self.sandbox["idleSeconds"].as_u64())
            .or(self.idle);
        let sooner = match idle {
            Some(0) => String::new(),
            Some(idle) => format!(", or sooner after {} without activity", lifetime(idle)),
            None => ", or sooner after its idle timeout without activity".into(),
        };
        let confirmed = answer["expiresAt"].as_str().and_then(parse_time);
        // an expiry of null is none at all; one left out is unknown, and so is the earliest end
        let had = match self.sandbox.get("expiresAt") {
            Some(Value::Null) => Some(i64::MAX),
            expiry => expiry.and_then(Value::as_str).and_then(parse_time),
        };
        let created = self.sandbox["createdAt"].as_str().and_then(parse_time);
        let asked = created.map(|created| created + ttl as i64 * 1000);
        let expires = confirmed
            .or_else(|| had.zip(asked).map(|(had, asked)| had.min(asked)))
            .and_then(iso_time);
        let until = match (confirmed, &expires) {
            (Some(_), Some(expires)) => format!(" until {expires}{sooner}"),
            (_, expires) => format!(
                "; its expiry could not be confirmed ({}{})",
                failure.as_deref().unwrap_or("the server answered none"),
                expires
                    .as_ref()
                    .map(|expires| format!("; at the earliest {expires}{sooner}"))
                    .unwrap_or_default()
            ),
        };
        let (reason, what) = if !self.unfetched.is_empty() {
            ("download_failed", "the outputs were not downloaded")
        } else if self.lost {
            (
                "stream_lost",
                "lost the command's stream, and it may still be running",
            )
        } else {
            (
                "exec_refused",
                "the command was refused for now and never ran",
            )
        };
        note(format_args!(
            "kept {}{until}: {what}, `{}`, `kyora vms rm {label}` when done",
            self.named(),
            self.later(label)
        ));
        if self.plan.json {
            stream::write_event(&json!({
                "type": "kept",
                "id": self.id(),
                "reason": reason,
                "expiresAt": expires,
                "idleSeconds": idle,
                "confirmed": confirmed.is_some(),
            }));
        }
        !self.cancel().is_cancelled()
    }

    fn summarize(&self) {
        let timings = &self.timings;
        let (bytes, entries) = self.uploaded;
        let history = self.history.as_ref().zip(timings.git);
        if self.plan.json {
            let mut event = json!({
                "type": "summary",
                "id": self.sandbox.get("id"),
                "exitCode": self.code,
                "kept": self.kept,
                "upload": { "bytes": bytes, "entries": entries },
            });
            if let Some((history, _)) = history {
                event["git"] = history.event().into();
            }
            event["downloadBytes"] = self.downloaded.into();
            event["timings"] = json!({
                "createMs": timings.create.map(millis),
                "queuedMs": timings.queued.map(millis),
                "uploadMs": timings.upload.map(millis),
                "gitMs": timings.git.map(millis),
                "execMs": timings.exec.map(millis),
                "downloadMs": timings.download.map(millis),
            });
            return stream::write_event(&event);
        }
        if self.sandbox.is_null() {
            return;
        }
        let mut parts = vec![format!(
            "create {}{}",
            format_duration(timings.create.unwrap_or_default()),
            timings
                .queued
                .map(|queued| format!(" (queued {})", format_duration(queued)))
                .unwrap_or_default()
        )];
        if let Some(took) = timings.upload {
            parts.push(format!(
                "upload {} ({} entries) {}",
                format_bytes(bytes),
                grouped(entries),
                format_duration(took)
            ));
        }
        if let Some((history, took)) = history {
            parts.push(format!(
                "git history {} {}",
                history.describe(),
                format_duration(took)
            ));
        }
        if let Some(took) = timings.exec {
            parts.push(format!("exec {}", format_duration(took)));
        }
        if let Some(took) = timings.download {
            parts.push(format!(
                "download {} {}",
                format_bytes(self.downloaded),
                format_duration(took)
            ));
        }
        parts.push(format!("exit {}", self.code));
        note(format_args!("{}: {}", self.id(), parts.join(" · ")));
    }
}

fn iso_time(ms: i64) -> Option<String> {
    let at = jiff::Timestamp::from_millisecond(ms).ok()?;
    Some(at.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

fn millis(duration: Duration) -> u64 {
    duration.as_millis() as u64
}

fn lifetime(seconds: u64) -> String {
    if seconds.is_multiple_of(3600) {
        format!("{}h", seconds / 3600)
    } else if seconds.is_multiple_of(60) {
        format!("{}m", seconds / 60)
    } else {
        format!("{seconds}s")
    }
}

fn shell_word(word: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c);
    if !word.is_empty() && word.chars().all(plain) {
        word.to_owned()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}
