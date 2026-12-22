use super::{Ctx, usage};
use crate::core::args::Values;
use crate::core::client::{Api, ApiError, SHORT};
use crate::core::config::env;
use crate::core::names::valid_name;
use crate::core::output::{Error, Result, note};
use crate::core::sandboxes::{Spec, WINDOWS_DESKTOP};
use crate::core::units::{
    disk_gb, js_number, json_number, memory_mb, parse_seconds, positive_int, quoted,
};
use reqwest::{Method, Url};
use serde_json::{Map, Value, json};
use std::path::Path;

const LOCK_FILE: &str = "kyora.image.lock";
/// how long a create waits in line for room on kyora cloud unless told otherwise: the most the server allows
const DEFAULT_WAIT_S: u64 = 15 * 60;

fn lower_word(text: &str, first: fn(u8) -> bool, rest: &[u8], most: usize) -> bool {
    let bytes = text.as_bytes();
    (1..=most).contains(&bytes.len())
        && first(bytes[0])
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || rest.contains(byte))
}

/// kyora cloud's region ids
pub fn is_region(text: &str) -> bool {
    text.len() > 1 && lower_word(text, |byte| byte.is_ascii_lowercase(), b"-", 24)
}

/// an org's handle on kyora cloud
pub fn is_org(text: &str) -> bool {
    lower_word(
        text,
        |byte| byte.is_ascii_lowercase() || byte.is_ascii_digit(),
        b"-",
        39,
    ) && !text.ends_with('-')
}

fn is_image_name(text: &str) -> bool {
    lower_word(
        text,
        |byte| byte.is_ascii_lowercase() || byte.is_ascii_digit(),
        b"._-",
        64,
    )
}

fn is_account_image_name(text: &str) -> bool {
    lower_word(text, |byte| byte.is_ascii_lowercase(), b"-", 64)
}

