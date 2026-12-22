mod agents;
mod attach;
mod claude;
mod cloud;
mod codex;
mod creds;
mod git;
mod instructions;
mod jsonl;
mod mcp;
mod paths;
mod pull;
mod remote;
mod slots;
mod state;
mod status;
mod temp;
mod up;

pub use status::view;

use agents::Agent;

use crate::core::args::{self, Opt, Values, flag, text};
use crate::core::client::Api;
use crate::core::config;
use crate::core::output::{self, Error, Result};
use crate::core::sandboxes::Spec;
use crate::core::units::{disk_gb, memory_mb, now_ms, parse_seconds, positive_int};

const HELP: &str = include_str!("help.txt");

const OPTIONS: &[Opt] = &[
    text("repo"),
    text("session"),
    flag("latest"),
    text("agent"),
    text("name"),
    text("image"),
    text("ttl"),
    text("network"),
    text("cpus"),
    text("memory"),
    text("disk"),
    text("wait"),
    flag("no-share"),
    flag("no-wait"),
    text("prompt"),
    text("permission-mode"),
    text("model"),
    text("checkpoint"),
    text("git-depth"),
    text("unsafe-copy-credentials"),
    flag("stop"),
    flag("keep"),
    flag("pr"),
    text("base"),
    flag("raw"),
    text("slot").multiple(),
    text("provider"),
    flag("setup-token"),
    flag("api-key"),
    flag("allow-live"),
    flag("force"),
    flag("all"),
    flag("json"),
    flag("help").short('h'),
];

/// the options each command takes besides --json
fn taken_by(verb: &str) -> Option<&'static [&'static str]> {
    Some(match verb {
        "up" | "detach" => &[
            "no-share",
            "repo",
            "session",
            "latest",
            "agent",
            "name",
            "image",
            "ttl",
            "network",
            "cpus",
            "memory",
            "disk",
            "wait",
            "no-wait",
            "prompt",
            "permission-mode",
            "model",
            "checkpoint",
            "git-depth",
            "unsafe-copy-credentials",
        ],
        "back" => &["repo", "keep", "force", "pr", "base"],
        "status" => &["repo"],
        "attach" => &["repo", "raw"],
        "pull" | "down" => &["repo", "stop", "force", "pr", "base"],
        "creds" => &[
            "slot",
            "all",
            "provider",
            "setup-token",
            "api-key",
            "allow-live",
            "force",
            "name",
        ],
        "list" | "guard" => &[],
        _ => return None,
    })
}

fn usage(message: impl Into<String>) -> Error {
    Error::usage("kyora session", message)
}

