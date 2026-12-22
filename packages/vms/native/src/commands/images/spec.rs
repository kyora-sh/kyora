use super::build::Failure;
use super::js;
use super::refs::{is_account_image_name, is_fleet_image, is_reserved};
use crate::commands::groups::Group;
use crate::commands::vms::transfer::{file_error, local};
use crate::core::output::Error;
use crate::core::units::{disk_gb, js_number, json_number, parse_seconds, plain};
use kyora_switch::json::stringify;
use kyora_switch::plain_path;
use regex_lite::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fmt::{self, Display};
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

pub const SPEC_FILE: &str = "kyora.image.json";
/// the content key's own format: a change to what it covers is a new number
const KEY_FORMAT: u32 = 1;

const KNOWN: &[&str] = &[
    "$schema",
    "name",
    "description",
    "base",
    "apt",
    "node",
    "pnpm",
    "bun",
    "uv",
    "python",
    "rustup",
    "npm",
    "pip",
    "uvTools",
    "cargo",
    "env",
    "files",
    "run",
    "build",
    "salt",
];
const HINTS: &[(&str, &str)] = &[
    ("extends", "base"),
    ("extra", "run"),
    ("packages", "apt"),
    ("environment", "env"),
    ("steps", "run"),
    ("corepack", "pnpm"),
];
const BUILD_KEYS: [&str; 7] = [
    "network", "allow", "disk", "size", "cpus", "memory", "timeout",
];

// the builder's own patterns (packages/vms/image/tools): checked here first, so a mistake costs no sandbox
const APT: &str = r"^[a-z0-9][a-z0-9+.-]*(=[A-Za-z0-9.+:~-]+)?$";
const EXACT: &str = r"^v?\d+\.\d+\.\d+$";
const FLOATING: &str = r"^v?\d+(\.(\d+|x))?(\.x)?$";
const PNPM: &str = r"^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$";
const NPM: &str = r"^((?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$";
const UV_TOOL: &str = r"^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9,._-]+\])?==([A-Za-z0-9.!+-]+)$";
const CRATE: &str = r"^([A-Za-z0-9_-]+)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$";
const PYTHON: &str = r"^3\.\d+(\.\d+)?$";
const ENV_KEY: &str = r"^[A-Za-z_][A-Za-z0-9_]*$";
const ENV_VALUE: &str = r"^[A-Za-z0-9_./:,@%+=-]*$";
const SECRET: &str = r"(?i)token|secret|password|api_?key";
const FILE_PATH: &str = r"^(/[A-Za-z0-9._@+,:~=-]+)+$";
const MODE: &str = r"^0[0-7]{3}$";
const HOST: &str =
    r"^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$";

/// never in the image: the runtime's mounts, and what kyora-init binds from the scratch disk
const FORBIDDEN_ROOTS: &[&str] = &[
    "/work",
    "/tmp",
    "/mnt",
    "/run",
    "/proc",
    "/sys",
    "/dev",
    "/var/run",
    "/var/lock",
];
/// what boots the guest and what the build writes itself
const KYORA_OWNED: &[&str] = &[
    "/etc/kyora",
    "/etc/kyora-image.json",
    "/usr/sbin/kyora-init",
    "/usr/local/bin/kyora-vm-agent",
];
/// links in the base, where a directory of ours would hide the link
const USR_MERGED: &[&str] = &["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];

const FILES_MAX: usize = 256;
const FILE_MAX_BYTES: u64 = 1 << 30;
const RUN_MAX: usize = 64;
const RUN_TIMEOUT_MAX: u64 = 24 * 3600;
const ALLOW_MAX: usize = 32;
/// what the builder downloads for `node` from beyond the registries: node, and the yarn corepack installs with it
const NODE_HOSTS: [&str; 2] = ["nodejs.org", "repo.yarnpkg.com"];

fn matches(pattern: &str, text: &str) -> bool {
    Regex::new(pattern).is_ok_and(|pattern| pattern.is_match(text))
}

/// every mistake in a spec, by field
#[derive(Debug)]
pub struct Problems {
    path: String,
    found: Vec<(String, String)>,
}

impl Problems {
    fn new(path: &str) -> Self {
        Self {
            path: path.to_owned(),
            found: Vec::new(),
        }
    }

    fn one(path: &str, message: impl Into<String>) -> Self {
        let mut problems = Self::new(path);
        problems.add("spec", message);
        problems
    }

    fn add(&mut self, field: impl Into<String>, message: impl Into<String>) {
        self.found.push((field.into(), message.into()));
    }
}

impl Display for Problems {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: ", self.path)?;
        if self.found.len() != 1 {
            write!(f, "{} problems:\n  ", self.found.len())?;
        }
        let found: Vec<String> = (self.found.iter())
            .map(|(field, message)| format!("{field}: {message}"))
            .collect();
        f.write_str(&found.join("\n  "))
    }
}

