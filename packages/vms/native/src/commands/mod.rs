mod account;
pub mod groups;
mod help;
mod images;
mod mcp;
mod publish;
mod sessions;
mod switch;
mod vms;

use crate::core::output::{self, Error, FAILED, Result, note};
use crate::core::update;
use groups::Group;

/// runs `kyora <args…>` and returns its exit code
pub fn run(args: Vec<String>) -> i32 {
    let notice = update::notice(&args);
    let code = if args
        .first()
        .and_then(|name| groups::find(name))
        .is_some_and(|spelling| spelling.group == Group::Switch)
    {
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
    let (name, rest) = match args.split_first() {
        Some((name, rest)) => (name.as_str(), rest),
        None => ("", args),
    };
    let Some(spelling) = groups::find(name) else {
        return Err(Error::usage("kyora", format!("unknown command \"{name}\"")));
    };
    // a completion runs at every Tab: a note would land in the middle of the line being typed
    if let Some(deprecated) = spelling.deprecated
        && rest.first().is_none_or(|verb| verb != "__complete")
    {
        note(deprecated);
    }
    match spelling.group {
        Group::Vms => vms::main(rest).await,
        Group::Account => vms::main(args).await,
        Group::Deploys => publish::deploys(name, rest).await,
        Group::Support => publish::support(rest).await,
        Group::Top => vms::sandbox::top(rest).await,
        Group::Pages => publish::pages(name, rest).await,
        Group::Mcp => mcp::main(rest).await,
        Group::Sessions => sessions::main(name, rest).await,
        Group::Images => images::main(rest).await,
        // it runs outside the async runtime, from `run`
        Group::Switch => Ok(switch::run(rest.to_vec())),
        Group::Update => update::main(rest).await,
        Group::UpdateCheck => update::check().await,
        Group::Help if name == "help" && rest.first().is_some_and(|topic| topic == "session") => {
            sessions::main("session", &["--help".to_owned()]).await
        }
        Group::Help => help::kyora(),
        Group::Version => help::version(),
    }
}
