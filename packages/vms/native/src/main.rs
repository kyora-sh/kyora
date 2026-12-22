mod commands;
mod core;

use commands::groups;
use std::path::Path;

fn main() {
    #[cfg(windows)]
    core::exit::on_ctrl_c();
    let mut argv = std::env::args_os().map(|arg| arg.to_string_lossy().into_owned());
    let program = argv.next().unwrap_or_default();
    let mut args: Vec<String> = argv.collect();
    let stem = Path::new(&program)
        .file_stem()
        .and_then(|stem| stem.to_str());
    if let Some((name, group)) = stem.and_then(groups::program) {
        core::output::set_note_name(name);
        args.insert(0, group.name().into());
    }
    core::exit::exit(commands::run(args));
}