/// a local file that goes into the image
#[derive(Debug)]
pub struct FileEntry {
    /// where it goes in the image
    pub path: String,
    /// the local file as the spec gives it
    given: String,
    /// its real path, inside the spec's real directory
    from: PathBuf,
    pub mode: String,
    sha256: String,
    bytes: u64,
}

/// the builder sandbox
#[derive(Debug)]
pub struct Build {
    pub network: &'static str,
    pub allow: Vec<String>,
    pub disk_gb: u64,
    pub vcpus: Value,
    pub memory_mb: f64,
    pub timeout_seconds: u64,
}

/// a checked `kyora.image.json`
#[derive(Debug)]
pub struct Spec {
    pub name: String,
    /// one of kyora's images, by its plain name
    pub base: String,
    /// the builder's spec, without the files: they go in through the base
    pub compiled: Map<String, Value>,
    pub files: Vec<FileEntry>,
    pub build: Build,
    /// the spec's real directory, which its files are read from
    root: PathBuf,
}

/// the image path a file really lands at: /bin/x is /usr/bin/x
fn real_image_path(path: &str) -> String {
    if USR_MERGED.iter().any(|alias| is_under(path, alias)) {
        format!("/usr{path}")
    } else {
        path.to_owned()
    }
}

fn is_under(path: &str, root: &str) -> bool {
    path.strip_prefix(root)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn file_path_problem(path: &str) -> Option<String> {
    if !matches(FILE_PATH, path) || path.split('/').any(|part| part == "." || part == "..") {
        return Some("must be a normalized absolute path of [A-Za-z0-9._@+,:~=-] parts".to_owned());
    }
    let real = real_image_path(path);
    let within = |roots: &[&'static str]| roots.iter().copied().find(|root| is_under(&real, root));
    if let Some(root) = within(FORBIDDEN_ROOTS) {
        return Some(format!("is under {root}, which is not part of the image"));
    }
    within(KYORA_OWNED).map(|owned| format!("is kyora's own ({owned})"))
}

/// Reads, checks and compiles a spec; `name` overrides its own.
pub fn load(path: &str, name: Option<&str>) -> Result<Spec, Problems> {
    if !Path::new(path).is_file() {
        let message = format!("no such file (write a {SPEC_FILE})");
        return Err(Problems::one(path, message));
    }
    let text = std::fs::read(path).map_err(|error| Problems::one(path, error.to_string()))?;
    let raw = js::parse(&String::from_utf8_lossy(&text))
        .map_err(|error| Problems::one(path, format!("not valid JSON: {error}")))?;
    check(&raw, path, name)
}

/// checks a spec that `path` names in every message, and hashes its files
pub fn check(raw: &Value, path: &str, name: Option<&str>) -> Result<Spec, Problems> {
    let Value::Object(raw) = raw else {
        return Err(Problems::one(path, "must be a JSON object"));
    };
    let mut problems = Problems::new(path);
    for key in raw.keys().filter(|key| !KNOWN.contains(&key.as_str())) {
        let hint = HINTS.iter().find(|(wrong, _)| wrong == key);
        let hint = hint.map(|(_, right)| format!(" (did you mean \"{right}\"?)"));
        problems.add(key, format!("unknown key{}", hint.unwrap_or_default()));
    }
    let name = name
        .map(Value::from)
        .or_else(|| raw.get("name").cloned())
        .unwrap_or_default();
    match name.as_str().filter(|name| is_account_image_name(name)) {
        None => problems.add("name", format!("must be 1-64 lowercase letters, digits and dashes, a letter first (or pass --name): {}", stringify(&name, 0))),
        Some(name) if is_reserved(name) => problems.add("name", format!("{name} is a kyora image's own name (--image {name} boots it); give yours another")),
        Some(_) => {}
    }
    if raw.get("description").is_some_and(|text| !text.is_string()) {
        problems.add("description", "must be a string");
    }
    let base = check_base(raw.get("base"), &mut problems);
    check_tools(raw, &mut problems);
    check_env(raw.get("env"), &mut problems);
    let mut steps = check_run(raw.get("run"), &mut problems);

    let mut build = check_build(raw.get("build"), &mut problems);
    if raw.contains_key("node") && build.network != "open" {
        for host in NODE_HOSTS {
            if !build.allow.iter().any(|allowed| allowed == host) {
                build.allow.push(host.to_owned());
            }
        }
    }
    if build.allow.len() > ALLOW_MAX {
        let node = NODE_HOSTS.len();
        problems.add(
            "build.allow",
            format!("at most {ALLOW_MAX} hosts, with the {node} node needs"),
        );
    }

    let dir = local(path)
        .ok()
        .and_then(|path| path.parent().map(Path::to_owned))
        .unwrap_or_default();
    let files = check_files(raw.get("files"), &dir, &mut problems);
    let pnpm = raw.get("pnpm");
    if pnpm.is_some() && !raw.contains_key("node") && matches!(base, "base" | "python" | "rust") {
        problems.add(
            "pnpm",
            format!("needs node: {base} has none, so set node too"),
        );
    }
    let pnpm = pnpm.and_then(Value::as_str).map(pnpm_step);
    if steps.len() + usize::from(pnpm.is_some()) > RUN_MAX {
        let own = if pnpm.is_some() {
            " (pnpm takes one)"
        } else {
            ""
        };
        problems.add("run", format!("at most {RUN_MAX} steps{own}"));
    }
    if !problems.found.is_empty() {
        return Err(problems);
    }

    let base = base.to_owned();
    let mut compiled = Map::new();
    compiled.insert("name".into(), name.clone());
    compiled.insert("base".into(), format!("kyora/{base}").into());
    let mut take = |key: &str, keep: fn(&Value) -> bool| {
        if let Some(value) = raw.get(key).filter(|value| keep(value)) {
            compiled.insert(key.into(), value.clone());
        }
    };
    take("description", |_| true);
    for key in ["apt", "npm", "pip", "uvTools", "cargo", "python"] {
        take(key, |list| {
            list.as_array().is_some_and(|list| !list.is_empty())
        });
    }
    for key in ["node", "bun", "uv", "rustup", "env", "salt"] {
        take(key, |_| true);
    }
    steps.splice(0..0, pnpm);
    if !steps.is_empty() {
        compiled.insert("run".into(), steps.into());
    }
    Ok(Spec {
        name: name.as_str().unwrap_or_default().to_owned(),
        base,
        compiled,
        files,
        build,
        root: dir.canonicalize().unwrap_or(dir),
    })
}

/// a kyora image only: the builder boots the base, and the content key trusts the build id it reports
fn check_base<'a>(given: Option<&'a Value>, problems: &mut Problems) -> &'a str {
    let is_image = |name: &&str| name.len() <= 64 && matches(r"^[a-z0-9][a-z0-9._-]*$", name);
    let base = given
        .and_then(Value::as_str)
        .map(|base| base.strip_prefix("kyora/").unwrap_or(base))
        .filter(is_image);
    let shown = stringify(&given, 0);
    let Some(base) = base else {
        problems.add(
            "base",
            format!(
                "must name a built-in image, e.g. \"default\", \"full\" or \"desktop\": {shown}"
            ),
        );
        return "";
    };
    if !is_fleet_image(base) {
        let vms = Group::Vms.command();
        problems.add("base", format!("must be one of kyora's images (`{vms} images` lists them), not {shown}; building on your own images comes later"));
    }
    base
}

