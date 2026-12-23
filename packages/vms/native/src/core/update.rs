use super::args::{self, flag};
use super::client::body;
use super::output::{Error, FAILED, Result, note, println};
use kyora_switch::plain_path;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{ErrorKind, IsTerminal, Read, Write, stderr, stdout};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// the hidden command the notice runs in the background
pub const CHECK: &str = "__update-check";

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const RELEASES: &str = "https://api.github.com/repos/kyora-sh/kyora/releases";
const TAG: &str = "cli-v";
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// how the name of a program that windows had to keep begins
const OLD: &str = ".kyora-update-old";
const PROGRAM: &str = if cfg!(windows) { "kyora.exe" } else { "kyora" };

const HELP: &str = "kyora update: update this kyora to the newest release

usage:
  kyora update           install the newest release
  kyora update --check   only say whether there is one";

/// the release archive for this platform
const ARCHIVE: Option<&str> = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    Some("kyora-x86_64-unknown-linux-musl.tar.gz")
} else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
    Some("kyora-aarch64-unknown-linux-musl.tar.gz")
} else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
    Some("kyora-x86_64-apple-darwin.tar.gz")
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    Some("kyora-aarch64-apple-darwin.tar.gz")
} else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
    Some("kyora-x86_64-pc-windows-msvc.zip")
} else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
    Some("kyora-aarch64-pc-windows-msvc.zip")
} else {
    None
};

pub async fn main(args: &[String]) -> Result<i32> {
    let parsed = args::parse(args, &[flag("check"), flag("help").short('h')], false)
        .map_err(|message| Error::usage("kyora update", message))?;
    if parsed.values.has("help") {
        println(HELP);
        return Ok(0);
    }
    let client = client()?;
    let Some(release) = newest(&client)
        .await?
        .filter(|release| newer(&release.version, VERSION))
    else {
        println(format_args!("kyora {VERSION} is the newest version"));
        return Ok(0);
    };
    if parsed.values.has("check") {
        println(format_args!(
            "kyora {} is available (this is {VERSION}): kyora update",
            release.version
        ));
        return Ok(0);
    }
    let program = plain_path(std::env::current_exe()?.canonicalize()?);
    match Install::of(&program) {
        Install::Script => {
            let binary = download(&client, &release).await?;
            replace(&program, &binary).map_err(|error| {
                Error::failed(format!("cannot replace {}: {error}", program.display()))
            })?;
            println(format_args!(
                "kyora is now {} (was {VERSION})",
                release.version
            ));
            Ok(0)
        }
        Install::Global(command) => global_update(command),
        Install::Project(dir) => Err(Error::failed(format!(
            "this kyora is a dependency of {}: update it there",
            dir.display()
        ))),
        Install::Store => Err(Error::failed(
            "this kyora is in pnpm's store: update it with pnpm add -g kyora@latest, or in the project that uses it",
        )),
        Install::Fetched(run) => Err(Error::failed(format!(
            "this kyora was fetched to be run, not installed: run {run}kyora@{}",
            if run.ends_with(':') {
                &release.version
            } else {
                "latest"
            }
        ))),
    }
}

