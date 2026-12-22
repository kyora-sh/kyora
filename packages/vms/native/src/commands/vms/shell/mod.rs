mod clipboard;
mod keys;
mod session;
mod terminal;

use super::options::{create_spec, parse_env, wait_seconds};
use super::{Ctx, usage};
use crate::core::args::Values;
use crate::core::client::{Api, SHORT, encode, sandbox_path};
use crate::core::interrupt::Interrupt;
use crate::core::names::{
    id_of, is_full_id, label_of, resolve_destructive, resolve_listed, resolve_target, valid_name,
};
use crate::core::output::{Error, Result, note, print_json, println, prompt, table};
use crate::core::sandboxes::{CreateOptions, Spec};
use crate::core::units::{format_ms, json_number, now_ms};
use reqwest::Method;
use serde_json::{Value, json};
use session::{Options, Window};

/// a session's name, as the server takes it
fn is_session(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=32).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn clipboard(values: &Values) -> bool {
    values.has("clipboard") || std::env::var("KYORA_VMS_CLIPBOARD").is_ok_and(|value| value == "1")
}

fn cwd(values: &Values) -> Result<Option<String>> {
    let given = values.text("cwd").filter(|cwd| !cwd.is_empty());
    given.map(remote_path).transpose()
}

/// a path in the sandbox: relative to /work, and never outside it or /tmp
fn remote_path(path: &str) -> Result<String> {
    let mut parts = if path.starts_with('/') {
        Vec::new()
    } else {
        vec!["work"]
    };
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    if matches!(parts.first(), Some(&("work" | "tmp"))) {
        Ok(format!("/{}", parts.join("/")))
    } else {
        Err(Error::failed(format!(
            "{path}: sandbox paths live under /work (or /tmp)"
        )))
    }
}

pub async fn shell(ctx: &Ctx) -> Result<i32> {
    let values = &ctx.values;
    let [Some(input), None] = ctx
        .positionals()
        .map(|given| given.filter(|text| !text.is_empty()))
    else {
        return Err(usage(
            "usage: kyora vms shell <id> [--name NAME] [--view] [-- cmd…], or shell <id> --list | --kill NAME",
        ));
    };
    let session = values.text("name").unwrap_or("main");
    if !is_session(session) {
        return Err(usage(
            "--name takes 1-32 characters of A-Z, a-z, 0-9, _ and -, starting with a letter or digit",
        ));
    }
    let (list, kill) = (values.has("list"), values.text("kill"));
    let cwd_given = values.text("cwd").is_some_and(|cwd| !cwd.is_empty());
    if list || kill.is_some() {
        if list && kill.is_some() {
            return Err(usage("--list and --kill don't go together"));
        }
        let others = ["view", "env", "name", "clipboard"];
        if ctx.tail.is_some() || cwd_given || others.iter().any(|name| values.has(name)) {
            let flag = if list { "list" } else { "kill" };
            return Err(usage(format!("--{flag} takes nothing else")));
        }
        let Some(name) = kill else {
            return list_sessions(&ctx.api, &resolve_target(&ctx.api, input).await?, ctx.json)
                .await;
        };
        if !is_session(name) {
            return Err(usage("--kill takes a session's name"));
        }
        let id = resolve_destructive(&ctx.api, input).await?;
        return kill_session(&ctx.api, &id, name, ctx.json).await;
    }
    if ctx.json {
        return Err(usage(
            "shell is interactive; --json goes with --list or --kill",
        ));
    }
    if (values.has("env") || cwd_given) && ctx.tail.is_none() {
        return Err(usage(
            "--env and --cwd are for the window a command runs in: put it after --",
        ));
    }
    if ctx.tail.as_ref().is_some_and(Vec::is_empty) {
        return Err(usage(
            "nothing after --; give the command to run, e.g. kyora vms shell <id> -- claude",
        ));
    }
    let env = parse_env(values)?;
    let id = resolve_target(&ctx.api, input).await?;
    let sandbox = ctx.api.get(&id).await?;
    let window = match &ctx.tail {
        Some(cmd) => Some(Window {
            cmd: cmd.clone(),
            cwd: cwd(values)?,
            env,
        }),
        None => None,
    };
    session::open(
        &ctx.api,
        &id,
        &Options {
            sandbox_name: sandbox["name"].as_str().map(str::to_owned),
            session: session.to_owned(),
            control: !values.has("view"),
            window,
            clipboard: clipboard(values),
        },
    )
    .await
}