fn check_tools(raw: &Map<String, Value>, problems: &mut Problems) {
    for (key, pattern, what) in [
        ("apt", APT, "a package name, or name=version"),
        (
            "npm",
            NPM,
            "name@x.y.z, an exact version (e.g. \"typescript@5.9.3\")",
        ),
        (
            "pip",
            UV_TOOL,
            "name==x.y.z, an exact version (e.g. \"requests==2.32.5\")",
        ),
        ("uvTools", UV_TOOL, "name==x.y.z, an exact version"),
        ("cargo", CRATE, "crate@x.y.z, an exact version"),
        (
            "python",
            PYTHON,
            "a CPython version like \"3.12\" or \"3.12.7\"",
        ),
    ] {
        let items = match raw.get(key) {
            None => continue,
            Some(Value::Array(items)) => items,
            Some(_) => {
                problems.add(key, "must be a list of strings");
                continue;
            }
        };
        let pattern = Regex::new(pattern).ok();
        let fits = |item: &str| (pattern.as_ref()).is_some_and(|pattern| pattern.is_match(item));
        for (at, item) in items.iter().enumerate() {
            if !item.as_str().is_some_and(fits) {
                problems.add(
                    format!("{key}[{at}]"),
                    format!("must be {what}: {}", stringify(item, 0)),
                );
            }
        }
    }
    for (key, example) in [("node", "24.11.1"), ("bun", "1.2.3"), ("uv", "1.2.3")] {
        let Some(value) = raw.get(key) else { continue };
        let text = value.as_str();
        if !text.is_some_and(|text| matches(EXACT, text)) {
            let pin = if text.is_some_and(|text| matches(FLOATING, text)) {
                " (pin it: a version that floats would change under the same spec)"
            } else {
                ""
            };
            problems.add(
                key,
                format!(
                    "must be an exact version like \"{example}\"{pin}: {}",
                    stringify(value, 0)
                ),
            );
        }
    }
    if let Some(pnpm) = raw.get("pnpm")
        && !pnpm.as_str().is_some_and(|pnpm| matches(PNPM, pnpm))
    {
        problems.add(
            "pnpm",
            format!(
                "must be an exact version like \"10.33.2\" (corepack installs it): {}",
                stringify(pnpm, 0)
            ),
        );
    }
    if raw.get("rustup").is_some_and(|rustup| !rustup.is_object()) {
        problems.add(
            "rustup",
            "must be an object like {\"toolchains\": [\"1.90.0\"]}",
        );
    }
    let is_salt = |salt: &str| salt.encode_utf16().count() <= 256;
    if (raw.get("salt")).is_some_and(|salt| !salt.as_str().is_some_and(is_salt)) {
        problems.add("salt", "must be a string of at most 256 characters");
    }
}

