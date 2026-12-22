use std::fs;
use std::time::Duration;

use serde_json::{Value, json};

use super::agents::{Agent, Conversation, Copy, Staged, exists, read_text, restore, sha256};
use super::paths::{dirname, join};
use super::remote::{CONTROL_DIR, RemoteState, STATUS_DIR, export_dir, is_whole};
use super::state::{self, State};
use super::temp::TempDir;
use super::up::push_files;
use super::{cloud, git, iso};
use crate::commands::vms::transfer::{self, PullOptions};
use crate::core::client::{Api, Kind};
use crate::core::output::{Error, FAILED, Result, note, print_json, println};
use crate::core::units::now_ms;

pub struct Options {
    pub name: Option<String>,
    pub repo: Option<String>,
    pub stop: bool,
    /// --stop even though the supervisor never confirmed its last checkpoint
    pub force: bool,
    pub pr: bool,
    pub base: Option<String>,
    pub json: bool,
}

/// how long the supervisor gets to confirm a sync or stop
const CONFIRM: Duration = Duration::from_secs(90);

/// a directory of the sandbox's, downloaded
struct Fetched {
    dir: String,
    _tmp: TempDir,
}

/// None when the sandbox, or the path, is gone
async fn fetch_dir(api: &Api, sandbox: &str, path: &str) -> Result<Option<Fetched>> {
    let tmp = TempDir::new("kyora-session-pull-")?;
    match transfer::pull(api, sandbox, path, tmp.path(), &PullOptions::default()).await {
        Ok(_) => Ok(Some(Fetched {
            dir: tmp.join(path),
            _tmp: tmp,
        })),
        Err(error) if matches!(error.status(), Some(404 | 409)) => Ok(None),
        Err(error) => Err(error),
    }
}

pub async fn remote_state(api: &Api, sandbox: &str) -> Option<RemoteState> {
    let fetched = fetch_dir(api, sandbox, STATUS_DIR).await.ok()??;
    let text = read_text(&join(&fetched.dir, "state")).ok()?;
    Some(RemoteState::parse(&text))
}

/// The export the supervisor's state names, whole. A generation cleaned up or cut mid-download is
/// fetched again from a fresh state; None when there is no export yet, or no sandbox.
async fn fetch_export(
    api: &Api,
    state: &State,
    known: Option<RemoteState>,
) -> Result<Option<Fetched>> {
    let mut named = known.and_then(|remote| remote.export());
    for _ in 0..4 {
        if named.is_none() {
            named = current_export(api, state).await;
        }
        let Some(generation) = named else {
            return Ok(None);
        };
        let fetched = fetch_dir(api, state.sandbox(), &export_dir(generation)).await?;
        let was_there = fetched.is_some();
        if let Some(fetched) = fetched.filter(|fetched| is_whole(&fetched.dir, generation)) {
            return Ok(Some(fetched));
        }
        named = current_export(api, state).await;
        // a fresh state that names the same missing one: there is no export to take
        if !was_there && (named.is_none() || named == Some(generation)) {
            return Ok(None);
        }
    }
    Err(Error::failed(format!(
        "{}'s export kept changing under the download; try again",
        state.name()
    )))
}

async fn current_export(api: &Api, state: &State) -> Option<u64> {
    remote_state(api, state.sandbox()).await?.export()
}

#[derive(PartialEq)]
enum Signalled {
    Asked,
    Gone,
    /// the sandbox is there, and can't take files now
    Unavailable,
}

/// a file into the supervisor's control directory: its whole protocol
async fn signal(api: &Api, state: &State, file: &str) -> Result<Signalled> {
    let files = [Staged::new(file, format!("{}\n", iso()))];
    match push_files(api, state.sandbox(), &files, CONTROL_DIR, None).await {
        Ok(()) => Ok(Signalled::Asked),
        Err(error) if error.status() == Some(404) => Ok(Signalled::Gone),
        Err(error) if error.status() == Some(409) => Ok(Signalled::Unavailable),
        Err(error) => Err(error),
    }
}