/// how this binary got here, which decides how it is updated
#[derive(Debug, PartialEq)]
enum Install {
    Script,
    Global([&'static str; 4]),
    Project(PathBuf),
    /// pnpm's store, which global installs and projects both link to
    Store,
    /// a runner's cache, with what runs a package from there; Deno keeps to the version it has unless one is named
    Fetched(&'static str),
}

impl Install {
    fn of(program: &Path) -> Self {
        let parts: Vec<&str> = program
            .iter()
            .map(|part| part.to_str().unwrap_or_default())
            .collect();
        let within = |names: &[&str]| {
            parts
                .windows(names.len())
                .position(|window| window == names)
        };
        let scope = parts
            .windows(2)
            .rposition(|dirs| dirs[0] == "@kyora-sh" && dirs[1].starts_with("cli-"));
        match scope {
            // Deno's cache: npm/<registry>/@kyora-sh/cli-linux-x64/0.7.1/bin/kyora
            Some(scope) if scope == 0 || parts[scope - 1] != "node_modules" => {
                return Self::Fetched("deno run -A --no-config npm:");
            }
            // Yarn's pnpm linker: node_modules/.store/@kyora-sh-cli-linux-x64-npm-0.7.1-9ef2298bea/package/bin/kyora
            None if !parts.iter().any(|dir| dir.starts_with("@kyora-sh-cli-")) => {
                return Self::Script;
            }
            _ => {}
        }
        if within(&["_npx"]).is_some() {
            return Self::Fetched("npx ");
        }
        if parts
            .iter()
            .any(|dir| dir.trim_start_matches('.').starts_with("bunx-"))
        {
            return Self::Fetched("bunx ");
        }
        // `pnpm/dlx/<hash>`, on Windows `pnpm-cache`; `xfs-6e7ac8ec/dlx-885` in the temporary folder
        for (cache, dir, run) in [("pnpm", "dlx", "pnpm dlx "), ("xfs-", "dlx-", "yarn dlx ")] {
            if parts
                .windows(2)
                .any(|dirs| dirs[0].starts_with(cache) && dirs[1].starts_with(dir))
            {
                return Self::Fetched(run);
            }
        }
        if within(&["install", "global", "node_modules"]).is_some() {
            return Self::Global(["bun", "add", "-g", "kyora@latest"]);
        }
        if within(&["yarn", "global", "node_modules"]).is_some() {
            return Self::Global(["yarn", "global", "add", "kyora@latest"]);
        }
        // `v11/links`, wherever the store itself is
        let store_version = |dir: &str| {
            dir.strip_prefix('v')
                .is_some_and(|version| version.parse::<u32>().is_ok())
        };
        if parts
            .windows(2)
            .any(|dirs| store_version(dirs[0]) && dirs[1] == "links")
        {
            return Self::Store;
        }
        if within(&["pnpm", "global"]).is_some() {
            return Self::Global(["pnpm", "add", "-g", "kyora@latest"]);
        }
        // npm's global folder holds packages only; a project has its manifest next to node_modules, or Yarn's .yarn
        let root: PathBuf = parts
            .iter()
            .take_while(|part| !matches!(**part, "node_modules" | ".yarn"))
            .collect();
        if ["package.json", "deno.json", "deno.jsonc"]
            .iter()
            .any(|manifest| root.join(manifest).exists())
        {
            Self::Project(root)
        } else {
            Self::Global(["npm", "i", "-g", "kyora@latest"])
        }
    }
}

fn global_update(command: [&str; 4]) -> Result<i32> {
    let line = command.join(" ");
    // windows cannot replace a program while it runs
    if cfg!(windows) {
        println(format_args!("run: {line}"));
        return Ok(0);
    }
    note(&line);
    match Command::new(command[0]).args(&command[1..]).status() {
        Ok(status) => Ok(status.code().unwrap_or(FAILED)),
        Err(error) if error.kind() == ErrorKind::NotFound => Err(Error::failed(format!(
            "{} is not on PATH; update with: {line}",
            command[0]
        ))),
        Err(error) => Err(error.into()),
    }
}

#[derive(Deserialize)]
struct Listed {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
}

struct Release {
    version: String,
    assets: Vec<Asset>,
}

fn client() -> Result<Client> {
    Client::builder()
        .user_agent(concat!("kyora/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| Error::failed(error.to_string()))
}

/// GitHub's releases, or a local server's that stands in for it
fn releases_url() -> Result<Url> {
    let given = std::env::var("KYORA_UPDATE_URL")
        .ok()
        .filter(|url| !url.is_empty());
    let url = Url::parse(given.as_deref().unwrap_or(RELEASES))
        .map_err(|error| Error::failed(format!("KYORA_UPDATE_URL: {error}")))?;
    if given.is_some() && !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) {
        return Err(Error::failed("KYORA_UPDATE_URL takes a loopback URL"));
    }
    Ok(url)
}

/// the newest CLI release: the repository's other packages have releases too, so it may be some pages down
async fn newest(client: &Client) -> Result<Option<Release>> {
    let url = releases_url()?;
    for page in 1.. {
        let response = client
            .get(url.clone())
            .query(&[("per_page", 100), ("page", page)])
            .send()
            .await
            .map_err(|error| unreachable(&error))?;
        if !response.status().is_success() {
            return Err(Error::failed(format!(
                "cannot look up kyora's releases: {} answered {}",
                url.host_str().unwrap_or_default(),
                response.status().as_u16()
            )));
        }
        let listed: Vec<Listed> = body(response).await.map_err(|error| unreachable(&*error))?;
        if listed.is_empty() {
            break;
        }
        let found = listed
            .into_iter()
            .filter(|release| !release.draft && !release.prerelease)
            .filter_map(|release| {
                let version = release.tag_name.strip_prefix(TAG)?.to_owned();
                Some((
                    numbers(&version)?,
                    Release {
                        version,
                        assets: release.assets,
                    },
                ))
            })
            .max_by_key(|(numbers, _)| *numbers);
        if let Some((_, release)) = found {
            return Ok(Some(release));
        }
    }
    Ok(None)
}

fn unreachable(error: &dyn std::error::Error) -> Error {
    Error::failed(format!("cannot look up kyora's releases: {error}"))
}

fn numbers(version: &str) -> Option<[u64; 3]> {
    let parts: Vec<u64> = version
        .split('.')
        .map(|part| part.parse().ok())
        .collect::<Option<_>>()?;
    parts.try_into().ok()
}

/// whether a release is newer than `than`, which may be a prerelease: `0.8.0` is newer than `0.8.0-rc.1`
fn newer(version: &str, than: &str) -> bool {
    let (base, prerelease) = than
        .split_once('-')
        .map_or((than, false), |(base, _)| (base, true));
    let (version, base) = (numbers(version), numbers(base));
    version > base || (prerelease && version == base)
}

/// the program out of the release's archive for this platform, once its checksum matched
async fn download(client: &Client, release: &Release) -> Result<Vec<u8>> {
    let archive = ARCHIVE.ok_or_else(|| Error::failed("kyora has no build for this platform"))?;
    let sums = String::from_utf8_lossy(&fetch(client, release, "SHA256SUMS").await?).into_owned();
    let bytes = fetch(client, release, archive).await?;
    let expected = sums
        .lines()
        .filter_map(|line| line.split_once(char::is_whitespace))
        .find(|(_, name)| name.trim_start_matches([' ', '*']) == archive);
    let actual: String = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if expected.is_none_or(|(sum, _)| !sum.eq_ignore_ascii_case(&actual)) {
        return Err(Error::failed(format!(
            "{archive} does not match its checksum in SHA256SUMS; nothing was changed"
        )));
    }
    unpack(&bytes).map_err(|error| Error::failed(format!("cannot unpack {archive}: {error}")))
}

async fn fetch(client: &Client, release: &Release, name: &str) -> Result<Vec<u8>> {
    let asset = release
        .assets
        .iter()
        .find(|asset| asset.name == name)
        .ok_or_else(|| Error::failed(format!("kyora {} has no {name}", release.version)))?;
    let failed = |error: reqwest::Error| Error::failed(format!("cannot download {name}: {error}"));
    let response = client
        .get(&asset.browser_download_url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(failed)?;
    Ok(response.bytes().await.map_err(failed)?.into())
}

#[cfg(not(windows))]
fn unpack(archive: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    for entry in archive.entries()? {
        let mut entry = entry?;
        if entry
            .path()?
            .file_name()
            .is_some_and(|name| name == PROGRAM)
        {
            let mut program = Vec::new();
            entry.read_to_end(&mut program)?;
            return Ok(program);
        }
    }
    Err(std::io::Error::other(format!("it has no {PROGRAM}")))
}

#[cfg(windows)]
fn unpack(archive: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(archive)).map_err(std::io::Error::other)?;
    let mut program = Vec::new();
    archive
        .by_name(PROGRAM)
        .map_err(std::io::Error::other)?
        .read_to_end(&mut program)?;
    Ok(program)
}

/// swaps the running program for the new one: a rename on the same disk, so there is never half a program at its path
fn replace(program: &Path, binary: &[u8]) -> std::io::Result<()> {
    let fresh = program.with_file_name(format!(".kyora-update-{}", std::process::id()));
    let swapped = write_program(&fresh, binary).and_then(|()| swap(&fresh, program));
    if swapped.is_err() {
        let _ = patiently(|| fs::remove_file(&fresh));
    }
    swapped
}

/// tries for up to 5 seconds on windows, where a virus scanner may hold a new program for a moment
fn patiently(change: impl Fn() -> std::io::Result<()>) -> std::io::Result<()> {
    for _ in 1..50 {
        match change() {
            // access denied, or open elsewhere
            Err(error) if cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32)) => {
                std::thread::sleep(Duration::from_millis(100));
            }
            result => return result,
        }
    }
    change()
}

/// windows renames a running program but does not overwrite or delete it: that one goes with a later update
fn swap(fresh: &Path, program: &Path) -> std::io::Result<()> {
    if !cfg!(windows) {
        return fs::rename(fresh, program);
    }
    remove_old(program);
    let old = program.with_file_name(format!("{OLD}-{}.exe", std::process::id()));
    // the old one is back between two tries
    patiently(|| {
        fs::rename(program, &old)?;
        fs::rename(fresh, program).inspect_err(|_| {
            let _ = patiently(|| fs::rename(&old, program));
        })
    })
}

/// what earlier updates and install.ps1 left, but for those that still run
fn remove_old(program: &Path) {
    let beside = program.parent().and_then(|dir| fs::read_dir(dir).ok());
    for entry in beside.into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(OLD) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn write_program(path: &Path, binary: &[u8]) -> std::io::Result<()> {
    let mut file = fs::File::create(path)?;
    file.write_all(binary)?;
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
    file.sync_all()
}

/// what the background check found, and when the notice was last shown
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct State {
    checked_at: u64,
    notified_at: u64,
    latest: Option<String>,
}

impl State {
    fn path() -> Option<PathBuf> {
        let state = std::env::var_os("XDG_STATE_HOME")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from);
        Some(
            state
                .or_else(|| Some(std::env::home_dir()?.join(".local/state")))?
                .join("kyora/update-check.json"),
        )
    }

    fn read() -> Self {
        Self::path()
            .and_then(|path| fs::read(path).ok())
            .and_then(|text| serde_json::from_slice(&text).ok())
            .unwrap_or_default()
    }

    fn write(&self) -> std::io::Result<()> {
        let path = Self::path().ok_or(ErrorKind::NotFound)?;
        let fresh = path.with_extension(format!("{}.tmp", std::process::id()));
        fs::create_dir_all(path.parent().ok_or(ErrorKind::NotFound)?)?;
        fs::write(&fresh, serde_json::to_vec(self)?)?;
        fs::rename(&fresh, &path)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

pub struct Notice(String);

/// the line about a newer version, at most once a day; the lookup runs in a process of its own and this only reads what an earlier one found
pub fn notice(args: &[String]) -> Option<Notice> {
    let given = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    let mut options = args.iter().take_while(|arg| *arg != "--");
    if given("CI")
        || std::env::var("KYORA_NO_UPDATE_NOTIFIER").is_ok_and(|value| value == "1")
        || args
            .first()
            .is_some_and(|group| group == "update" || group == CHECK)
        || options.any(|arg| arg == "--json")
        || !stdout().is_terminal()
        || !stderr().is_terminal()
    {
        return None;
    }
    let mut state = State::read();
    let now = now_ms();
    if now.abs_diff(state.checked_at) >= DAY_MS {
        state.checked_at = now;
        if state.write().is_ok() {
            start_check();
        }
    }
    let latest = state.latest.filter(|latest| newer(latest, VERSION))?;
    (now.abs_diff(state.notified_at) >= DAY_MS).then_some(Notice(latest))
}

impl Notice {
    /// shown only once it is on record, or it would come back with every command
    pub fn show(&self) {
        let state = State::read();
        let now = now_ms();
        let shown = now.abs_diff(state.notified_at) < DAY_MS;
        let recorded = State {
            notified_at: now,
            ..state
        };
        if !shown && recorded.write().is_ok() {
            note(format_args!(
                "kyora {} is available (this is {VERSION}): kyora update",
                self.0
            ));
        }
    }
}

fn start_check() {
    let Ok(program) = std::env::current_exe() else {
        return;
    };
    let mut command = Command::new(program);
    command
        .arg(CHECK)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // its own process group: Ctrl-C in the terminal is for the command
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let _ = command.spawn();
}

pub async fn check() -> Result<i32> {
    let client = client()?;
    if let Ok(Ok(Some(release))) =
        tokio::time::timeout(Duration::from_secs(10), newest(&client)).await
    {
        State {
            latest: Some(release.version),
            ..State::read()
        }
        .write()?;
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_path_tells_how_kyora_was_installed() {
        let npm = Install::Global(["npm", "i", "-g", "kyora@latest"]);
        let pnpm = Install::Global(["pnpm", "add", "-g", "kyora@latest"]);
        let bun = Install::Global(["bun", "add", "-g", "kyora@latest"]);
        let yarn = Install::Global(["yarn", "global", "add", "kyora@latest"]);
        for (path, expected) in [
            ("/home/a/.local/bin/kyora", Install::Script),
            ("/opt/tools/kyora", Install::Script),
            (
                "/usr/local/lib/node_modules/kyora/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                npm,
            ),
            (
                "/home/a/.local/share/pnpm/global/5/.pnpm/@kyora-sh+cli-linux-x64@0.7.1/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                pnpm,
            ),
            (
                "/home/a/.local/share/pnpm/store/v11/links/@kyora-sh/cli-linux-x64/0.7.1/5f0c/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                Install::Store,
            ),
            (
                "/home/a/.bun/install/global/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                bun,
            ),
            (
                "/home/a/.npm/_npx/3f1c/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                Install::Fetched("npx "),
            ),
            (
                "/tmp/bunx-1000-kyora@latest/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                Install::Fetched("bunx "),
            ),
            (
                "/home/a/.bun/install/cache/.bunx-1000/kyora@latest/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                Install::Fetched("bunx "),
            ),
            (
                "/home/a/.cache/pnpm/dlx/3739/1a29-40a/node_modules/.pnpm/@kyora-sh+cli-linux-x64@0.7.1/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                Install::Fetched("pnpm dlx "),
            ),
            (
                "/tmp/xfs-6e7ac8ec/dlx-885/.yarn/unplugged/@kyora-sh-cli-linux-x64-npm-0.7.1-76dd/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                Install::Fetched("yarn dlx "),
            ),
            (
                "/home/a/.config/yarn/global/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
                yarn,
            ),
            (
                "/home/a/.cache/deno/npm/registry.npmjs.org/@kyora-sh/cli-linux-x64/0.7.1/bin/kyora",
                Install::Fetched("deno run -A --no-config npm:"),
            ),
        ] {
            assert_eq!(Install::of(Path::new(path)), expected, "{path}");
        }
    }

    #[test]
    fn a_project_is_told_by_its_manifest() {
        let dir = std::env::temp_dir().join(format!("kyora-project-{}", std::process::id()));
        for (name, manifest, path) in [
            (
                "npm",
                "package.json",
                "node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
            ),
            (
                "deno",
                "deno.json",
                "node_modules/.deno/@kyora-sh+cli-linux-x64@0.7.1/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
            ),
            (
                "yarn-pnp",
                "package.json",
                ".yarn/unplugged/@kyora-sh-cli-linux-x64-npm-0.7.1-1f48/node_modules/@kyora-sh/cli-linux-x64/bin/kyora",
            ),
            (
                "yarn-pnpm",
                "package.json",
                "node_modules/.store/@kyora-sh-cli-linux-x64-npm-0.7.1-9ef2/package/bin/kyora",
            ),
        ] {
            let root = dir.join(name);
            fs::create_dir_all(&root).unwrap();
            fs::write(root.join(manifest), "{}").unwrap();
            let program: PathBuf = root.join(path).iter().collect();
            assert_eq!(Install::of(&program), Install::Project(root), "{path}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn versions_compare_by_number() {
        for (version, than, expected) in [
            ("0.10.0", "0.9.9", true),
            ("0.7.1", "0.7.1", false),
            ("0.7.0", "0.7.1", false),
            ("1.0.0", "0.99.99", true),
            ("1.0.0-rc.1", "0.7.1", false),
            ("0.7.1", "0.8.0-rc.1", false),
            ("0.8.0", "0.8.0-rc.1", true),
        ] {
            assert_eq!(newer(version, than), expected, "{version} than {than}");
        }
    }

    #[test]
    fn an_update_swaps_the_program_every_time() {
        let dir = std::env::temp_dir().join(format!("kyora-replace-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let program = dir.join(PROGRAM);
        fs::write(&program, "first").unwrap();
        for binary in ["second", "third"] {
            replace(&program, binary.as_bytes()).unwrap();
            assert_eq!(fs::read_to_string(&program).unwrap(), binary);
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn the_old_program_is_back_when_the_new_one_cannot_take_its_place() {
        let dir = std::env::temp_dir().join(format!("kyora-swap-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let (program, fresh) = (dir.join(PROGRAM), dir.join("fresh"));
        fs::write(&program, "old").unwrap();
        fs::write(&fresh, "new").unwrap();
        // open elsewhere for reading alone, as a virus scanner has a new program: it cannot be renamed
        let open =
            std::os::windows::fs::OpenOptionsExt::share_mode(fs::OpenOptions::new().read(true), 1)
                .open(&fresh)
                .unwrap();
        let error = swap(&fresh, &program).unwrap_err();
        drop(open);
        assert_eq!(error.raw_os_error(), Some(32), "{error}");
        assert_eq!(fs::read_to_string(&program).unwrap(), "old");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// for a second a scanner holds one of the two programs, and the old one whenever it has made way
    #[cfg(windows)]
    #[test]
    fn a_swap_waits_for_a_program_that_is_open_elsewhere() {
        let hold = |path: &Path| {
            let mut open = fs::OpenOptions::new();
            std::os::windows::fs::OpenOptionsExt::share_mode(open.read(true), 1).open(path)
        };
        for held in ["fresh", PROGRAM] {
            let dir = std::env::temp_dir().join(format!("kyora-wait-{}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            let (program, fresh) = (dir.join(PROGRAM), dir.join("fresh"));
            let old = dir.join(format!("{OLD}-{}.exe", std::process::id()));
            fs::write(&program, "old").unwrap();
            fs::write(&fresh, "new").unwrap();
            let open = hold(&dir.join(held)).unwrap();
            let scanner = std::thread::spawn(move || {
                let started = std::time::Instant::now();
                while started.elapsed() < Duration::from_secs(1) {
                    if let Ok(_open) = hold(&old) {
                        std::thread::sleep(Duration::from_millis(200));
                    }
                }
                drop(open);
            });
            swap(&fresh, &program).unwrap();
            scanner.join().unwrap();
            assert_eq!(fs::read_to_string(&program).unwrap(), "new", "{held}");
            assert!(!fresh.exists());
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_swap_that_fails_leaves_nothing_behind() {
        let dir = std::env::temp_dir().join(format!("kyora-held-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        // open elsewhere for a second, as a virus scanner has a new program: it can be written, not removed
        let fresh = dir.join(format!(".kyora-update-{}", std::process::id()));
        let mut open = fs::OpenOptions::new();
        std::os::windows::fs::OpenOptionsExt::share_mode(open.write(true).create(true), 3);
        let open = open.open(&fresh).unwrap();
        let scanner = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(1));
            drop(open);
        });
        // there is no program whose place it could take
        let error = replace(&dir.join(PROGRAM), b"new").unwrap_err();
        scanner.join().unwrap();
        assert_eq!(error.kind(), ErrorKind::NotFound, "{error}");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_swap_that_fails_leaves_nothing_behind() {
        let dir = std::env::temp_dir().join(format!("kyora-swap-{}", std::process::id()));
        // a file cannot be renamed onto a directory
        let program = dir.join(PROGRAM);
        fs::create_dir_all(program.join("kept")).unwrap();
        replace(&program, b"new").unwrap_err();
        assert!(program.join("kept").exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }
}
