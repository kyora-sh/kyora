mod help;
mod slots;
mod status;
mod tokens;
mod usage;

use crate::args::{self, Opt, flag, text};
use crate::env;
use crate::error::{Error, Result};
use crate::providers::{self, PROVIDERS, Provider};
use crate::store::{read_private, write_private};
use crate::types::ProviderId;

const SHARED: [Opt; 8] = [
    flag("json"),
    flag("refresh"),
    flag("no-renew"),
    flag("force"),
    flag("private"),
    flag("reveal"),
    flag("yes").short('y'),
    flag("help").short('h'),
];

const TOKENS: [Opt; 6] = [
    flag("local"),
    flag("detailed"),
    text("since"),
    text("until"),
    text("prices"),
    text("project"),
];

const WINDOW: [&str; 4] = ["since", "until", "prices", "project"];

pub fn die<T>(message: impl Into<String>) -> Result<T> {
    Err(Error::new(message))
}

/// a part of the TypeScript CLI this build has not got yet
fn not_native<T>(words: &str) -> Result<T> {
    eprintln!("[kyora] kyora switch {words} is not in this native build yet");
    std::process::exit(125);
}

/// the flags a command takes
struct Flags {
    json: bool,
    refresh: bool,
    force: bool,
    yes: bool,
    tokens: tokens::Flags,
}

/// the stored private setting; settings that can't be read fail closed, with a note on how to fix them
fn stored_privacy() -> bool {
    match read_private() {
        Ok(private) => private == Some(true),
        Err(error) => {
            let program = env::program();
            env::note(format!(
                "{error}: private mode assumed; `{program} private on|off` rewrites it"
            ));
            true
        }
    }
}

const PRIVATE_ON: &str = "on: accounts show their plan only (--reveal for one command)";

fn private(value: Option<&str>) -> Result<()> {
    let on = match value {
        None => {
            let state = if stored_privacy() { PRIVATE_ON } else { "off" };
            env::println(format!("private mode is {state}"));
            return Ok(());
        }
        Some("on") => true,
        Some("off") => false,
        Some(other) => return die(format!("private takes on or off, not \"{other}\"")),
    };
    write_private(on)?;
    env::println(format!(
        "private mode {}",
        if on { PRIVATE_ON } else { "off" }
    ));
    Ok(())
}

fn run_provider(provider: &'static dyn Provider, args: &[String], flags: &Flags) -> Result<()> {
    let id = provider.id().name();
    let command = args.first().map_or("list", String::as_str);
    let named = |at: usize, missing: &str| match args.get(at) {
        Some(name) => Ok(name.as_str()),
        None => die(missing),
    };
    match command {
        "save" => slots::save(provider, named(1, "save needs a slot name")?, flags.force),
        "load" | "use" => slots::load(provider, named(1, "load needs a slot name")?, flags.force),
        "list" | "ls" => slots::list(provider, flags.json),
        "usage" => usage::usage(&[provider], flags.json, flags.refresh, false),
        "refresh" => usage::usage(&[provider], flags.json, true, true),
        "sync" => status::sync(&[provider]),
        "rm" | "remove" | "delete" => {
            slots::remove(provider, named(1, "rm needs a slot name")?, flags.yes)
        }
        "rename" => {
            let from = named(1, "rename needs the current name")?;
            slots::rename(provider, from, named(2, "rename needs the new name")?)
        }
        "clear" | "signout" => slots::clear(provider, flags.force),
        "tokens" => tokens::tokens(&[provider], flags.json, &flags.tokens),
        "team" if provider.id() == ProviderId::Muse => {
            let name = named(1, "team needs a slot name")?;
            slots::team(provider, name, args.get(2).map(String::as_str))
        }
        "team" => die("team is a muse command"),
        "web-login" | "web-logout" => {
            let name = named(1, &format!("{command} needs a slot name"))?;
            if !provider.web_session() {
                return die(format!("{command} is not available for {id}"));
            }
            if command == "web-login" {
                return not_native(&format!("{id} web-login"));
            }
            slots::web_logout(provider, name)
        }
        _ => die(format!(
            "unknown {id} command \"{command}\"; run `{} --help`",
            env::program()
        )),
    }
}

pub fn run(argv: &[String]) -> Result<()> {
    let options = [&SHARED[..], &TOKENS[..]].concat();
    let parsed = args::parse(argv, &options, true).map_err(Error::new)?;
    let (values, positionals) = (parsed.values, parsed.positionals);
    let at = |index: usize| positionals.get(index).map(String::as_str);
    let provider = at(0).and_then(ProviderId::of);
    let verb = if provider.is_some() { at(1) } else { at(0) };

    // options of `tokens` alone are unknown ones anywhere else
    if verb != Some("tokens") && TOKENS.iter().any(|option| values.has(option.name)) {
        args::parse(argv, &SHARED, true).map_err(Error::new)?;
    }
    if values.has("help") {
        env::println(help::HELP.replace("kyora-switch", env::program()));
        return Ok(());
    }
    if values.has("detailed") && WINDOW.iter().any(|name| values.has(name)) {
        return die(
            "--detailed splits by stored account; a window (--since) reports per model, hour and session instead",
        );
    }
    if values.has("private") && values.has("reveal") {
        return die("--private and --reveal contradict each other");
    }
    // --no-renew is accepted and changes nothing: usage never renews a login
    if values.has("no-renew") && (values.has("refresh") || verb == Some("refresh")) {
        return die("--no-renew and refresh contradict each other");
    }

    let head = at(0).unwrap_or("status");
    if head == "private" {
        return private(at(1));
    }
    let stored = || match env::var("KYORA_SWITCH_PRIVATE").as_deref() {
        Some("1") => true,
        Some("0") => false,
        _ => stored_privacy(),
    };
    env::set_private(!values.has("reveal") && (values.has("private") || stored()));

    let flags = Flags {
        json: values.has("json"),
        refresh: values.has("refresh"),
        force: values.has("force"),
        yes: values.has("yes"),
        tokens: tokens::Flags {
            local: values.has("local"),
            detailed: values.has("detailed"),
            window: WINDOW.map(|name| values.text(name).map(str::to_owned)),
        },
    };
    if let Some(id) = provider {
        return run_provider(providers::by_id(id), &positionals[1..], &flags);
    }
    match head {
        "help" => {
            env::println(help::HELP.replace("kyora-switch", env::program()));
            Ok(())
        }
        "tokens" => tokens::tokens(&PROVIDERS, flags.json, &flags.tokens),
        "status" => status::status(flags.json),
        "usage" => usage::usage(&PROVIDERS, flags.json, flags.refresh, false),
        "refresh" => usage::usage(&PROVIDERS, flags.json, true, false),
        "sync" => status::sync(&PROVIDERS),
        "doctor" => status::doctor(),
        _ => die(format!(
            "unknown command \"{head}\"; run `{} --help`",
            env::program()
        )),
    }
}
