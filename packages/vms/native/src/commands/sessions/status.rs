use kyora_switch::json::{number, object};
use serde_json::{Value, json};

use super::attach::{End, follow};
use super::creds::{behind, note_behind, rotated, stdin_text};
use super::jsonl::lenient;
use super::pull::{is_cloud_session, is_resumed_here, remote_state};
use super::{cloud, git, state};
use crate::core::client::Api;
use crate::core::interrupt::Interrupt;
use crate::core::output::{self, Error, FAILED, Result, note, print_json, println};
use crate::core::units::relative_time;

/// a session as this computer has it, and kyora cloud's view of it
pub async fn view(api: &Api, name: Option<&str>, dir: &str) -> Result<Value> {
    let repo = git::repo_top(dir).ok();
    let state = state::resolve(name, repo.as_deref())?;
    let cloud = if state.text("id").starts_with("ses_") {
        cloud::get_session(api, state.text("id"))
            .await
            .unwrap_or_else(|error| json!({ "error": error.to_string() }))
    } else {
        Value::Null
    };
    let field = |name: &str| state.0.get(name).cloned();
    let session = object([
        ("name", field("name")),
        ("id", field("id")),
        ("repo", field("repo")),
        ("branch", Some(format!("kyora/{}", state.name()).into())),
        ("agent", field("agent")),
        ("sandbox", field("sandbox")),
        ("driver", field("driver")),
        ("base", field("base")),
        ("upstream", field("upstream")),
        ("createdAt", field("createdAt")),
        ("pulledAt", field("pulledAt")),
        ("stoppedAt", field("stoppedAt")),
    ]);
    Ok(json!({ "session": session, "cloud": cloud }))
}

