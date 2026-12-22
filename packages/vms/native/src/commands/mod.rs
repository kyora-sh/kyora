mod account;
mod help;
mod images;
mod publish;
mod sessions;
mod switch;
mod vms;

use crate::core::output::{self, Error, FAILED, Result};
use crate::core::update;

/// runs `kyora <args…>` and returns its exit code
pub fn run(args: Vec<String>) -> i32 {
    let notice = update::notice(&args);
    let code = if args.first().is_some_and(|group| group == "switch") {
        switch::run(args[1..].to_vec())
    } else {
        match tokio::runtime::Runtime::new() {
            Ok(runtime) => {
                let code = runtime.block_on(async {
                    dispatch(&args).await.unwrap_or_else(|error| {
                        error.report();
                        error.exit_code()
                    })
                });
                // a read of stdin still waiting must not hold up the exit
                runtime.shutdown_background();
                code
            }
            Err(error) => {
                output::note(error);
                FAILED
            }
        }
    };
    if let Some(notice) = notice {
        notice.show();
    }
    code
}

async fn dispatch(args: &[String]) -> Result<i32> {
    let (group, rest) = match args.split_first() {
        Some((group, rest)) => (group.as_str(), rest),
        None => ("", args),
    };
    match group {
        "vms" => vms::main(rest).await,
        "login" | "logout" | "whoami" | "org" => vms::main(args).await,
        "projects" | "link" | "deploy" | "deployments" => publish::deploys(group, rest).await,
        "support" => publish::support(rest).await,
        "top" => vms::sandbox::top(rest).await,
        "publish" | "pages" => publish::pages(group, rest).await,
        "mcp" => publish::mcp(rest).await,
        "session" | "detach" | "back" => sessions::main(group, rest).await,
        "image" | "images" => images::main(rest).await,
        "update" => update::main(rest).await,
        update::CHECK => update::check().await,
        "help" if rest.first().is_some_and(|topic| topic == "session") => {
            sessions::main("session", &["--help".to_owned()]).await
        }
        "" | "help" | "--help" | "-h" => help::kyora(),
        "--version" | "-v" => help::version(),
        _ => Err(Error::usage(
            "kyora",
            format!("unknown command \"{group}\""),
        )),
    }
}
