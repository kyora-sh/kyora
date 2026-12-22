use super::config::env;
use std::path::PathBuf;
use std::process::{Command, Stdio};

/// `program` on PATH, as a shell would find it; a path is taken as it is
pub fn which(program: &str) -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if program.contains('/') {
        vec![program.into()]
    } else {
        std::env::split_paths(&std::env::var_os("PATH")?)
            .filter(|dir| !dir.as_os_str().is_empty())
            .map(|dir| dir.join(program))
            .collect()
    };
    candidates.into_iter().find(|path| {
        path.metadata().is_ok_and(|file| {
            #[cfg(unix)]
            let runs = std::os::unix::fs::PermissionsExt::mode(&file.permissions()) & 0o111 != 0;
            #[cfg(not(unix))]
            let runs = true;
            file.is_file() && runs
        })
    })
}

/// `$BROWSER` when set ("none" for never), else the desktop's own. Best effort: the URL is printed either way
pub fn open(url: &str) -> bool {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return false;
    }
    let program = match std::env::var("BROWSER") {
        Ok(browser) if browser.is_empty() || browser == "none" => return false,
        Ok(browser) => browser,
        Err(_) if cfg!(target_os = "macos") => "open".into(),
        Err(_)
            if cfg!(target_os = "linux")
                && (env("DISPLAY").is_some() || env("WAYLAND_DISPLAY").is_some()) =>
        {
            "xdg-open".into()
        }
        Err(_) => return false,
    };
    let Some(program) = which(&program) else {
        return false;
    };
    let mut command = Command::new(program);
    command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    command.spawn().is_ok()
}