pub async fn status(api: &Api, name: Option<&str>, repo: Option<&str>, json: bool) -> Result<i32> {
    let state = state::resolve(name, repo)?;
    let mut cloud = Value::Null;
    let is_cloud = is_cloud_session(api, &state).await?;
    if is_cloud {
        cloud = cloud::get_session(api, state.text("id"))
            .await
            .unwrap_or_else(|error| json!({ "error": error.to_string() }));
    }
    let remote = if state.is_driven_from_cloud() {
        remote_state(api, state.sandbox()).await
    } else {
        None
    };
    let resumed_here = is_resumed_here(&state);
    let rotated = rotated(&state);
    let newer = if is_cloud {
        behind(&cloud::list_credentials(api).await.unwrap_or_default())
    } else {
        Vec::new()
    };
    if json {
        print_json(&json!({
            "session": state.0,
            "cloud": cloud,
            "remote": remote.map(|remote| remote.json()),
            "resumedHere": resumed_here,
            "rotated": rotated,
            "behind": newer,
        }));
        return Ok(0);
    }

    let session = Some(&cloud).filter(|cloud| cloud.is_object() && cloud.get("error").is_none());
    let text = |field: &str| session.and_then(|session| session[field].as_str());
    let ago = |time: Option<&str>| relative_time(time);
    let or_nothing = |text: Option<String>| text.unwrap_or_default();
    let name = state.name();
    println(format_args!(
        "{name} · {} {} · driven from the {}{}",
        state.agent().label(),
        state.text("agentSession"),
        state.text("driver"),
        or_nothing(
            state
                .opt("stoppedAt")
                .map(|at| format!(" (stopped {})", ago(Some(at))))
        )
    ));
    println(format_args!(
        "  repo      {} on kyora/{name} (from {}{})",
        state.repo(),
        git::short(state.opt("base")),
        or_nothing(state.opt("upstream").map(|branch| format!(", {branch}")))
    ));
    let mapped = if state.opt("mode") == Some("mapped") {
        " (repo at /work, paths mapped)"
    } else {
        ""
    };
    println(format_args!(
        "  sandbox   {}{mapped}{}",
        state.sandbox(),
        or_nothing(text("state").map(|state| format!(" · {state}")))
    ));
    if let Some(remote) = remote {
        let kilobytes = remote.number("transcript_bytes").unwrap_or_default() / 1024.0;
        println(format_args!(
            "  agent     {}{}{} · transcript {} KB",
            remote.agent(),
            or_nothing(
                remote
                    .number("agent_exit")
                    .map(|code| format!(" (exit {})", number(code)))
            ),
            or_nothing(
                remote
                    .text("started")
                    .map(|at| format!(" · since {}", ago(Some(at))))
            ),
            number((kilobytes + 0.5).floor())
        ));
        let checkpoint = remote.text("checkpoint");
        let made = checkpoint.map(|commit| {
            let at = ago(remote.text("checkpoint_at"));
            format!("{} {at}", git::short(Some(commit)))
        });
        let tip = remote.text("tip").filter(|tip| Some(*tip) != checkpoint);
        println(format_args!(
            "  checkpoint {}{}",
            made.as_deref().unwrap_or("none yet"),
            or_nothing(tip.map(|tip| format!(" · tip {}", git::short(Some(tip)))))
        ));
        if let Some(said) = remote.text("note") {
            println(format_args!("  note      {said}"));
        }
        if let Some(report) = remote.text("report") {
            println(format_args!("  reported  {report}"));
        }
    } else if state.is_driven_from_cloud() {
        let last = session
            .map(|session| &session["lastCheckpoint"])
            .filter(|last| last.is_object())
            .map(|last| {
                let commit = git::short(last["commit"].as_str());
                let at = ago(last["at"].as_str());
                let kept = if last["stored"] == true {
                    ", kept by kyora cloud: `kyora session pull` gets it"
                } else {
                    ", too large for kyora cloud to keep (`pull` falls back to an older one, if it kept one)"
                };
                format!(" · last checkpoint {commit} {at}{kept}")
            });
        println(format_args!(
            "  agent     unreachable (the sandbox is gone or busy){}",
            or_nothing(last)
        ));
    }
    if let Some(slot) = text("slot").filter(|slot| !slot.is_empty()) {
        println(format_args!("  login     slot {slot}"));
    }
    let children: Vec<&str> = session
        .and_then(|session| session["children"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !children.is_empty() {
        println(format_args!("  children  {}", children.join(", ")));
    }
    if resumed_here {
        note(
            "the conversation was resumed on this laptop while the cloud drives it; a pull keeps both (the VM's comes back under a new id)",
        );
    }
    for slot in rotated {
        note(format_args!(
            "slot {}: {}; the local or cloud login may be signed out",
            slot["slot"].as_str().unwrap_or_default(),
            slot["why"].as_str().unwrap_or_default()
        ));
    }
    note_behind(&newer);
    Ok(0)
}

pub async fn attach(api: &Api, name: Option<&str>, repo: Option<&str>, raw: bool) -> Result<i32> {
    let state = state::resolve(name, repo)?;
    let name = state.name();
    let exec = state
        .opt("exec")
        .ok_or_else(|| Error::failed(format!("{name} has no running command to attach to")))?;
    let interrupt = Interrupt::new();
    note(format_args!(
        "attached to {name} in {}; Ctrl-C lets go (the agent runs on)",
        state.sandbox()
    ));
    match follow(api, state.sandbox(), exec, raw, interrupt.token()).await {
        End::Exit(code) => {
            let code = code
                .map(|code| format!(" (exit {code})"))
                .unwrap_or_default();
            note(format_args!(
                "the session's supervisor ended{code}; `kyora session pull {name}` brings its work back"
            ));
        }
        End::Lost(reason) => {
            note(format_args!("lost the session's stream: {reason}"));
            return Ok(FAILED);
        }
        End::Detached => {}
    }
    Ok(0)
}

pub fn list(json: bool) -> Result<i32> {
    let states = state::list()?;
    if json {
        let states: Vec<_> = states.into_iter().map(|state| state.0).collect();
        print_json(&json!({ "sessions": states }));
        return Ok(0);
    }
    if states.is_empty() {
        println("no sessions; `kyora session up` starts one");
    }
    for state in states {
        println(format_args!(
            "{:<10}  {:<5}  {:<22}  {}  ({})",
            state.name(),
            state.text("driver"),
            state.sandbox(),
            state.repo(),
            relative_time(state.opt("createdAt"))
        ));
    }
    Ok(0)
}

/// A Claude Code SessionStart hook: resuming a conversation here that a cloud session is driving
/// prints a warning, and tells the model. Never fails a session start.
pub async fn guard() -> Result<i32> {
    let input = lenient(&stdin_text().await.unwrap_or_default()).unwrap_or_default();
    let Some(id) = input["session_id"].as_str().filter(|id| !id.is_empty()) else {
        return Ok(0);
    };
    let Ok(Some(state)) = state::driven_from_cloud(id) else {
        return Ok(0);
    };
    let name = state.name();
    let warning = format!(
        "kyora: this conversation is being driven in the cloud (session {name}, {}). Changes made here and there will diverge; `kyora session pull {name}` keeps both.",
        state.sandbox()
    );
    output::json(&json!({
        "systemMessage": warning,
        "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": warning },
    }));
    Ok(0)
}
