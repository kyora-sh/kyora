mod basic;
mod exec;
pub mod options;
mod run;
pub mod sandbox;
mod shell;
pub mod transfer;

use super::groups::Group;
use super::{account, help, images};
use crate::core::args::{self, Opt, Values, flag, text};
use crate::core::client::Api;
use crate::core::config::{self, Config};
use crate::core::names::sandbox_args;
use crate::core::output::{Error, Result, note};
use std::io::{IsTerminal, stdin, stdout};

const OPTIONS: &[Opt] = &[
    text("dir"),
    text("network"),
    text("allow").multiple(),
    flag("no-share"),
    text("socket"),
    text("xauthority"),
    text("quality"),
    text("mode"),
    text("keys"),
    text("record"),
    text("segment-seconds"),
    flag("no-registries"),
    flag("none"),
    text("image"),
    text("os"),
    text("arch"),
    flag("stealth"),
    text("cpus"),
    text("allocated-cpus"),
    text("cpu-limit"),
    text("max-memory"),
    flag("autoscale"),
    text("size"),
    text("memory"),
    text("disk"),
    text("ttl"),
    text("idle"),
    text("wait"),
    flag("no-wait"),
    flag("strict"),
    text("timeout"),
    text("env").short('e').multiple(),
    text("cwd"),
    flag("stdin"),
    text("out").short('o').multiple(),
    text("to"),
    text("dcv"),
    text("page"),
    text("cidr"),
    text("private-network").multiple(),
    flag("keep"),
    text("dest"),
    flag("no-git"),
    flag("git"),
    text("git-depth"),
    text("git-base"),
    text("shards"),
    text("node"),
    flag("all"),
    flag("yes"),
    text("url"),
    text("org"),
    text("display"),
    text("region"),
    text("scale"),
    flag("screenshot"),
    text("modifiers"),
    text("repeat"),
    text("name"),
    text("from"),
    text("file"),
    text("package").multiple(),
    flag("private"),
    flag("public"),
    flag("trusted"),
    flag("view"),
    flag("control"),
    flag("list"),
    text("kill"),
    text("revoke"),
    flag("open"),
    flag("no-open"),
    flag("stop"),
    flag("clipboard"),
    flag("full"),
    flag("no-resume"),
    text("label").multiple(),
    flag("json"),
    flag("help").short('h'),
    flag("version").short('v'),
];

const SANDBOX: &[&str] = &[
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
    "image",
    "display",
    "region",
    "strict",
    "wait",
    "no-wait",
];
const COMMAND: &[&str] = &["timeout", "env", "cwd", "stdin"];

/// which flags each verb takes, so a typo'd or misplaced flag fails loudly instead of doing nothing
fn flags(verb: &str) -> Option<&'static [&'static [&'static str]]> {
    Some(match verb {
        "usage" => &[],
        "run" => &[
            &["name"],
            SANDBOX,
            &["os", "private-network"],
            COMMAND,
            &[
                "dir",
                "no-git",
                "git",
                "git-depth",
                "git-base",
                "shards",
                "out",
                "to",
                "keep",
            ],
        ],
        "create" => &[
            SANDBOX,
            &["os", "arch", "stealth", "private-network", "name", "open"],
        ],
        "new" => &[
            SANDBOX,
            &["private-network", "name", "env", "cwd", "clipboard"],
        ],
        "attach" => &[&["view", "clipboard"]],
        "rename" => &[],
        "ttl" => &[],
        "completion" => &[],
        "__complete" => &[],
        "resize" => &[&["disk"]],
        "network" => &[&["allow", "no-registries", "none"]],
        "snapshot" => &[SANDBOX, &["name", "full", "no-resume"]],
        "snapshots" => &[SANDBOX, &["name", "full", "no-resume"]],
        "restore" => &[SANDBOX, &["name", "no-resume"]],
        "ls" => &[&["label"]],
        "exec" => &[COMMAND],
        "push" => &[&["dest", "no-git", "git", "git-depth", "git-base", "shards"]],
        "pull" => &[&["to"]],
        "rm" => &[&["all", "yes"]],
        "health" => &[],
        "images" => &[&[
            "node", "all", "name", "region", "from", "file", "package", "allow",
        ]],
        "image" => &[&["name", "region", "from", "file", "package", "allow"]],
        "nodes" => &[],
        "regions" => &[],
        "screenshot" => &[&["out", "region", "scale"]],
        "computer" => &[&["out", "screenshot", "modifiers", "repeat", "scale"]],
        "expose" => &[&["name", "private", "public", "trusted", "list"]],
        "unexpose" => &[],
        "domain" => &[&["to", "page", "dcv"]],
        "networks" => &[&["cidr"]],
        "shell" => &[&["name", "view", "list", "kill", "env", "cwd", "clipboard"]],
        "share" => &[&[
            "control",
            "ttl",
            "list",
            "revoke",
            "socket",
            "xauthority",
            "quality",
            "mode",
            "keys",
            "record",
            "segment-seconds",
        ]],
        "desktop" => &[&["no-open", "stop"]],
        "login" => &[&["url", "org"]],
        "org" => &[],
        "logout" => &[&["url"]],
        "whoami" => &[],
        _ => return None,
    })
}