async fn list_sessions(api: &Api, id: &str, as_json: bool) -> Result<i32> {
    let sessions = match api.tty_sessions(id, true).await {
        Ok(sessions) => sessions,
        Err(Error::Api(error)) if error.status == 409 && error.is("hibernated") => {
            if as_json {
                print_json(&json!({ "sessions": null, "asleep": true }));
            } else {
                println(format_args!(
                    "{id} is asleep: its terminals are unknown until it wakes"
                ));
            }
            return Ok(0);
        }
        Err(error) => return Err(error),
    };
    if as_json {
        print_json(&json!({ "sessions": sessions }));
        return Ok(0);
    }
    if sessions.is_empty() {
        println(format_args!(
            "no terminal sessions in {id}; kyora vms shell {id} starts one"
        ));
        return Ok(0);
    }
    let header = ["NAME", "WINDOWS", "CLIENTS", "STATE", "LAST OUTPUT"];
    let mut rows = vec![header.map(str::to_owned).to_vec()];
    for session in &sessions {
        let running: Vec<&str> = session["running"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        rows.push(vec![
            session["name"].as_str().unwrap_or_default().to_owned(),
            session["windows"].to_string(),
            match session["attached"].as_u64() {
                Some(attached) if attached > 0 => format!("{attached} attached"),
                _ => "detached".into(),
            },
            match (session["busy"] == true, running.join(", ")) {
                (false, _) => "idle".into(),
                (true, running) if running.is_empty() => "running something".into(),
                (true, running) => format!("running {running}"),
            },
            match session["activityAt"].as_f64() {
                Some(at) if at > 0.0 => {
                    format!("{} ago", format_ms((now_ms() as f64 - at).max(0.0)))
                }
                _ => String::new(),
            },
        ]);
    }
    table(&rows);
    Ok(0)
}

async fn kill_session(api: &Api, id: &str, name: &str, as_json: bool) -> Result<i32> {
    let killed = api
        .request(
            format!("kill the terminal session {name} in {id}"),
            Method::DELETE,
            format!("{}/tty/sessions/{}", sandbox_path(id), encode(name)),
        )
        .timeout(SHORT)
        .send()
        .await;
    api.terminals(killed).await?;
    if as_json {
        print_json(&json!({ "killed": name }));
    } else {
        println(format_args!("killed {name} in {id}"));
    }
    Ok(0)
}

pub async fn attach(ctx: &Ctx) -> Result<i32> {
    let [input, extra] = ctx.positionals();
    if extra.is_some() || ctx.json {
        return Err(usage(
            "attach takes at most one sandbox name and needs a terminal",
        ));
    }
    let sandbox = select(&ctx.api, input).await?;
    enter(ctx, &sandbox, None).await
}

/// the sandbox's main session
async fn enter(ctx: &Ctx, sandbox: &Value, window: Option<Window>) -> Result<i32> {
    let options = Options {
        sandbox_name: Some(label_of(sandbox).to_owned()),
        session: "main".into(),
        control: !ctx.values.has("view"),
        window,
        clipboard: clipboard(&ctx.values),
    };
    session::open(&ctx.api, id_of(sandbox), &options).await
}

/// the sandbox that was named, or the only one there is, or the one picked from a list
async fn select(api: &Api, input: Option<&str>) -> Result<Value> {
    if let Some(input) = input
        && (is_full_id(input) || valid_name(input).is_ok())
    {
        return api.get(input).await;
    }
    let mut sandboxes = api.list().await?;
    if let Some(input) = input {
        return resolve_listed(&sandboxes, input).cloned();
    }
    match sandboxes.len() {
        0 => {
            return Err(Error::failed(
                "no sandboxes running; start one with kyora vms new",
            ));
        }
        1 => return Ok(sandboxes.remove(0)),
        _ if !terminal::is_terminal() => {
            return Err(Error::failed(
                "several sandboxes running; give a name from kyora vms ls",
            ));
        }
        _ => {}
    }
    for (at, sandbox) in sandboxes.iter().enumerate() {
        let memory = json_number(sandbox["memoryMb"].as_f64().unwrap_or(0.0) / 1024.0);
        note(format_args!(
            "{}) {}  {}  {}/{memory}G",
            at + 1,
            label_of(sandbox),
            id_of(sandbox),
            sandbox["vcpus"]
        ));
    }
    let answer = prompt("attach to [1]: ").await?;
    let answer = if answer.is_empty() { "1" } else { &answer };
    if !answer.bytes().all(|byte| byte.is_ascii_digit()) {
        return resolve_listed(&sandboxes, answer).cloned();
    }
    let at = answer
        .parse::<usize>()
        .ok()
        .and_then(|at| at.checked_sub(1));
    at.filter(|at| *at < sandboxes.len())
        .map(|at| sandboxes.swap_remove(at))
        .ok_or_else(|| Error::failed("no sandbox at that number"))
}

pub async fn new(ctx: &Ctx) -> Result<i32> {
    let values = &ctx.values;
    let [name, extra] = ctx.positionals();
    if extra.is_some() || (name.is_some() && values.has("name")) || ctx.json {
        return Err(usage("usage: kyora vms new [name] [options] [-- cmd…]"));
    }
    if ctx.tail.as_ref().is_some_and(Vec::is_empty) {
        return Err(usage("nothing after --; give a command"));
    }
    let cwd_given = values.text("cwd").is_some_and(|cwd| !cwd.is_empty());
    if (values.has("env") || cwd_given) && ctx.tail.is_none() {
        return Err(usage("--env and --cwd need a command after --"));
    }
    let name = name.map(valid_name).transpose()?;
    let wait = wait_seconds(values)?;
    let env = parse_env(values)?;
    let cwd = cwd(values)?;
    let mut spec = Spec::new();
    spec.insert("network".into(), "registries".into());
    spec.insert("idleSeconds".into(), 3600.into());
    spec.extend(create_spec(ctx).await?);
    if let Some(name) = name {
        spec.insert("name".into(), name.into());
    }
    let window = ctx.tail.clone().map(|cmd| Window { cmd, cwd, env });
    if !terminal::is_terminal() {
        return Err(if window.is_none() {
            Error::failed("new needs a terminal; use new -- <cmd…> or create")
        } else {
            Error::not_native("kyora vms new -- <cmd…> without a terminal")
        });
    }
    let sandbox = {
        let interrupt = Interrupt::new();
        note(format_args!(
            "starting {}…",
            spec.get("name")
                .and_then(Value::as_str)
                .unwrap_or("a fresh sandbox")
        ));
        let options = CreateOptions {
            wait,
            cancel: Some(interrupt.token()),
            on_queued: None,
        };
        let created = ctx.api.create(&spec, &options).await;
        if let Some(code) = interrupt.code() {
            if let Ok(sandbox) = &created {
                ctx.api.destroy_quietly(id_of(sandbox), None).await;
            }
            return Ok(code);
        }
        created?
    };
    enter(ctx, &sandbox, window).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_paths_stay_under_work_and_tmp() {
        for (path, expected) in [
            ("app", Some("/work/app")),
            (".", Some("/work")),
            ("/work/", Some("/work")),
            ("/work//a/./b/../c/", Some("/work/a/c")),
            ("/tmp/x", Some("/tmp/x")),
            ("../tmp/x", Some("/tmp/x")),
            ("/", None),
            ("..", None),
            ("/workspace", None),
            ("/work/../etc", None),
        ] {
            assert_eq!(remote_path(path).ok().as_deref(), expected, "{path}");
        }
    }
}