pub fn is_image_id(text: &str) -> bool {
    text.strip_prefix("img_").is_some_and(|id| {
        (8..=64).contains(&id.len())
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

/// `name@N` or `name@sha256:<hex>`: one version of an account image
pub fn is_image_ref(text: &str) -> bool {
    let Some((name, version)) = text.split_once('@') else {
        return false;
    };
    let numbered = (1..=9).contains(&version.len())
        && !version.starts_with('0')
        && version.bytes().all(|byte| byte.is_ascii_digit());
    let hashed = version.strip_prefix("sha256:").is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    });
    is_account_image_name(name) && (numbered || hashed)
}

/// what `--image` boots: a name that kyora.image.lock pins here is the pinned version, never whatever is newest
fn locked_image(image: &str, dir: &Path) -> Result<String> {
    const FLEET: [&str; 12] = [
        "default",
        "build",
        "kyora",
        "base",
        "node",
        "python",
        "rust",
        "full",
        "demo",
        "desktop",
        "desktop-office",
        "gha-runner",
    ];
    let path = dir.join(LOCK_FILE);
    if !is_account_image_name(image)
        || FLEET.contains(&image)
        || image.starts_with("ai-")
        || !path.exists()
    {
        return Ok(image.to_owned());
    }
    let lock: Value = std::fs::read(&path)
        .ok()
        .and_then(|text| serde_json::from_slice(&text).ok())
        .ok_or_else(|| {
            usage(format!(
                "{} is not JSON: fix it, or run kyora vms image lock again",
                path.display()
            ))
        })?;
    let images = lock["images"].as_object().filter(|images| {
        images
            .values()
            .all(|entry| entry["ref"].as_str().is_some_and(is_image_ref))
    });
    let Some(images) = images else {
        return Err(usage(format!(
            "{} is not an image lock ({{\"lockVersion\": 1, \"images\": {{name: {{ref, …}}}}}}): run kyora vms image lock again",
            path.display()
        )));
    };
    let Some(entry) = images.get(image) else {
        return Ok(image.to_owned());
    };
    let pinned = entry["ref"].as_str().unwrap_or(image);
    let digest: String = entry["digest"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(19)
        .collect();
    note(format_args!(
        "--image {image}: {pinned} ({digest}…), pinned by {LOCK_FILE}"
    ));
    Ok(pinned.to_owned())
}

/// `--display 1280x800`, or 720p, 1080p, 1440p
fn parse_display(value: &str) -> Result<Value> {
    let size = match value.trim() {
        "720p" => "1280x720",
        "1080p" => "1920x1080",
        "1440p" => "2560x1440",
        size => size,
    };
    let side = |text: &str| {
        (matches!(text.len(), 3 | 4) && text.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| text.parse::<u32>().ok())
            .flatten()
    };
    match size
        .split_once('x')
        .map(|(width, height)| (side(width), side(height)))
    {
        Some((Some(width), Some(height))) => Ok(json!({ "width": width, "height": height })),
        _ => Err(usage(format!(
            "--display takes WIDTHxHEIGHT, 720p, 1080p or 1440p, not {}",
            quoted(value)
        ))),
    }
}

/// one host of an egress policy: exact, or `*.` in front of a name below a public suffix
fn egress_host(raw: &str) -> Option<String> {
    let input = raw.trim().to_lowercase();
    let (wildcard, name) = input
        .strip_prefix("*.")
        .map_or((false, input.as_str()), |name| (true, name));
    let name = name.trim();
    let name = name.strip_suffix('.').unwrap_or(name);
    if name.is_empty() || name.contains(|c: char| c.is_whitespace() || "/:@?#%\\".contains(c)) {
        return None;
    }
    let host = Url::parse(&format!("https://{name}"))
        .ok()?
        .host_str()?
        .to_owned();
    let is_label = |label: &str| {
        lower_word(
            label,
            |byte| byte.is_ascii_lowercase() || byte.is_ascii_digit(),
            b"-",
            63,
        ) && !label.ends_with('-')
    };
    let top = host.rsplit('.').next().unwrap_or_default();
    if host.len() > 253
        || !host.contains('.')
        || !host.split('.').all(is_label)
        || top.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    // a wildcard over a bare public suffix would cover everyone's names below it
    let registrable = |host: &str| psl::domain_str(host).is_some();
    let covers_a_suffix = wildcard && !registrable(&format!("probe.{host}"));
    if host != "blob.core.windows.net" && (!registrable(&host) || covers_a_suffix) {
        return None;
    }
    Some(if wildcard { format!("*.{host}") } else { host })
}

pub fn egress_allow(hosts: &[String]) -> Result<Value> {
    if hosts.len() > 32 {
        return Err(usage(
            "egressAllow must be an array of at most 32 hostnames",
        ));
    }
    let mut allowed: Vec<String> = Vec::new();
    for host in hosts {
        let host = egress_host(host).ok_or_else(|| usage("egressAllow takes exact hostnames or *.suffix below a public suffix, not IPs or bare TLDs"))?;
        if !allowed.contains(&host) {
            allowed.push(host);
        }
    }
    Ok(allowed.into())
}

/// the command's environment from every `--env`: NAME=value, or NAME for the value it has here; None without one
#[cfg_attr(not(test), expect(dead_code, reason = "for exec, run and shell"))]
pub fn parse_env(values: &Values) -> Result<Option<Map<String, Value>>> {
    let Some(pairs) = values.list("env") else {
        return Ok(None);
    };
    let mut env = Map::new();
    for pair in pairs {
        let (name, value) = pair
            .split_once('=')
            .map_or((pair.as_str(), None), |(name, value)| (name, Some(value)));
        let is_word = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
        if !name.bytes().all(is_word) || name.bytes().next().is_none_or(|b| b.is_ascii_digit()) {
            let pair = quoted(pair);
            return Err(usage(format!("--env {pair}: expected NAME=value or NAME")));
        }
        let value = match value {
            Some(value) => value.to_owned(),
            None => std::env::var_os(name)
                .ok_or_else(|| usage(format!("--env {name}: ${name} is not set here")))?
                .to_string_lossy()
                .into_owned(),
        };
        env.insert(name.to_owned(), value.into());
    }
    Ok(Some(env))
}

fn system_name(os: &str) -> &'static str {
    match os {
        "macos" => "macOS",
        "windows" => "Windows",
        _ => "Linux",
    }
}

/// the system of kyora's own images by name; None for any other, which only the server knows
fn image_system(image: &str) -> Option<&'static str> {
    let macos = image
        .strip_prefix("macos-")
        .map(|version| version.strip_suffix("-desktop").unwrap_or(version));
    if macos.is_some_and(|version| {
        !version.is_empty() && version.bytes().all(|byte| byte.is_ascii_digit())
    }) {
        return Some("macos");
    }
    match image {
        "windows-ci" | "windows-desktop" => Some("windows"),
        "desktop" => Some("linux"),
        _ => None,
    }
}