/// waits for a state that is `done`, or of a supervisor that no longer runs; None when neither came in time
async fn settled(
    limit: Duration,
    mut read: impl AsyncFnMut() -> Option<RemoteState>,
    is_done: impl Fn(&RemoteState) -> bool,
) -> Option<RemoteState> {
    let until = tokio::time::Instant::now() + limit;
    while tokio::time::Instant::now() < until {
        if let Some(remote) = read().await
            && (is_done(&remote) || remote.supervisor() != "running")
        {
            return Some(remote);
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    None
}

/// what a pull found, and how sure it is that nothing newer is left in the VM
struct Export {
    fetched: Option<Fetched>,
    source: &'static str,
    /// the supervisor said its last checkpoint is made, or there is no sandbox left to say it
    confirmed: bool,
    gone: bool,
    why: Option<String>,
}

/// asks the supervisor for a fresh export and takes it
async fn ask(api: &Api, state: &State, stop: bool) -> Result<Export> {
    let mut export = Export {
        fetched: None,
        source: "the sandbox",
        confirmed: true,
        gone: false,
        why: None,
    };
    let seq = now_ms();
    let file = if stop {
        "stop".into()
    } else {
        format!("sync-{seq}")
    };
    let signalled = signal(api, state, &file).await?;
    if signalled == Signalled::Gone {
        export.gone = true;
        return Ok(export);
    }
    export.confirmed = signalled != Signalled::Unavailable;
    let mut remote = None;
    if signalled == Signalled::Asked {
        remote = settled(
            CONFIRM,
            async || remote_state(api, state.sandbox()).await,
            |remote| {
                if stop {
                    remote.supervisor() == "stopped"
                } else {
                    remote.number("seq").unwrap_or_default() >= seq as f64
                }
            },
        )
        .await;
        let last = remote.as_ref().and_then(|remote| remote.text("final"));
        let stopped = remote
            .as_ref()
            .is_some_and(|remote| remote.supervisor() == "stopped");
        if stop {
            export.confirmed = stopped && last == Some("done");
        }
        if stop && stopped && last != Some("done") {
            note(format_args!(
                "the session's supervisor stopped without its last checkpoint ({})",
                last.unwrap_or("it didn't say why")
            ));
        } else if remote.is_none() || !export.confirmed {
            note(
                "the session's supervisor didn't confirm within 90 s; taking the export it made last",
            );
        }
        export.why = last
            .filter(|last| *last != "done")
            .or_else(|| remote.as_ref()?.text("note"))
            .map(str::to_owned);
    }
    export.fetched = match fetch_export(api, state, remote).await {
        Err(_) if signalled == Signalled::Unavailable => None,
        fetched => fetched?,
    };
    Ok(export)
}

/// the last checkpoint kyora cloud kept, None when it has none
async fn stored(api: &Api, state: &State) -> Result<Option<Fetched>> {
    let response = match cloud::checkpoint(api, state.text("id")).await {
        Err(error) if error.status() == Some(404) => return Ok(None),
        response => response?,
    };
    let tmp = TempDir::new("kyora-session-checkpoint-")?;
    transfer::extract_tar(response, tmp.path(), None).await?;
    Ok(Some(Fetched {
        dir: tmp.join(""),
        _tmp: tmp,
    }))
}

pub async fn is_cloud_session(api: &Api, state: &State) -> Result<bool> {
    Ok(api.kind().await? == Kind::Platform && state.text("id").starts_with("ses_"))
}

/// The VM's work back here: a fresh export, its commits onto kyora/<name> (or beside it), its
/// transcript back into place (or forked), and with `stop` the session ended and its sandbox
/// destroyed. When the sandbox is gone, the last checkpoint kyora cloud kept stands in.
pub async fn pull(api: &Api, options: &Options) -> Result<i32> {
    let mut state = state::resolve(options.name.as_deref(), options.repo.as_deref())?;
    let name = state.name().to_owned();
    let platform = is_cloud_session(api, &state).await?;
    let has_stopped = state.opt("stoppedAt").is_some();
    let mut export = if state.is_driven_from_cloud() || !has_stopped {
        ask(api, &state, options.stop).await?
    } else {
        Export {
            fetched: None,
            source: "the sandbox",
            confirmed: true,
            gone: false,
            why: None,
        }
    };
    if export.fetched.is_none() && platform {
        export.fetched = stored(api, &state).await?;
        if export.fetched.is_some() {
            export.source = "the last checkpoint kyora cloud kept";
        }
    }
    let Some(fetched) = &export.fetched else {
        return Err(Error::failed(if export.gone || has_stopped {
            format!(
                "nothing to pull for {name}: its sandbox is gone and kyora cloud has no checkpoint of it"
            )
        } else {
            let why = export
                .why
                .map(|why| format!(" ({why})"))
                .unwrap_or_default();
            format!(
                "nothing to pull for {name} yet: {} holds no export{why} and kyora cloud no checkpoint; the sandbox is kept (`--stop --force` destroys it)",
                state.sandbox()
            )
        }));
    };

    let top = state.repo().to_owned();
    let bundle = join(&fetched.dir, "history.bundle");
    let commits = if exists(&bundle) {
        Some(git::import(&top, &bundle, &name)?)
    } else {
        None
    };
    let conversation = bring_back(&mut state, &fetched.dir)?;
    // recorded before the pull request or the end can fail: the next pull compares the laptop's transcript with this hash
    state.set("pulledAt", iso());
    state.save()?;

    let pull_request = if options.pr {
        open_pull_request(&state, commits.as_ref(), options.base.as_deref())?
    } else {
        None
    };

    // the sandbox holds the only copy of whatever its last checkpoint didn't catch: it stays unless that one is made
    let stopping = options.stop && (export.confirmed || options.force);
    let mut destroyed = Vec::new();
    if stopping {
        if platform {
            let ended =
                cloud::end_session(api, state.text("id"), "kyora session pull --stop").await?;
            destroyed = ended["destroyed"].as_array().cloned().unwrap_or_default();
        } else if api.destroy(state.sandbox()).await? {
            destroyed = vec![state.sandbox().into()];
        }
        state.set("driver", "local");
        state.set("stoppedAt", iso());
        state.save()?;
    }
    let kept = options.stop && !stopping;

    if options.json {
        let mut told = json!({
            "session": name,
            "source": export.source,
            "commits": commits,
            "conversation": conversation,
            "pr": pull_request,
            "destroyed": destroyed,
            "stopped": stopping,
        });
        if kept {
            told["kept"] = state.sandbox().into();
        }
        print_json(&told);
    } else {
        if export.source != "the sandbox" {
            println(format_args!("from {}", export.source));
        }
        println(match &commits {
            Some(commits) => git::describe(commits, &name),
            None => format!("kyora/{name}: no new commits"),
        });
        if let Some(conversation) = &conversation {
            tell_conversation(state.agent(), conversation);
        }
        if let Some(url) = &pull_request {
            println(format_args!("pull request: {url}"));
        }
        if stopping {
            let destroyed: Vec<&str> = destroyed.iter().filter_map(Value::as_str).collect();
            let destroyed = match destroyed.join(", ") {
                none if none.is_empty() => none,
                destroyed => format!("; destroyed {destroyed}"),
            };
            println(format_args!("stopped {name}{destroyed}"));
        } else if state.is_driven_from_cloud() && !kept {
            println(format_args!(
                "{name} keeps running in the cloud; `kyora session pull {name} --stop` ends it"
            ));
        }
    }
    if kept {
        note(format_args!(
            "not stopped: {}'s supervisor never confirmed its last checkpoint, so the sandbox may hold work the export above lacks. It keeps running: `kyora session pull {name} --stop` tries again, `--force` destroys it anyway",
            state.sandbox()
        ));
        return Ok(FAILED);
    }
    Ok(0)
}

/// the VM's transcript back into place, and what the laptop remembers of its copy
fn bring_back(state: &mut State, dir: &str) -> Result<Option<Value>> {
    let home = |rel: &str| join(dir, &format!("home/{rel}"));
    let transcript = home(state.inner("remoteFiles", "file").unwrap_or_default());
    if !exists(&transcript) {
        return Ok(None);
    }
    let map = state.map();
    let local = |field| state.inner("local", field).unwrap_or_default().to_owned();
    let (id, file, hash) = (local("id"), local("file"), local("hash"));
    let session = Conversation {
        agent: state.agent(),
        id: state.text("agentSession").to_owned(),
        cwd: map.local.clone(),
        file: file.clone(),
        extra: None,
        model: None,
        version: None,
    };
    let extra = state
        .inner("local", "extra")
        .map(str::to_owned)
        .or_else(|| (session.agent == Agent::Claude).then(|| join(dirname(&file), &session.id)));
    let exported = state
        .inner("remoteFiles", "extra")
        .map(home)
        .filter(|extra| exists(extra));
    let copy = Copy {
        id: &id,
        file: &file,
        extra: extra.as_deref(),
        hash: &hash,
    };
    let restored = restore(&session, &copy, (&transcript, exported.as_deref()), &map)?;
    let outcome = restored.outcome;
    if outcome["kind"] == "forked" {
        state.set("local", json!({ "id": outcome["id"], "file": outcome["file"], "extra": restored.fork_extra, "hash": outcome["hash"] }));
    } else if let Some(local) = state.0.get_mut("local") {
        local["hash"] = outcome["hash"].clone();
    }
    Ok(Some(outcome))
}

fn tell_conversation(agent: Agent, conversation: &Value) {
    let id = conversation["id"].as_str().unwrap_or_default();
    let resume = match agent {
        Agent::Claude => format!("claude --resume {id}"),
        Agent::Codex => format!("codex resume {id}"),
    };
    match conversation["kind"].as_str() {
        Some("forked") => {
            let from = conversation["from"].as_str().unwrap_or_default();
            println(format_args!(
                "conversation: it was resumed on this laptop too, so the VM's went in beside it as {id}\n  {resume}   (the laptop's own stays {from})"
            ));
        }
        Some("updated") => println(format_args!("conversation: brought up to date: {resume}")),
        _ => println(format_args!("conversation: unchanged: {resume}")),
    }
}

fn last_line(text: &str) -> &str {
    text.trim().rsplit('\n').next().unwrap_or_default()
}

/// kyora/<name> to GitHub with the laptop's own git, then a pull request through `gh` when it is
/// installed. Never force, never anything but that branch.
fn open_pull_request(
    state: &State,
    commits: Option<&Value>,
    base: Option<&str>,
) -> Result<Option<String>> {
    let (top, name) = (state.repo(), state.name());
    let branch = git::branch_ref(name);
    let from = commits
        .filter(|commits| commits["kind"] == "kept-remote")
        .and_then(|commits| commits["ref"].as_str())
        .unwrap_or(&branch);
    let pushed = git::git_remote(
        &["push", "--quiet", "origin", &format!("{from}:{branch}")],
        top,
    );
    if !pushed.ok {
        return Err(Error::failed(format!(
            "pushing kyora/{name} to origin failed: {}",
            last_line(&pushed.stderr)
        )));
    }
    let base = base.or(state.opt("upstream")).unwrap_or("main");
    let body = format!(
        "Work from the kyora cloud session {name} ({} {}), started from {}.",
        state.agent().label(),
        state.text("agentSession"),
        git::short(state.opt("base"))
    );
    let head = format!("kyora/{name}");
    let title = format!("kyora session {name}");
    let mut gh = std::process::Command::new("gh");
    gh.args(["pr", "create", "--head", &head, "--base", base])
        .args(["--title", &title, "--body", &body])
        .current_dir(top);
    let opened = git::finish(&mut gh);
    if opened.ok {
        return Ok(Some(last_line(&opened.stdout).to_owned()));
    }
    let why = match last_line(&opened.stderr) {
        "" => "gh missing",
        why => why,
    };
    note(format_args!(
        "pushed {head}; `gh pr create --head {head} --base {base}` didn't work ({why}), open the PR by hand"
    ));
    Ok(None)
}

/// whether the laptop's transcript is no longer what the cloud session knows
pub fn is_resumed_here(state: &State) -> bool {
    let Some(file) = state.inner("local", "file") else {
        return false;
    };
    state.is_driven_from_cloud()
        && fs::read(file)
            .is_ok_and(|text| Some(sha256(text).as_str()) != state.inner("local", "hash"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_supervisor_that_never_confirms_is_waited_for_90_seconds() {
        let start = tokio::time::Instant::now();
        let running = async || Some(RemoteState::parse("supervisor=running\nseq=1"));
        assert!(settled(CONFIRM, running, |_| false).await.is_none());
        assert_eq!(start.elapsed(), CONFIRM);
        let gone = async || None;
        assert!(settled(CONFIRM, gone, |_| true).await.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_supervisor_that_ended_is_not_waited_for() {
        let start = tokio::time::Instant::now();
        let mut reads = 0;
        let ends = async || {
            reads += 1;
            let how = if reads < 3 { "running" } else { "stopped" };
            Some(RemoteState::parse(&format!("supervisor={how}")))
        };
        let remote = settled(CONFIRM, ends, |_| false).await;
        assert_eq!(remote.unwrap().supervisor(), "stopped");
        assert_eq!(start.elapsed(), Duration::from_secs(2));
    }
}
