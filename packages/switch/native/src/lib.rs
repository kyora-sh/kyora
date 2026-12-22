//! `kyora switch`: stores the logins of agent CLIs in slots and puts them back.

#[allow(dead_code)]
#[path = "../../../vms/native/src/core/args.rs"]
mod args;
mod backoff;
mod browser;
mod commands;
mod data_collection;
mod date;
mod env;
mod error;
mod fsx;
mod history;
mod identity;
pub mod json;
mod keychain;
mod lock;
mod process;
mod providers;
mod quota;
mod renewal;
mod store;
mod sync;
mod tokens;
mod types;
mod web_session;

pub use fsx::plain_path;

/// runs `kyora switch` with the arguments after its name, naming itself `name` in help and hints
pub fn run(args: Vec<String>, name: &str) -> i32 {
    env::set_program(name);
    match commands::run(&args) {
        Ok(()) => i32::from(env::failed()),
        Err(error) => {
            env::note(error);
            2
        }
    }
}