/// a create's options from its flags; a restore boots its snapshot's image, so it asks for none
pub fn sandbox_spec(values: &Values, with_image: bool) -> Result<Spec> {
    let given = |name: &str| values.text(name).filter(|value| !value.is_empty());
    let mut spec = Spec::new();
    let network = values.text("network");
    if network.is_some_and(|network| !matches!(network, "none" | "registries" | "open")) {
        return Err(usage("--network must be one of none, registries, open"));
    }
    if values.has("no-share") {
        spec.insert("shareable".into(), false.into());
    }
    if let Some(name) = values.text("name") {
        spec.insert("name".into(), valid_name(name)?.into());
    }
    if let Some(size) = values.text("size") {
        let (vcpus, memory) = match size {
            "s" => (2, 4096),
            "m" => (4, 8192),
            "l" => (8, 16384),
            "xl" => (16, 32768),
            _ => return Err(usage("--size takes s, m, l or xl")),
        };
        spec.insert("vcpus".into(), vcpus.into());
        spec.insert("memoryMb".into(), memory.into());
    }
    if let Some(network) = network {
        spec.insert("network".into(), network.into());
    }
    if let Some(hosts) = values.list("allow") {
        if network == Some("open") {
            return Err(usage("--allow requires --network none or registries"));
        }
        spec.insert("egressAllow".into(), egress_allow(hosts)?);
    }
    if let Some(cpus) = given("cpus") {
        spec.insert("vcpus".into(), positive_int(cpus, "--cpus")?.into());
    }
    for (flag, field) in [
        ("allocated-cpus", "allocatedVcpus"),
        ("cpu-limit", "cpuLimit"),
    ] {
        if let Some(value) = values.text(flag).map(js_number) {
            if !value.is_finite() || value < 0.05 {
                return Err(usage(format!("--{flag} must be at least 0.05")));
            }
            spec.insert(field.into(), json_number(value));
        }
    }
    if let Some(memory) = given("max-memory") {
        spec.insert("maxMemoryMb".into(), memory_mb(memory)?.into());
    }
    if values.has("autoscale") {
        spec.insert("autoscale".into(), true.into());
    }
    if let Some(memory) = given("memory") {
        spec.insert("memoryMb".into(), memory_mb(memory)?.into());
    }
    if let Some(disk) = given("disk") {
        spec.insert("diskGb".into(), disk_gb(disk)?.into());
    }
    for (flag, field) in [("ttl", "ttlSeconds"), ("idle", "idleSeconds")] {
        if let Some(value) = given(flag) {
            let seconds = if value == "none" {
                0
            } else {
                parse_seconds(value, &format!("--{flag}"))?
            };
            spec.insert(field.into(), seconds.into());
        }
    }
    add_system(&mut spec, values, with_image)?;
    let region = values.text("region").map(str::to_owned);
    let source = if region.is_some() {
        "--region"
    } else {
        "KYORA_VMS_REGION"
    };
    if let Some(region) = region.or_else(|| env("KYORA_VMS_REGION")) {
        if !is_region(&region) {
            return Err(usage(format!(
                "{source} must be a region id, e.g. eu, us or apac, or global"
            )));
        }
        spec.insert("region".into(), region.into());
    }
    if values.has("strict") {
        note(
            "--strict does nothing any more: --region <id> keeps a create in that region, and none (or --region global) lets it run in the nearest region with room",
        );
    }
    Ok(spec)
}

