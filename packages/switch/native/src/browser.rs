use crate::env;
use crate::error::{Error, Result};
use crate::fsx::{self, PRIVATE_FILE, write_atomic};
use crate::json::{self, Object, Value, json};
use crate::process::alive;
use crate::web_session::{Asked, Session, Site};
use reqwest::Url;
#[cfg(unix)]
use signal_hook::{
    consts::{SIGHUP, SIGINT, SIGTERM},
    flag,
};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

const MAC_APPS: [&str; 2] = [
    "Google Chrome.app/Contents/MacOS/Google Chrome",
    "Chromium.app/Contents/MacOS/Chromium",
];
const MAC_LATER: [&str; 2] = [
    "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "Brave Browser.app/Contents/MacOS/Brave Browser",
];
const LINUX_BINS: [&str; 4] = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
];
const LINUX_LATER: [&str; 3] = ["microsoft-edge", "microsoft-edge-stable", "brave-browser"];

pub const NO_BROWSER: &str = "web-login needs Google Chrome or Chromium (Firefox cannot hand the session back): install one, or run `bunx playwright install chromium`, or point KYORA_SWITCH_BROWSER at a Chromium-family browser's executable";

fn first(mut paths: impl Iterator<Item = PathBuf>) -> Option<PathBuf> {
    paths.find(|path| path.exists())
}

/// the newest Chromium a Playwright install downloaded, never its headless shell
fn playwright() -> Option<PathBuf> {
    let mac = cfg!(target_os = "macos");
    let cache = if mac {
        "Library/Caches/ms-playwright"
    } else {
        ".cache/ms-playwright"
    };
    let root = env::filled("PLAYWRIGHT_BROWSERS_PATH").map(PathBuf::from);
    let root = root.unwrap_or_else(|| env::join(env::home(), cache));
    let names = fsx::names(&root).ok()?;
    let mut revisions: Vec<(u64, String)> = names
        .into_iter()
        .filter_map(|name| Some((name.strip_prefix("chromium-")?.parse().ok()?, name)))
        .collect();
    revisions.sort_by_key(|(revision, _)| std::cmp::Reverse(*revision));
    let inside: Vec<String> = if mac {
        let apps = [
            "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "Chromium.app/Contents/MacOS/Chromium",
        ];
        let dirs = ["chrome-mac-arm64", "chrome-mac", "chrome-mac-x64"];
        dirs.iter()
            .flat_map(|dir| apps.map(|app| format!("{dir}/{app}")))
            .collect()
    } else {
        vec!["chrome-linux64/chrome".into(), "chrome-linux/chrome".into()]
    };
    let paths = revisions.iter().flat_map(|(_, name)| {
        let revision = root.join(name);
        inside.iter().map(move |path| revision.join(path))
    });
    first(paths)
}

/// Firefox has no DevTools protocol to read the session back with, so it is never used
fn usable(path: PathBuf) -> Option<PathBuf> {
    let firefox = |path: &Path| {
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase();
        name.contains("firefox")
    };
    let real = fs::canonicalize(&path).ok()?;
    (real.is_file() && !firefox(&path) && !firefox(&real)).then_some(path)
}

