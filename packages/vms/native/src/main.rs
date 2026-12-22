mod commands;
mod core;

use std::path::Path;

fn main() {
    let mut argv = std::env::args_os().map(|arg| arg.to_string_lossy().into_owned());
    let program = argv.next().unwrap_or_default();
    let mut args: Vec<String> = argv.collect();
    // `kyora-vms <args…>`, the deprecated name, is `kyora vms <args…>`
    if Path::new(&program)
        .file_stem()
        .is_some_and(|stem| stem == "kyora-vms")
    {
        core::output::set_note_name("kyora-vms");
        args.insert(0, "vms".into());
    }
    std::process::exit(commands::run(args));
}