/// --os, --arch, --stealth, --image and --display, which decide together what boots
fn add_system(spec: &mut Spec, values: &Values, with_image: bool) -> Result<()> {
    let guest = match values.text("os") {
        None | Some("linux") => None,
        Some(os @ ("macos" | "windows")) => Some(os),
        Some(_) => return Err(usage("--os is linux, macos or windows")),
    };
    let stealth = values.has("stealth");
    if let Some(guest) = guest {
        spec.insert("os".into(), guest.into());
    }
    if stealth {
        if guest == Some("macos") {
            return Err(usage("--stealth requires Linux or Windows"));
        }
        spec.insert("stealth".into(), true.into());
    }
    let arch = values.text("arch");
    if let Some(arch) = arch {
        if arch != "arm64" || guest.is_some() || stealth {
            return Err(usage("--arch arm64 is for Linux sandboxes without stealth"));
        }
        spec.insert("arch".into(), arch.into());
    }
    // KYORA_VMS_IMAGE names a Linux x64 image, so a sandbox of another kind boots its own unless --image says otherwise
    let special = guest.is_some() || arch.is_some() || stealth;
    let flag = values.text("image").map(str::to_owned);
    let source = if flag.is_some() {
        "--image"
    } else {
        "KYORA_VMS_IMAGE"
    };
    let image = flag
        .or_else(|| {
            if special {
                None
            } else {
                env("KYORA_VMS_IMAGE")
            }
        })
        .filter(|_| with_image);
    match image {
        None if stealth && guest == Some("windows") => {
            spec.insert("image".into(), WINDOWS_DESKTOP.into());
        }
        Some(image) if stealth && image == "desktop" => {
            if guest == Some("windows") {
                spec.insert("image".into(), WINDOWS_DESKTOP.into());
            }
        }
        None => {}
        Some(image) => {
            if !is_image_name(&image) && !is_image_id(&image) && !is_image_ref(&image) {
                return Err(usage(format!(
                    "{source} must be a short lowercase name, e.g. desktop, or one of your account's images: name, name@N, name@sha256:… or img_…"
                )));
            }
            let wanted = guest.unwrap_or("linux");
            if let Some(system) = image_system(&image).filter(|system| special && *system != wanted)
            {
                return Err(usage(format!(
                    "--image {image} is a {} image, and this sandbox is {}",
                    system_name(system),
                    system_name(wanted)
                )));
            }
            let image = if special {
                image
            } else {
                locked_image(&image, &std::env::current_dir()?)?
            };
            spec.insert("image".into(), image.into());
        }
    }
    if let Some(display) = values.text("display") {
        spec.insert("display".into(), parse_display(display)?);
        if guest == Some("windows")
            && spec.get("image").and_then(Value::as_str) != Some(WINDOWS_DESKTOP)
        {
            return Err(usage(
                "To set a Windows display size, use --image windows-desktop.",
            ));
        }
    }
    Ok(())
}

/// one --private-network: its id or name, and the address asked for in it
pub struct PrivateNetwork {
    name: String,
    ip: Option<String>,
}

/// every --private-network, checked for shape before the verb runs
pub fn private_networks(values: &Values) -> Result<Vec<PrivateNetwork>> {
    let parse = |value: &String| {
        let (name, ip) = match value.split_once(':') {
            Some((name, ip)) => (name, Some(ip.parse::<std::net::Ipv4Addr>().ok()?)),
            None => (value.as_str(), None),
        };
        (!name.is_empty()).then(|| PrivateNetwork {
            name: name.to_owned(),
            ip: ip.map(|ip| ip.to_string()),
        })
    };
    values
        .list("private-network")
        .unwrap_or_default()
        .iter()
        .map(|value| {
            parse(value).ok_or_else(|| usage("--private-network takes <id|name>[:<IPv4 address>]"))
        })
        .collect()
}