fn check_env(env: Option<&Value>, problems: &mut Problems) {
    let env = match env {
        None => return,
        Some(Value::Object(env)) => env,
        Some(_) => return problems.add("env", "must be an object {\"NAME\": \"value\"}"),
    };
    for (key, value) in env {
        let message = if !matches(ENV_KEY, key) {
            "is not a variable name".to_owned()
        } else if !value.is_null() && !value.as_str().is_some_and(|text| matches(ENV_VALUE, text)) {
            format!(
                "values are plain words (no spaces, quotes or $), or null to remove one: {}",
                stringify(value, 0)
            )
        } else if matches(SECRET, key) {
            "looks like a secret: env is written into the image for anyone who boots it (build-time secrets come later)".to_owned()
        } else {
            continue;
        };
        problems.add(format!("env.{key}"), message);
    }
}

fn check_run(run: Option<&Value>, problems: &mut Problems) -> Vec<Value> {
    let run = match run {
        None => return Vec::new(),
        Some(Value::Array(run)) => run,
        Some(_) => {
            problems.add("run", "must be a list of shell commands");
            return Vec::new();
        }
    };
    let mut steps = Vec::new();
    for (at, step) in run.iter().enumerate() {
        let mut at = format!("run[{at}]");
        let mut command = Some(step);
        if let Value::Object(options) = step {
            for key in options.keys() {
                if !matches!(key.as_str(), "run" | "user" | "timeoutSeconds") {
                    problems.add(
                        format!("{at}.{key}"),
                        "unknown key (a step is {run, user, timeoutSeconds})",
                    );
                }
            }
            let is_user = |user: &Value| matches!(user.as_str(), Some("root" | "sandbox"));
            if options.get("user").is_some_and(|user| !is_user(user)) {
                problems.add(format!("{at}.user"), "must be \"root\" or \"sandbox\"");
            }
            let fits = |timeout: &Value| {
                (timeout.as_u64()).is_some_and(|timeout| (1..=RUN_TIMEOUT_MAX).contains(&timeout))
            };
            if options
                .get("timeoutSeconds")
                .is_some_and(|given| !fits(given))
            {
                problems.add(
                    format!("{at}.timeoutSeconds"),
                    format!("must be a whole number of seconds, 1-{RUN_TIMEOUT_MAX}"),
                );
            }
            command = options.get("run");
            at.push_str(".run");
        }
        let command = command.and_then(Value::as_str);
        if command.is_some_and(|command| !js::trim(command).is_empty()) {
            steps.push(step.clone());
        } else {
            problems.add(at, "must be a non-empty shell command");
        }
    }
    steps
}

/// Corepack is node's own; it stays where the base keeps it, for the sandbox user as the base leaves it. A project's own packageManager
/// field still wins in that project.
fn pnpm_step(version: &str) -> Value {
    let run = [
        "command -v corepack >/dev/null || { echo 'pnpm needs corepack: set node (24 or older bundles it)' >&2; exit 1; }",
        "corepack enable pnpm",
        &format!("corepack install -g pnpm@{version}"),
        &format!("test \"$(pnpm --version)\" = \"{version}\""),
        "if id sandbox >/dev/null 2>&1; then find /opt/corepack \\( ! -user sandbox -o ! -group sandbox \\) -exec chown -h sandbox:sandbox {} +; fi",
    ];
    json!({ "run": run.join("\n"), "user": "root" })
}

fn sized(size: &str) -> Option<(u64, f64)> {
    Some(match size {
        "s" => (2, 4096.0),
        "m" => (4, 8192.0),
        "l" => (8, 16384.0),
        "xl" => (16, 32768.0),
        _ => return None,
    })
}