/// a Chromium-family browser to log in with: KYORA_SWITCH_BROWSER, else Chrome or Chromium, else Playwright's Chromium,
/// else Edge or Brave
pub fn find() -> Option<PathBuf> {
    if let Some(own) = env::filled("KYORA_SWITCH_BROWSER") {
        return usable(own.into());
    }
    if cfg!(target_os = "macos") {
        let dirs = [
            PathBuf::from("/Applications"),
            env::join(env::home(), "Applications"),
        ];
        let apps = |names: [&'static str; 2]| {
            first(
                names
                    .iter()
                    .flat_map(|name| dirs.iter().map(move |dir| dir.join(name))),
            )
        };
        return apps(MAC_APPS)
            .or_else(playwright)
            .or_else(|| apps(MAC_LATER));
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dirs: Vec<PathBuf> = std::env::split_paths(&path)
        .filter(|dir| !dir.as_os_str().is_empty())
        .collect();
    let bins = |names: &[&str]| {
        first(
            names
                .iter()
                .flat_map(|name| dirs.iter().map(move |dir| dir.join(name))),
        )
    };
    bins(&LINUX_BINS)
        .or_else(playwright)
        .or_else(|| bins(&LINUX_LATER))
}

/// how long one DevTools call, and each step of stopping the browser, may take
const GRACE: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_secs(2);
const TIMEOUT: Duration = Duration::from_secs(600);

const CLOSED: &str = "the browser was closed before the login finished";

/// the DevTools protocol over a pipe, one NUL-terminated JSON message each: no port, so no other process or user can
/// reach the browser
struct DevTools {
    input: ChildStdin,
    answers: Receiver<Object>,
    next: u64,
}

impl DevTools {
    fn new(child: &mut Child) -> Option<Self> {
        let (input, output) = (child.stdin.take()?, child.stdout.take()?);
        let (send, answers) = channel();
        thread::spawn(move || {
            for message in BufReader::new(output).split(0) {
                let Ok(message) = message else {
                    break;
                };
                let message = json::parse_object(&String::from_utf8_lossy(&message));
                if message.is_some_and(|message| send.send(message).is_err()) {
                    break;
                }
            }
        });
        Some(Self {
            input,
            answers,
            next: 1,
        })
    }

    fn call(&mut self, method: &str) -> Result<Object> {
        let id = self.next;
        self.next += 1;
        let message = json::compact(&json!({ "id": id, "method": method, "params": {} }));
        let end = Instant::now() + GRACE;
        let sent = self.input.write_all(format!("{message}\0").as_bytes());
        sent.and_then(|()| self.input.flush())
            .map_err(|_| Error::new(CLOSED))?;
        loop {
            let mut answer = match self
                .answers
                .recv_timeout(end.saturating_duration_since(Instant::now()))
            {
                Ok(answer) => answer,
                Err(RecvTimeoutError::Disconnected) => return Err(Error::new(CLOSED)),
                Err(RecvTimeoutError::Timeout) => {
                    return Err(Error::new(format!("the browser did not answer {method}")));
                }
            };
            if answer.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(error) = answer.get("error").filter(|error| !error.is_null()) {
                let why = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error");
                return Err(Error::new(format!("browser refused: {why}")));
            }
            return Ok(match answer.remove("result") {
                Some(Value::Object(result)) => result,
                _ => Object::new(),
            });
        }
    }
}

const PROFILE: &str = "kyora-switch-web-";
const OWNER: &str = "kyora-switch.pid";

/// deletes the throwaway profiles of web-logins that died before their own cleanup
fn sweep(root: &Path) {
    for name in fsx::names(root).unwrap_or_default() {
        let dir = root.join(&name);
        let Some(info) = fs::symlink_metadata(&dir)
            .ok()
            .filter(|_| name.starts_with(PROFILE))
        else {
            continue;
        };
        if !own(&info) {
            continue;
        }
        let owner = fsx::read_text(&dir.join(OWNER)).ok().flatten();
        let owner = owner.and_then(|owner| owner.trim().parse::<i32>().ok());
        let keep = match owner {
            Some(owner) => owner > 0 && alive(owner),
            // one with no owner may be starting right now
            None => info.modified().is_ok_and(|at| {
                at.elapsed()
                    .is_ok_and(|age| age < Duration::from_secs(3600))
            }),
        };
        if !keep {
            let _ = fsx::remove_dir(&dir);
        }
    }
}

#[cfg(unix)]
fn own(info: &fs::Metadata) -> bool {
    std::os::unix::fs::MetadataExt::uid(info) == nix::unistd::getuid().as_raw()
}

#[cfg(not(unix))]
fn own(_info: &fs::Metadata) -> bool {
    false
}

/// the browser and its throwaway profile: closed and deleted whatever happens
struct Browser {
    child: Child,
    tools: Option<DevTools>,
}

impl Browser {
    /// a shell hands the browser its pipes as the file descriptors it takes the protocol on, and becomes the browser
    fn open(browser: &Path, profile: &Path, page: &Url) -> Result<Self> {
        let mut data = std::ffi::OsString::from("--user-data-dir=");
        data.push(profile);
        let spawned = Command::new("/bin/sh")
            .args(["-c", "exec \"$@\" 3<&0 4>&1 </dev/null >/dev/null", "sh"])
            .arg(browser)
            .arg(data)
            .args([
                "--remote-debugging-pipe",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-sync",
                "--new-window",
            ])
            .arg(page.as_str())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        let mut child = spawned.map_err(|error| Error::io(&error, "spawn", browser))?;
        let tools = DevTools::new(&mut child);
        Ok(Self { child, tools })
    }

    fn call(&mut self, method: &str) -> Result<Object> {
        match &mut self.tools {
            Some(tools) => tools.call(method),
            None => Err(Error::new(CLOSED)),
        }
    }

    fn exited(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    fn stopped(&mut self) -> bool {
        let end = Instant::now() + GRACE;
        while !self.exited() {
            if Instant::now() >= end {
                return false;
            }
            sleep(Duration::from_millis(20));
        }
        true
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        if !self.exited() {
            let _ = self.call("Browser.close");
        }
        self.tools = None;
        if self.stopped() {
            return;
        }
        terminate(&self.child);
        if !self.stopped() {
            let _ = self.child.kill();
            self.stopped();
        }
    }
}

#[cfg(unix)]
fn terminate(child: &Child) {
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;
    let _ = kill(Pid::from_raw(child.id() as i32), Signal::SIGTERM);
}

#[cfg(not(unix))]
fn terminate(_child: &Child) {}

struct Profile(PathBuf);

impl Profile {
    #[cfg(unix)]
    fn new(root: &Path) -> Result<Self> {
        let template = root.join(format!("{PROFILE}XXXXXX"));
        let made = nix::unistd::mkdtemp(&template);
        let profile = Self(made.map_err(|error| Error::io(&error.into(), "mkdtemp", &template))?);
        let owner = format!("{}\n", std::process::id());
        write_atomic(&profile.0.join(OWNER), &owner, Some(PRIVATE_FILE))?;
        Ok(profile)
    }

    #[cfg(not(unix))]
    fn new(_root: &Path) -> Result<Self> {
        Err(Error::new("web-login does not work on this platform yet"))
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        // a browser that just stopped may still be writing to it
        for _ in 0..5 {
            if fsx::remove_dir(&self.0).is_ok() {
                return;
            }
            sleep(Duration::from_millis(200));
        }
        let _ = fsx::remove_dir(&self.0);
    }
}

/// a signal that would stop this process waits until the browser is closed and its profile deleted
#[derive(Default)]
struct Interruption {
    asked: Arc<AtomicBool>,
    over: Arc<AtomicBool>,
}

impl Interruption {
    fn new() -> Result<Self> {
        let new = Self::default();
        #[cfg(unix)]
        for signal in [SIGINT, SIGTERM, SIGHUP] {
            // past the login a signal does again what it does without a handler
            flag::register_conditional_default(signal, Arc::clone(&new.over))
                .and_then(|_| flag::register(signal, Arc::clone(&new.asked)))
                .map_err(|error| Error::new(error.to_string()))?;
        }
        Ok(new)
    }
}

impl Drop for Interruption {
    fn drop(&mut self) {
        self.over.store(true, Ordering::Relaxed);
    }
}

/// opens a browser on a fresh temporary profile at the site, waits while the user logs in by hand, and returns the site's
/// cookies once the site accepts them. Nothing here types into the page
pub fn log_in(site: &Site, browser: &Path) -> Result<Session> {
    let page = Url::parse(site.origin).map_err(|error| Error::new(error.to_string()))?;
    let end = Instant::now() + TIMEOUT;
    let temp = std::env::temp_dir();
    sweep(&temp);
    let interrupted = Interruption::new()?;
    let profile = Profile::new(&temp)?;
    let mut browser = Browser::open(browser, &profile.0, &page)?;
    let version = browser.call("Browser.getVersion")?;
    let agent = version.get("userAgent").and_then(Value::as_str);
    let host = page.host_str().unwrap_or_default();
    env::note(format!(
        "log in to {host} in the browser window; kyora-switch never types into it and waits up to 10 min"
    ));
    let open = |browser: &mut Browser| {
        if interrupted.asked.load(Ordering::Relaxed) {
            return Err(Error::new("interrupted; nothing saved"));
        }
        if browser.exited() {
            Err(Error::new(CLOSED))
        } else {
            Ok(())
        }
    };
    let mut refused = None;
    while Instant::now() < end {
        open(&mut browser)?;
        let held = browser.call("Storage.getCookies")?;
        open(&mut browser)?;
        let held = held.get("cookies").and_then(Value::as_array);
        let session = Session::kept(site, held.map_or(&[], Vec::as_slice), agent);
        let cookies = session.fingerprint();
        if session.live(site, site.probe) && refused.as_ref() != Some(&cookies) {
            let answer = session.ask(site);
            open(&mut browser)?;
            match answer {
                Asked::Accepted => return Ok(session),
                Asked::Refused => refused = Some(cookies),
                Asked::Failed => {}
            }
        }
        sleep(POLL);
    }
    Err(Error::new(format!(
        "no login within {} s",
        TIMEOUT.as_secs()
    )))
}