/// one parsed `kyora vms <verb> …`
pub struct Ctx {
    /// the verb, with its aliases resolved
    pub verb: String,
    pub values: Values,
    pub positionals: Vec<String>,
    /// what follows `--`: the remote command, or a computer action's arguments
    #[expect(dead_code, reason = "read by exec, run, new, shell and computer")]
    pub tail: Option<Vec<String>>,
    pub json: bool,
    /// `kyora vms` alone in a terminal, which lists the sandboxes
    pub bare: bool,
    pub networks: Vec<options::PrivateNetwork>,
    pub config: Config,
    pub api: Api,
}

impl Ctx {
    pub fn positionals<const N: usize>(&self) -> [Option<&str>; N] {
        std::array::from_fn(|at| self.positionals.get(at).map(String::as_str))
    }
}

pub fn usage(message: impl Into<String>) -> Error {
    Error::usage(Group::Vms.command(), message)
}

/// `kyora vms …`, which `kyora-vms …` also is
pub async fn main(args: &[String]) -> Result<i32> {
    match args.split_first() {
        Some((group, rest)) if group == "top" => return sandbox::top(rest).await,
        Some((group, rest)) if group == "session" => {
            return super::sessions::main(group, rest).await;
        }
        Some((group, rest)) if group == "storage" => return sandbox::storage(rest).await,
        Some((group, rest)) if group == "tokens" => return sandbox::tokens(rest).await,
        _ => {}
    }
    let split = args.iter().position(|arg| arg == "--");
    let head = &args[..split.unwrap_or(args.len())];
    let tail = split.map(|at| args[at + 1..].to_vec());
    let parsed = args::parse(head, OPTIONS, true).map_err(|message| {
        let hint = if tail.is_none() {
            " (options for the remote command go after --)"
        } else {
            ""
        };
        usage(format!("{message}{hint}"))
    })?;

    let values = parsed.values;
    let mut positionals = parsed.positionals.into_iter();
    let given = positionals.next().filter(|verb| !verb.is_empty());
    if values.has("version") {
        return help::version();
    }
    let bare =
        given.is_none() && !values.has("help") && stdin().is_terminal() && stdout().is_terminal();
    let raw = match given {
        Some(verb) if verb != "help" && !values.has("help") => verb,
        None if bare => "ls".to_owned(),
        _ => return help::vms(),
    };

    let verb = match raw.as_str() {
        "ssh" => "attach",
        "list" => "ls",
        "destroy" | "delete" => "rm",
        verb => verb,
    };
    let (positionals, tail) = sandbox_args(verb, positionals.collect(), tail);
    let unknown = || {
        usage(format!(
            "unknown command \"{raw}\"; run `{} --help`",
            Group::Vms.command()
        ))
    };
    let allowed = flags(verb).ok_or_else(unknown)?;
    if let Some(name) = values
        .names()
        .find(|name| *name != "json" && !allowed.iter().any(|flags| flags.contains(name)))
    {
        return Err(usage(format!("{verb} does not take --{name}")));
    }
    if tail.is_some() && !matches!(verb, "run" | "exec" | "computer" | "shell" | "new") {
        return Err(usage(format!("{verb} takes no command after --")));
    }

    if verb == "completion" {
        return sandbox::completion(&positionals).await;
    }
    let config = config::load()?;
    if bare && config.key.is_none() {
        help::vms()?;
        note(format_args!(
            "run {} login to get started",
            Group::Vms.command()
        ));
        return Ok(0);
    }
    let ctx = Ctx {
        networks: options::private_networks(&values)?,
        verb: verb.to_owned(),
        json: values.has("json"),
        values,
        positionals,
        tail,
        bare,
        api: Api::new(&config),
        config,
    };
    match verb {
        "run" => run::run(&ctx).await,
        "exec" => exec::exec(&ctx).await,
        "push" => transfer::push_verb(&ctx).await,
        "pull" => transfer::pull_verb(&ctx).await,
        "shell" => shell::shell(&ctx).await,
        "attach" => shell::attach(&ctx).await,
        "new" => shell::new(&ctx).await,
        "create" => basic::create(&ctx).await,
        "ls" => basic::ls(&ctx).await,
        "rm" => basic::rm(&ctx).await,
        "rename" => basic::rename(&ctx).await,
        "ttl" => basic::ttl(&ctx).await,
        "resize" => basic::resize(&ctx).await,
        "health" => basic::health(&ctx).await,
        "nodes" => basic::nodes(&ctx).await,
        "regions" => basic::regions(&ctx).await,
        "usage" => basic::usage_report(&ctx).await,
        "login" => account::login(&ctx).await,
        "logout" => account::logout(&ctx).await,
        "whoami" => account::whoami(&ctx).await,
        "org" => account::org(&ctx).await,
        "image" | "images" => images::vms(&ctx).await,
        "expose" => sandbox::expose(&ctx).await,
        "unexpose" => sandbox::unexpose(&ctx).await,
        "domain" => sandbox::domain(&ctx).await,
        "snapshot" | "snapshots" | "restore" => sandbox::snapshot(&ctx).await,
        "network" => sandbox::network(&ctx).await,
        "networks" => sandbox::networks(&ctx).await,
        "share" => sandbox::share(&ctx).await,
        "desktop" => sandbox::desktop(&ctx).await,
        "screenshot" => sandbox::screenshot(&ctx).await,
        "computer" => sandbox::computer(&ctx).await,
        "__complete" => sandbox::complete(&ctx).await,
        _ => Err(unknown()),
    }
}