fn check_build(value: Option<&Value>, problems: &mut Problems) -> Build {
    let mut build = Build {
        network: "registries",
        allow: Vec::new(),
        disk_gb: 64,
        vcpus: 8.into(),
        memory_mb: 16384.0,
        timeout_seconds: 3600,
    };
    let value = match value {
        None => return build,
        Some(Value::Object(value)) => value,
        Some(_) => {
            problems.add(
                "build",
                "must be an object {network, allow, disk, size, timeout}",
            );
            return build;
        }
    };
    for key in value.keys() {
        if !BUILD_KEYS.contains(&key.as_str()) {
            let known = BUILD_KEYS.join(", ");
            problems.add(
                format!("build.{key}"),
                format!("unknown key (build takes {known})"),
            );
        }
    }
    if let Some(network) = value.get("network") {
        let known = ["none", "registries", "open"].into_iter();
        match known.into_iter().find(|known| network == known) {
            Some(network) => build.network = network,
            None => problems.add(
                "build.network",
                "must be \"registries\" (the default), \"open\" or \"none\"",
            ),
        }
    }
    match value.get("allow") {
        None => {}
        Some(Value::Array(hosts)) => {
            for (at, given) in hosts.iter().enumerate() {
                let host = given.as_str().map(str::to_lowercase);
                match host.filter(|host| matches(HOST, host)) {
                    Some(host) => build.allow.push(host),
                    None => problems.add(
                        format!("build.allow[{at}]"),
                        format!("must be a hostname or *.suffix: {}", stringify(given, 0)),
                    ),
                }
            }
            if build.network == "open" && !build.allow.is_empty() {
                problems.add(
                    "build.allow",
                    "goes with network registries or none; open allows everything",
                );
            }
        }
        Some(_) => problems.add("build.allow", "must be a list of hostnames"),
    }
    for key in ["disk", "size", "cpus", "memory", "timeout"] {
        let given = match value.get(key) {
            None => continue,
            Some(Value::String(text)) => Ok(text.clone()),
            Some(number @ Value::Number(_)) => Ok(plain(number)),
            Some(_) => Err(Error::failed("must be a string")),
        };
        if let Err(error) = given.and_then(|given| build.set(key, &given)) {
            problems.add(format!("build.{key}"), error.to_string());
        }
    }
    if build.timeout_seconds > RUN_TIMEOUT_MAX {
        problems.add("build.timeout", "at most 24h");
    }
    build
}

impl Build {
    fn set(&mut self, key: &str, given: &str) -> Result<(), Error> {
        match key {
            "disk" => self.disk_gb = disk_gb(given)?,
            "size" => {
                let (vcpus, memory) = sized(given)
                    .ok_or_else(|| Error::failed("must be s, m, l (the default) or xl"))?;
                self.vcpus = vcpus.into();
                self.memory_mb = memory;
            }
            "cpus" => {
                let cpus = js_number(given);
                if cpus.fract() != 0.0 || cpus < 1.0 {
                    return Err(Error::failed("must be a whole number"));
                }
                self.vcpus = json_number(cpus);
            }
            "memory" => {
                let gib = given.strip_suffix(['g', 'G']).unwrap_or(given);
                let memory = (js_number(gib) * 1024.0).round();
                if memory.is_nan() || memory == 0.0 {
                    return Err(Error::failed("must be like \"16G\""));
                }
                self.memory_mb = memory;
            }
            _ => self.timeout_seconds = parse_seconds(given, "build.timeout")?,
        }
        Ok(())
    }
}