fn iso() -> String {
    jiff::Timestamp::from_millisecond(now_ms())
        .map(|now| now.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

/// a path of the user's from here on, however it was spelled
fn absolute(path: &str) -> String {
    if path.starts_with('/') || std::path::Path::new(path).is_absolute() {
        return paths::join(path, "");
    }
    let here = std::env::current_dir().unwrap_or_default();
    paths::join(&here.to_string_lossy(), path)
}

/// `kyora session <verb> …`, and its short pair `kyora detach` and `kyora back`
pub async fn main(group: &str, args: &[String]) -> Result<i32> {
    let mut words = args.to_vec();
    if group != "session" {
        words.insert(0, group.to_owned());
    }
    let parsed = args::parse(&words, OPTIONS, true).map_err(usage)?;
    let values = parsed.values;
    let (verb, rest) = match parsed.positionals.split_first() {
        Some((verb, rest)) if !["", "help"].contains(&verb.as_str()) && !values.has("help") => {
            (verb.as_str(), rest)
        }
        _ => {
            output::println(HELP);
            return Ok(0);
        }
    };
    let taken = taken_by(verb).ok_or_else(|| {
        usage(format!(
            "unknown session command \"{verb}\"; run `kyora session --help`"
        ))
    })?;
    if let Some(name) = values
        .names()
        .find(|name| *name != "json" && !taken.contains(name))
    {
        return Err(usage(format!("session {verb} does not take --{name}")));
    }
    let named = given(&values, "name");
    match verb {
        "detach" if rest.len() > 1 || (rest.len() == 1 && named.is_some()) => {
            return Err(usage(
                "detach takes one name, as the first argument or --name",
            ));
        }
        "back" if rest.len() > 1 => {
            return Err(usage(format!(
                "back takes one session name, got {}",
                rest.join(" ")
            )));
        }
        "back" if values.has("keep") && values.has("force") => {
            return Err(usage("--force goes with ending the session, not --keep"));
        }
        "guard" => return status::guard().await,
        "list" => return status::list(values.has("json")),
        _ => {}
    }

    let api = Api::new(&config::load()?);
    let name = rest.first().cloned();
    let repo = || git::repo_top(given(&values, "repo").as_deref().unwrap_or(".")).ok();
    let json = values.has("json");
    match verb {
        "up" | "detach" => {
            if verb == "up" && !rest.is_empty() {
                return Err(usage(format!(
                    "session up takes no arguments, got {}",
                    rest.join(" ")
                )));
            }
            up::up(&api, &up_options(&values, name)?).await
        }
        "status" => status::status(&api, name.as_deref(), repo().as_deref(), json).await,
        "attach" => {
            let raw = values.has("raw");
            status::attach(&api, name.as_deref(), repo().as_deref(), raw).await
        }
        "creds" => credentials(&api, &values, rest).await,
        _ => {
            let stop = if verb == "back" {
                !values.has("keep")
            } else {
                values.has("stop")
            };
            if values.has("force") && !stop {
                return Err(usage("--force goes with --stop"));
            }
            let options = pull::Options {
                name,
                repo: repo(),
                stop,
                force: values.has("force"),
                pr: values.has("pr"),
                base: given(&values, "base"),
                json,
            };
            pull::pull(&api, &options).await
        }
    }
}

/// an option's text, None when it is empty as well
fn given(values: &Values, name: &str) -> Option<String> {
    values
        .text(name)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn is_image(name: &str) -> bool {
    let plain = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    name.len() <= 64
        && name.bytes().next().is_some_and(plain)
        && name
            .bytes()
            .all(|byte| plain(byte) || b"._-".contains(&byte))
}

fn up_options(values: &Values, name: Option<String>) -> Result<up::Options> {
    const DEFAULT_WAIT_S: u64 = 15 * 60;
    const DEFAULT_TTL_S: u64 = 12 * 3600;
    const CHECKPOINT_EVERY_S: u64 = 600;
    const CHECKPOINT_MIN_S: u64 = 60;
    const DEFAULT_DEPTH: u64 = 50;

    let text = |name: &str| given(values, name);
    let name = values.text("name").map(str::to_owned).or(name);
    if text("session").is_some() && values.has("latest") {
        return Err(usage("--session and --latest don't go together"));
    }
    let agent = Agent::from_id(values.text("agent").unwrap_or("claude"));
    let agent = agent.ok_or_else(|| {
        usage(format!(
            "--agent must be one of {}",
            Agent::ALL.map(Agent::id).join(", ")
        ))
    })?;
    let network = values.text("network").unwrap_or("registries");
    if !matches!(network, "registries" | "open") {
        return Err(usage("--network must be registries or open"));
    }
    let mut spec = Spec::new();
    spec.insert("network".into(), network.into());
    if values.has("no-share") {
        spec.insert("shareable".into(), false.into());
    }
    if let Some(cpus) = text("cpus") {
        spec.insert("vcpus".into(), positive_int(&cpus, "--cpus")?.into());
    }
    if let Some(memory) = text("memory") {
        spec.insert("memoryMb".into(), memory_mb(&memory)?.into());
    }
    if let Some(disk) = text("disk") {
        spec.insert("diskGb".into(), disk_gb(&disk)?.into());
    }
    let image = values
        .text("image")
        .map(str::to_owned)
        .or_else(|| config::env("KYORA_VMS_IMAGE"));
    if let Some(image) = image {
        if !is_image(&image) {
            return Err(usage(
                "--image must be a short lowercase name, e.g. desktop",
            ));
        }
        spec.insert("image".into(), image.into());
    }
    if values.has("no-wait") && values.has("wait") {
        return Err(usage("--wait and --no-wait don't go together"));
    }
    let git_depth = match values.text("git-depth") {
        None => DEFAULT_DEPTH,
        Some("0") => 0,
        Some(depth) => positive_int(depth, "--git-depth")?,
    };
    let checkpoint_seconds = match text("checkpoint") {
        Some(every) => parse_seconds(&every, "--checkpoint")?,
        None => CHECKPOINT_EVERY_S,
    };
    if checkpoint_seconds < CHECKPOINT_MIN_S {
        return Err(usage(format!(
            "--checkpoint must be at least {CHECKPOINT_MIN_S}s"
        )));
    }
    let wait = match values.text("wait") {
        _ if values.has("no-wait") => 0,
        Some(wait) => parse_seconds(wait, "--wait")?,
        None => DEFAULT_WAIT_S,
    };
    Ok(up::Options {
        repo: values.text("repo").unwrap_or(".").to_owned(),
        session: text("session"),
        agent,
        name: name.filter(|name| !name.is_empty()),
        spec,
        wait,
        ttl_seconds: match text("ttl") {
            Some(ttl) => parse_seconds(&ttl, "--ttl")?,
            None => DEFAULT_TTL_S,
        },
        prompt: text("prompt"),
        permission_mode: values
            .text("permission-mode")
            .unwrap_or(up::PERMISSION_MODE)
            .to_owned(),
        model: text("model"),
        checkpoint_seconds,
        git_depth,
        copy_credentials: text("unsafe-copy-credentials"),
        json: values.has("json"),
    })
}

async fn credentials(api: &Api, values: &Values, rest: &[String]) -> Result<i32> {
    if rest.len() > 1 {
        return Err(usage(format!("unexpected {}", rest[1..].join(" "))));
    }
    let provider = Agent::from_id(values.text("provider").unwrap_or("claude"))
        .ok_or_else(|| usage("--provider must be claude or codex"))?;
    let slots = values.list("slot").unwrap_or_default();
    let json = values.has("json");
    let force = values.has("force");
    match rest.first().map(String::as_str) {
        Some("sync") => {
            let kind = match (values.has("setup-token"), values.has("api-key")) {
                (true, true) => {
                    return Err(usage("--setup-token and --api-key don't go together"));
                }
                (true, false) => Some(("oauth-token", "setup-token")),
                (false, true) => Some(("api-key", "api-key")),
                (false, false) => None,
            };
            let stdin = match kind {
                Some((kind, option)) => {
                    let name = given(values, "name").ok_or_else(|| {
                        usage(format!("--{option} needs --name for the credential"))
                    })?;
                    Some((kind, name))
                }
                None => None,
            };
            let all = values.has("all");
            if stdin.is_none() && slots.is_empty() && !all {
                return Err(usage("creds sync needs --slot NAME (repeatable) or --all"));
            }
            if all && !slots.is_empty() {
                return Err(usage("--all and --slot don't go together"));
            }
            let options = creds::Sync {
                provider,
                slots: slots.to_vec(),
                all,
                allow_live: values.has("allow-live"),
                force,
                stdin,
                json,
            };
            creds::sync(api, &options).await
        }
        Some("list") => creds::list(api, json).await,
        Some(action @ ("return" | "rm")) if slots.is_empty() => {
            Err(usage(format!("creds {action} needs --slot NAME")))
        }
        Some("return") => creds::give_back(api, provider, slots, force, json).await,
        Some("rm") => creds::remove(api, provider, slots).await,
        _ => Err(usage("usage: kyora session creds sync|list|return|rm")),
    }
}
