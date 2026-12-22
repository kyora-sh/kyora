use super::options::parse_env;
use super::stream::{self, Command, Deadline, Options};
use super::{Ctx, usage};
use crate::core::args::Values;
use crate::core::interrupt::Interrupt;
use crate::core::names::resolve_target;
use crate::core::output::{Error, Result, note};
use crate::core::units::parse_seconds;
use std::io::Read;

/// where uploads land and commands start
pub const WORK: &str = "/work";

/// a command in a sandbox that stays: given up on at its deadline, it is killed and the sandbox left as it is
pub async fn exec(ctx: &Ctx) -> Result<i32> {
    let (id, rest) = match ctx.positionals.split_first() {
        Some((id, rest)) if !id.is_empty() => (id, rest),
        _ => {
            return Err(usage(
                "exec needs a sandbox id: kyora vms exec <id> -- <cmd…>",
            ));
        }
    };
    let command = command(&ctx.values, words(ctx, rest)?).await?;
    let id = resolve_target(&ctx.api, id).await?;
    let interrupt = Interrupt::new();
    let options = Options {
        json: ctx.json,
        cancel: Some(interrupt.token()),
        deadline: Deadline::of(&command),
        ..Options::default()
    };
    match stream::run(&ctx.api, &id, command, options).await {
        Ok(outcome) => {
            if let Some(error) = outcome.error {
                note(error);
            }
            Ok(outcome.code)
        }
        Err(error) => interrupt.code().ok_or(error),
    }
}

/// the remote command's words: what follows `--`, else the positionals left over
pub fn words(ctx: &Ctx, rest: &[String]) -> Result<Vec<String>> {
    match &ctx.tail {
        Some(_) if !rest.is_empty() => {
            Err(usage(format!("unexpected {} before --", rest.join(" "))))
        }
        Some(tail) => Ok(tail.clone()),
        None => Ok(rest.to_vec()),
    }
}

/// a command with what --cwd, --env, --timeout and --stdin say about it
pub async fn command(values: &Values, cmd: Vec<String>) -> Result<Command> {
    if cmd.is_empty() {
        return Err(usage(
            "no command: put it after --, e.g. `kyora vms run -- cargo build --release`",
        ));
    }
    let given = |name: &str| values.text(name).filter(|value| !value.is_empty());
    let cwd = given("cwd").map_or_else(|| Ok(WORK.to_owned()), remote_path)?;
    let env = parse_env(values)?;
    let timeout_seconds = given("timeout")
        .map(|timeout| parse_seconds(timeout, "--timeout"))
        .transpose()?;
    let stdin = if values.has("stdin") {
        Some(read_stdin().await?)
    } else {
        None
    };
    Ok(Command {
        cmd,
        cwd: Some(cwd),
        env,
        timeout_seconds,
        stdin,
        ..Command::default()
    })
}

async fn read_stdin() -> Result<String> {
    let read = tokio::task::spawn_blocking(|| {
        let mut bytes = Vec::new();
        stream::retried(|| std::io::stdin().read_to_end(&mut bytes)).map(|_| bytes)
    });
    let bytes = read
        .await
        .map_err(|error| Error::failed(error.to_string()))??;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// `target/release/app` is `/work/target/release/app`; the guest only serves /work and /tmp
pub fn remote_path(path: &str) -> Result<String> {
    let mut parts = if path.starts_with('/') {
        Vec::new()
    } else {
        vec!["work"]
    };
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_paths_stay_where_the_guest_serves_them() {
        for (path, expected) in [
            ("target/release/app", Some("/work/target/release/app")),
            ("/work/a//b/./c/", Some("/work/a/b/c")),
            ("../tmp/x", Some("/tmp/x")),
            ("/tmp", Some("/tmp")),
            (".", Some("/work")),
            ("..", None),
            ("/etc/passwd", None),
            ("/workspace", None),
            ("/work/../etc", None),
        ] {
            assert_eq!(remote_path(path).ok().as_deref(), expected, "{path}");
        }
    }
}