/// The files, from the spec's directory only: a relative path without `..`, whose real path stays inside the directory's own. So the
/// spec of a cloned repository can't put anything else of this computer's into an image.
fn check_files(value: Option<&Value>, dir: &Path, problems: &mut Problems) -> Vec<FileEntry> {
    let entries = match value {
        None => return Vec::new(),
        Some(Value::Object(entries)) => entries,
        Some(_) => {
            problems.add("files", "must be an object {\"/path/in/image\": \"local/path\"} (or {\"from\": \"local/path\", \"mode\": \"0755\"})");
            return Vec::new();
        }
    };
    let Ok(root) = dir.canonicalize() else {
        let dir = dir.display();
        problems.add("files", format!("the spec's directory {dir} can't be read"));
        return Vec::new();
    };
    if entries.len() > FILES_MAX {
        problems.add("files", format!("at most {FILES_MAX} files"));
    }
    let mut files = Vec::new();
    let mut reals: Vec<(String, &str)> = Vec::new();
    for (path, given) in entries {
        let at = format!("files[\"{path}\"]");
        if let Some(problem) = file_path_problem(path) {
            problems.add(at, format!("{path} {problem}"));
            continue;
        }
        let real = real_image_path(path);
        for (other, name) in &reals {
            if *other == real {
                problems.add(&at, format!("{path} and {name} are the same file"));
            } else if is_under(other, &real) || is_under(&real, other) {
                problems.add(&at, format!("{path} and {name} can't both be files"));
            }
        }
        match reals.iter_mut().find(|(other, _)| *other == real) {
            Some(known) => known.1 = path,
            None => reals.push((real.clone(), path)),
        }
        let mut from = Some(given);
        let mut mode = Value::from("0644");
        if let Value::Object(options) = given {
            for key in options.keys() {
                if key != "from" && key != "mode" {
                    problems.add(
                        format!("{at}.{key}"),
                        "unknown key (a file is a local path, or {from, mode})",
                    );
                }
            }
            from = options.get("from");
            mode = options.get("mode").cloned().unwrap_or(mode);
        }
        let Some(mode) = mode.as_str().filter(|mode| matches(MODE, mode)) else {
            problems.add(
                format!("{at}.mode"),
                format!(
                    "must be an octal string like \"0644\" or \"0755\" (no setuid): {}",
                    stringify(&mode, 0)
                ),
            );
            continue;
        };
        let from = from.and_then(Value::as_str).filter(|from| !from.is_empty());
        let Some(from) = from else {
            problems.add(at, "must be a local path, relative to the spec's directory");
            continue;
        };
        match read_file(from, &root, dir) {
            Ok((local, sha256, bytes)) => files.push(FileEntry {
                path: real,
                given: from.to_owned(),
                from: local,
                mode: mode.to_owned(),
                sha256,
                bytes,
            }),
            Err(message) => problems.add(at, message),
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// a spec's file: its real path, hash and size, or what is wrong with it
fn read_file(given: &str, root: &Path, dir: &Path) -> Result<(PathBuf, String, u64), String> {
    let absolute = Path::new(given).is_absolute() || given.starts_with(['/', '~']);
    if absolute || given.split('/').any(|part| part == "..") {
        return Err(format!(
            "{given}: must be a path relative to the spec's directory, without .. (files are read from the spec's directory only)"
        ));
    }
    let dir = dir.display();
    let local = root
        .join(given)
        .components()
        .collect::<PathBuf>()
        .canonicalize()
        .map_err(|_| format!("{given}: no such file, relative to the spec's directory ({dir})"))?;
    if !local.starts_with(root) {
        let local = plain_path(local);
        let local = local.display();
        return Err(format!(
            "{given} is a link to {local}, outside the spec's directory: files are read relative to the spec's directory only"
        ));
    }
    let info = local.metadata().ok().filter(|info| info.is_file());
    let info = info
        .ok_or_else(|| format!("{given}: not a file, relative to the spec's directory ({dir})"))?;
    if info.len() > FILE_MAX_BYTES {
        return Err(format!("{given} is over 1 GiB"));
    }
    // read through the real path checked above, never the name again
    let hashed = File::open(&local).and_then(|mut file| copy_hashed(&mut file, &mut io::sink()));
    let (sha256, bytes) = hashed.map_err(|error| format!("{given}: {error}"))?;
    Ok((local, sha256, bytes))
}

/// a file's bytes into `out`: their sha256 and how many
fn copy_hashed(file: &mut File, out: &mut impl Write) -> io::Result<(String, u64)> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    let mut bytes = 0;
    loop {
        let read = match file.read(&mut buffer) {
            Ok(0) => return Ok((hex(hash), bytes)),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            read => read?,
        };
        hash.update(&buffer[..read]);
        out.write_all(&buffer[..read])?;
        bytes += read as u64;
    }
}

pub fn hex(hash: Sha256) -> String {
    format!("{:x}", hash.finalize())
}

impl Spec {
    /// Copies a file to where it goes up from, minutes after the check: its real path must still be the one checked and its bytes the
    /// ones in the content key.
    pub fn stage(&self, file: &FileEntry, to: &Path) -> Result<(), Failure> {
        let changed = |why: &str| {
            let (path, given) = (&file.path, &file.given);
            Failure::Build(
                format!(
                    "files[\"{path}\"]: {given} changed during the build ({why}); nothing was uploaded, run the build again"
                ),
                2,
            )
        };
        let real = file
            .from
            .canonicalize()
            .map_err(|_| changed("it is gone"))?;
        if real != file.from || !real.starts_with(&self.root) {
            let real = plain_path(real);
            let real = real.display();
            return Err(changed(&format!(
                "it now leads to {real}, not the file checked in the spec's directory"
            )));
        }
        let is_file = |file: &File| file.metadata().is_ok_and(|info| info.is_file());
        let from = File::open(&real).ok().filter(is_file);
        let mut from = from.ok_or_else(|| changed("it can't be read"))?;
        let mut out = File::create(to).map_err(file_error("open", to))?;
        let copied = copy_hashed(&mut from, &mut out).map_err(file_error("write", to))?;
        if copied != (file.sha256.clone(), file.bytes) {
            return Err(changed("its content is not what was checked"));
        }
        Ok(())
    }

    /// sha256 over what decides the image's bytes: the compiled spec without its name and description, each file's path, mode and hash,
    /// the base's fleet build, and the builder. The version that has the same key is reused instead of building again.
    pub fn content_key(&self, base_build: &str, builder: &str) -> String {
        let mut spec = self.compiled.clone();
        for name in ["name", "description"] {
            spec.shift_remove(name);
        }
        let files: Vec<Value> = (self.files.iter())
            .map(|file| json!({ "path": file.path, "mode": file.mode, "sha256": file.sha256 }))
            .collect();
        let key = js::canonical(&json!({
            "format": KEY_FORMAT,
            "base": { "image": self.base, "build": base_build },
            "spec": spec,
            "files": files,
            "builder": builder,
        }));
        format!("sha256:{}", hex(Sha256::new_with_prefix(key)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn platform() -> Value {
        json!({
            "name": "platform",
            "base": "default",
            "apt": ["ffmpeg", "jq"],
            "node": "24.11.1",
            "pnpm": "10.33.2",
            "env": { "npm_config_store_dir": "/opt/pnpm-store" },
            "files": { "/opt/platform/pnpm-lock.yaml": "pnpm-lock.yaml" },
            "run": ["cd /opt/platform && pnpm fetch"],
        })
    }

    fn checked(dir: &Path, raw: &Value) -> Result<Spec, Problems> {
        check(raw, &dir.join(SPEC_FILE).display().to_string(), None)
    }

    fn fields(raw: Value) -> Vec<String> {
        let dir = tempfile::tempdir().unwrap();
        let found = checked(dir.path(), &raw).map_or_else(|problems| problems.found, |_| vec![]);
        found.into_iter().map(|(field, _)| field).collect()
    }

    #[test]
    fn a_spec_compiles_to_the_builders() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("pnpm-lock.yaml"),
            "lockfileVersion: '9.0'\n",
        )
        .unwrap();
        let spec = checked(dir.path(), &platform()).unwrap();
        assert_eq!(
            Value::from(spec.compiled.clone()),
            json!({
                "name": "platform",
                "base": "kyora/default",
                "apt": ["ffmpeg", "jq"],
                "node": "24.11.1",
                "env": { "npm_config_store_dir": "/opt/pnpm-store" },
                "run": [pnpm_step("10.33.2"), "cd /opt/platform && pnpm fetch"],
            })
        );
        assert_eq!(spec.build.allow, NODE_HOSTS);
        assert_eq!(spec.files[0].bytes, 23);
        let sized = checked(
            dir.path(),
            &json!({
                "name": "sized",
                "base": "kyora/desktop",
                "build": { "size": "xl", "disk": "100G", "timeout": "2h", "memory": 1.5, "allow": ["Static.example.com"] },
            }),
        )
        .unwrap();
        let build = sized.build;
        assert_eq!((sized.base.as_str(), build.vcpus), ("desktop", 16.into()));
        assert_eq!((build.disk_gb, build.timeout_seconds), (100, 7200));
        assert_eq!(build.memory_mb, 1536.0);
        assert_eq!(build.allow, ["static.example.com"]);
    }

    #[test]
    fn every_mistake_is_said_at_once() {
        let spec = |extra: Value| {
            let mut spec = json!({ "name": "p", "base": "default" });
            let extra = extra.as_object().unwrap().clone();
            spec.as_object_mut().unwrap().extend(extra);
            fields(spec)
        };
        assert!(spec(json!({})).is_empty());
        for (extra, expected) in [
            (json!({ "name": "Platform" }), vec!["name"]),
            (json!({ "name": "desktop" }), vec!["name"]),
            (json!({ "base": "img_abc" }), vec!["base"]),
            (json!({ "base": "platform" }), vec!["base"]),
            (json!({ "base": "kyora/tools" }), vec!["base"]),
            (
                json!({ "node": "24", "pnpm": "latest", "bun": "1.x" }),
                vec!["node", "bun", "pnpm"],
            ),
            (
                json!({ "apt": ["ok", "Bad Name"], "npm": ["typescript"], "pip": ["requests>=2"] }),
                vec!["apt[1]", "npm[0]", "pip[0]"],
            ),
            (
                json!({ "extends": "full", "packages": [] }),
                vec!["extends", "packages"],
            ),
            (
                json!({ "env": { "BAD-KEY": "x", "SPACED": "a b", "API_TOKEN": "abc", "GONE": null } }),
                vec!["env.BAD-KEY", "env.SPACED", "env.API_TOKEN"],
            ),
            (
                json!({ "run": ["", { "run": "x", "user": "admin" }, { "run": "y", "as": "root" }, 5] }),
                vec!["run[0]", "run[1].user", "run[2].as", "run[3]"],
            ),
            (
                json!({ "build": { "network": "wide", "size": "huge", "disk": "lots", "gpu": true } }),
                vec!["build.gpu", "build.network", "build.disk", "build.size"],
            ),
            (json!({ "base": "base", "pnpm": "10.33.2" }), vec!["pnpm"]),
            (
                json!({ "files": { "/work/x": "a", "/etc/kyora/env": "b", "relative": "c", "/opt/missing": "nope.txt" } }),
                vec![
                    "files[\"/work/x\"]",
                    "files[\"/etc/kyora/env\"]",
                    "files[\"relative\"]",
                    "files[\"/opt/missing\"]",
                ],
            ),
        ] {
            assert_eq!(spec(extra), expected);
        }
        let floating = json!({ "name": "p", "base": "default", "node": "24.x" });
        let message = check(&floating, "spec", None).unwrap_err().to_string();
        assert!(
            message.starts_with("spec: node: must be an exact version like \"24.11.1\" (pin it")
        );
    }

    #[test]
    fn image_paths_are_the_images_own() {
        for path in ["/opt/app/config.toml", "/usr/local/bin/tool", "/binary"] {
            assert_eq!(file_path_problem(path), None);
        }
        for (path, said) in [
            ("/tmp/x", "/tmp"),
            ("/var/run/x", "/var/run"),
            ("/sbin/kyora-init", "kyora's own"),
            ("/opt/../etc/passwd", "normalized"),
            ("/opt//x", "normalized"),
        ] {
            assert!(file_path_problem(path).unwrap().contains(said), "{path}");
        }
        assert_eq!(real_image_path("/lib64/x"), "/usr/lib64/x");
    }

    #[cfg(unix)]
    #[test]
    fn files_come_from_the_specs_directory_only() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let (dir, outside) = (root.path().join("image"), root.path().join("outside"));
        std::fs::create_dir_all(dir.join("config")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(dir.join("config/app.toml"), "a = 1\n").unwrap();
        std::fs::write(outside.join("note.txt"), "elsewhere\n").unwrap();
        symlink("config/app.toml", dir.join("inside-link")).unwrap();
        symlink(outside.join("note.txt"), dir.join("file-link")).unwrap();
        symlink(&outside, dir.join("dir-link")).unwrap();
        let read = |from: &str| {
            let files = json!({ "name": "p", "base": "default", "files": { "/opt/x": from } });
            checked(&dir, &files)
                .map(|spec| spec.files[0].from.clone())
                .map_err(|problems| problems.found[0].1.clone())
        };
        let real = dir.canonicalize().unwrap().join("config/app.toml");
        assert_eq!(read("inside-link"), Ok(real.clone()));
        assert_eq!(read("config/app.toml"), Ok(real.clone()));
        assert_eq!(read("config/./app.toml/."), Ok(real));
        for (from, said) in [
            (
                "/etc/hosts",
                "must be a path relative to the spec's directory",
            ),
            ("~/x", "must be a path relative to the spec's directory"),
            ("config/../../outside/note.txt", "without .."),
            ("file-link", "outside the spec's directory"),
            ("dir-link/note.txt", "outside the spec's directory"),
            ("config", "not a file"),
            ("missing.txt", "no such file"),
        ] {
            assert!(read(from).unwrap_err().contains(said), "{from}");
        }
    }

    #[test]
    fn the_content_key_is_what_is_built() {
        let dir = tempfile::tempdir().unwrap();
        let lock = dir.path().join("pnpm-lock.yaml");
        std::fs::write(&lock, "lockfileVersion: '9.0'\n").unwrap();
        let key = |raw: &Value| {
            let spec = checked(dir.path(), raw).unwrap();
            spec.content_key("full-0123", "sha256:builder")
        };
        let first = key(&platform());
        let mut named = platform();
        named["name"] = "other".into();
        named["description"] = "free text".into();
        assert_eq!(key(&named), first);
        let mut longer = platform();
        longer["apt"] = json!(["ffmpeg", "jq", "htop"]);
        assert_ne!(key(&longer), first);
        let spec = checked(dir.path(), &platform()).unwrap();
        assert_ne!(spec.content_key("full-4567", "sha256:builder"), first);
        assert_ne!(spec.content_key("full-0123", "sha256:another"), first);
        std::fs::write(&lock, "lockfileVersion: '9.1'\n").unwrap();
        assert_ne!(key(&platform()), first);
        let staged = spec.stage(&spec.files[0], &dir.path().join("staged"));
        let Err(Failure::Build(message, 2)) = staged else {
            panic!("a changed file went up");
        };
        assert!(message.contains("its content is not what was checked"));
        std::fs::remove_file(&lock).unwrap();
        std::fs::create_dir(&lock).unwrap();
        let staged = spec.stage(&spec.files[0], &dir.path().join("staged"));
        assert!(
            matches!(staged, Err(Failure::Build(message, 2)) if message.contains("it can't be read"))
        );
    }
}