/// the create's options with its private networks looked up by name, one listing however many there are
pub async fn create_spec(ctx: &Ctx) -> Result<Spec> {
    let mut spec = sandbox_spec(&ctx.values, true)?;
    let mut listed: Option<Vec<Value>> = None;
    let mut joined = Vec::new();
    for PrivateNetwork { name, ip } in &ctx.networks {
        let id = if name.starts_with("net_") {
            name.to_owned()
        } else {
            if listed.is_none() {
                listed = Some(list_networks(&ctx.api).await?);
            }
            let found = listed
                .iter()
                .flatten()
                .find(|network| network["name"] == *name)
                .and_then(|network| network["id"].as_str());
            found
                .ok_or_else(|| {
                    Error::from(ApiError::new(
                        format!("network {} not found", quoted(name)),
                        404,
                        Some("network_not_found"),
                    ))
                })?
                .to_owned()
        };
        joined.push(match ip {
            Some(ip) => json!({ "id": id, "ip": ip }),
            None => json!({ "id": id }),
        });
    }
    match joined.len() {
        0 => {}
        1 => {
            spec.insert("privateNetwork".into(), joined.remove(0));
        }
        _ => {
            spec.insert("privateNetworks".into(), joined.into());
        }
    }
    Ok(spec)
}

async fn list_networks(api: &Api) -> Result<Vec<Value>> {
    let mut answer: Value = api
        .request("list private networks", Method::GET, "/v1/networks")
        .timeout(SHORT)
        .no_hint()
        .json()
        .await?;
    Ok(answer["networks"]
        .as_array_mut()
        .map(std::mem::take)
        .unwrap_or_default())
}

/// seconds a create may wait in line for room: --wait, 0 for --no-wait, else the default
pub fn wait_seconds(values: &Values) -> Result<u64> {
    match (values.has("no-wait"), values.text("wait")) {
        (true, Some(_)) => Err(usage("--wait and --no-wait don't go together")),
        (true, None) => Ok(0),
        (false, Some(wait)) => parse_seconds(wait, "--wait"),
        (false, None) => Ok(DEFAULT_WAIT_S),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_pairs_keep_their_order_and_the_last_value() {
        let env = |pairs: &[&str]| {
            let args: Vec<String> = pairs.iter().map(|pair| format!("--env={pair}")).collect();
            let options = [crate::core::args::text("env").multiple()];
            let parsed = crate::core::args::parse(&args, &options, false).unwrap();
            parse_env(&parsed.values)
                .map(|env| env.map(|env| Value::from(env).to_string()))
                .map_err(|error| error.to_string())
        };
        let path = json!({ "PATH": std::env::var("PATH").unwrap() }).to_string();
        assert_eq!(env(&[]), Ok(None));
        assert_eq!(env(&["PATH"]), Ok(Some(path)));
        assert_eq!(
            env(&["B=1", "_a2=x=y", "B=", "C=ä b"]),
            Ok(Some(r#"{"B":"","_a2":"x=y","C":"ä b"}"#.into()))
        );
        for pair in ["=x", "", "2A=1", "A-B=1", "Ä=1"] {
            let refused = format!("--env {}: expected NAME=value or NAME", quoted(pair));
            assert_eq!(env(&[pair]), Err(refused));
        }
        assert_eq!(
            env(&["KYORA_TEST_UNSET"]),
            Err("--env KYORA_TEST_UNSET: $KYORA_TEST_UNSET is not set here".into())
        );
    }

    #[test]
    fn egress_hosts_follow_the_shared_rules() {
        for (given, expected) in [
            ("Registry.NPMJS.org.", Some("registry.npmjs.org")),
            ("*.kyora.run", Some("*.kyora.run")),
            (
                "r3---sn-abc.googlevideo.com",
                Some("r3---sn-abc.googlevideo.com"),
            ),
            ("bücher.example", Some("xn--bcher-kva.example")),
            ("blob.core.windows.net", Some("blob.core.windows.net")),
            ("*.co.uk", None),
            ("*.run.app", None),
            ("run.app", Some("run.app")),
            ("github.io", None),
            ("com", None),
            ("127.0.0.1", None),
            ("https://example.com", None),
            ("a_b.example.com", None),
        ] {
            assert_eq!(egress_host(given).as_deref(), expected, "{given}");
        }
    }

    #[test]
    fn image_refs_name_one_version() {
        let hash = "a".repeat(64);
        for text in ["app@1", "app@123456789", &format!("app@sha256:{hash}")] {
            assert!(is_image_ref(text), "{text}");
        }
        for text in [
            "app",
            "app@0",
            "app@01",
            "App@1",
            "app@1234567890",
            "app@sha256:abc",
            "@1",
        ] {
            assert!(!is_image_ref(text), "{text}");
        }
    }
}
