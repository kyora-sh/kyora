use super::file_error;
use super::push::{PushOptions, push};
use super::refs::{Image, newest};
use super::spec::{self, Problems, Spec, hex};
use crate::commands::groups::Group;
use crate::commands::vms::stream::{self, Command, Lines, Stream};
use crate::commands::vms::transfer::{self, PullOptions, UploadOptions, list_files};
use crate::core::client::{Api, SHORT};
use crate::core::names::id_of;
use crate::core::output::{Error, FAILED, Result, note};
use crate::core::sandboxes::CreateOptions;
use crate::core::units::{format_bytes, format_duration, json_number, plain};
use kyora_switch::json::{number, stringify};
use reqwest::Method;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// where the builder and the spec's files go in the builder sandbox, and what it builds there
const REMOTE_DIR: &str = "/work/.kyora-image-build";
const OUTPUT: &str = "/work/rootfs.ext4";
const OUTPUT_NAME: &str = "rootfs.ext4";
/// an image is at most this big
const MAX_ROOT_GB: u64 = 48;
/// what the sandbox lives past the build, for the download of the image
const TTL_MARGIN_S: u64 = 3600;
const CREATE_WAIT_S: u64 = 15 * 60;

/// The builder that runs in the sandbox, carried here because the fleet's images may hold an older one or none: the path, mode and text
/// of each of its files, sorted by path.
const BUILDER: &[(&str, u32, &str)] = &[
    (
        "kyora-image-build",
        0o755,
        include_str!("../../../../image/builder/kyora-image-build"),
    ),
    (
        "lib/chroot-install.sh",
        0o755,
        include_str!("../../../../image/rootfs/chroot-install.sh"),
    ),
    (
        "lib/imagespec.py",
        0o644,
        include_str!("../../../../image/tools/imagespec.py"),
    ),
    (
        "lib/profiles.py",
        0o644,
        include_str!("../../../../image/tools/profiles.py"),
    ),
    (
        "lib/stages/apt.sh",
        0o644,
        include_str!("../../../../image/rootfs/stages/apt.sh"),
    ),
    (
        "lib/stages/delta.sh",
        0o644,
        include_str!("../../../../image/rootfs/stages/delta.sh"),
    ),
    (
        "lib/stages/extras.sh",
        0o644,
        include_str!("../../../../image/rootfs/stages/extras.sh"),
    ),
    (
        "lib/stages/kyora.sh",
        0o644,
        include_str!("../../../../image/rootfs/stages/kyora.sh"),
    ),
    (
        "lib/stages/toolchains.sh",
        0o644,
        include_str!("../../../../image/rootfs/stages/toolchains.sh"),
    ),
];

/// part of every content key, so that another builder builds anew
fn builder_hash() -> String {
    let mut hash = Sha256::new();
    for (path, mode, text) in BUILDER {
        let length = text.encode_utf16().count();
        hash.update(format!("{path}\0{mode}\0{length}\0{text}"));
    }
    format!("sha256:{}", hex(hash))
}

pub enum Failure {
    /// the build's own verdict, with the exit code for it: 2 for a spec at fault, 1 for a build that failed
    Build(String, i32),
    Kyora(Error),
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Self::Kyora(error)
    }
}

impl From<Problems> for Failure {
    fn from(problems: Problems) -> Self {
        Self::Build(problems.to_string(), 2)
    }
}

pub struct Options<'a> {
    /// the spec's file, or what stands for it in messages when `raw` is the spec
    pub path: String,
    pub raw: Option<Value>,
    pub name: Option<&'a str>,
    pub region: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}

pub struct Built {
    pub image: Image,
    pub cached: bool,
    pub key: String,
    /// the base and its fleet build
    pub base: String,
    pub duration: Duration,
}

impl Built {
    pub fn report(&self) -> Value {
        let image = &self.image;
        json!({
            "ref": image.pin(),
            "name": image.name(),
            "version": image.version(),
            "digest": format!("sha256:{}", image.sha256()),
            "region": image.region(),
            "sizeBytes": image.bytes(),
            "storedBytes": image.0["storedBytes"],
            "durationMs": self.duration.as_millis() as u64,
            "cached": self.cached,
            "id": image.id(),
            "key": self.key,
            "base": self.base,
        })
    }
}

/// Builds a spec into the next version of its name, or finds the version that was built from the same inputs. A throwaway sandbox boots
/// the base and builds there. The image comes down to this computer and is pushed from here, so no credential of the account is ever in
/// a sandbox where the spec's own steps ran as root.
pub async fn build(api: &Api, options: &Options<'_>) -> Result<Built, Failure> {
    let started = Instant::now();
    let spec = match &options.raw {
        Some(raw) => spec::check(raw, &options.path, options.name)?,
        None => spec::load(&options.path, options.name)?,
    };
    let region = match options.region {
        Some(region) => Some(region.to_owned()),
        None => default_region(api).await?,
    };
    note(format_args!(
        "{}: base {}, {} file(s), in {}",
        spec.name,
        spec.base,
        spec.files.len(),
        region.as_deref().unwrap_or("your default region")
    ));
    let mut listed: Value = api
        .request("list images", Method::GET, "/v1/images")
        .timeout(SHORT)
        .json()
        .await?;
    let images = super::account_images(&mut listed);
    let build = Build {
        api,
        options,
        spec: &spec,
        region: region.as_deref(),
        images: &images,
        builder: builder_hash(),
        started,
    };
    let keys: Vec<String> = fleet_builds(&listed, &spec.base, build.region)
        .map(|base| spec.content_key(base, &build.builder))
        .collect();
    if let Some(known) = build.cached(&keys) {
        note(format_args!(
            "{} has the same spec, files and base: reusing it (cached)",
            known.pin()
        ));
        let key = known.text("specKey").unwrap_or_default().to_owned();
        let base = known.text("base").unwrap_or(&spec.base).to_owned();
        return Ok(build.done(known.clone(), true, key, base));
    }

    let scratch = tempfile::Builder::new()
        .prefix("kyora-image-build-")
        .tempdir()
        .map_err(Error::from)?;
    let sandbox = build.create().await?;
    let id = id_of(&sandbox);
    let built = build.on(id, scratch.path()).await;
    match api.destroy(id).await {
        Ok(_) => note(format_args!("builder {id} destroyed")),
        Err(error) => note(format_args!(
            "could not destroy the builder {id} ({error}): {} rm {id}",
            Group::Vms.command()
        )),
    }
    built
}

/// where a create that names no region goes for this account; None when the server has no regions
async fn default_region(api: &Api) -> Result<Option<String>> {
    let regions: Result<Value> = api
        .request("list regions", Method::GET, "/v1/regions")
        .timeout(SHORT)
        .json()
        .await;
    match regions {
        Ok(regions) => Ok(regions["you"]["region"].as_str().map(str::to_owned)),
        Err(error) if matches!(error.status(), Some(404 | 501)) => Ok(None),
        Err(error) => Err(error),
    }
}

/// the builds of a fleet image that the region's machines boot it from; none when kyora cloud doesn't say
fn fleet_builds<'a>(
    listed: &'a Value,
    image: &str,
    region: Option<&str>,
) -> impl Iterator<Item = &'a str> {
    let images = listed["images"].as_array().into_iter().flatten();
    let found = images.into_iter().find(|entry| entry["name"] == image);
    found
        .and_then(|entry| entry["regions"].as_array())
        .into_iter()
        .flatten()
        .filter(move |entry| region.is_none_or(|region| entry["region"] == region))
        .flat_map(|entry| entry["builds"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
}

struct Build<'a> {
    api: &'a Api,
    options: &'a Options<'a>,
    spec: &'a Spec,
    region: Option<&'a str>,
    /// the account's
    images: &'a [Image],
    builder: String,
    started: Instant,
}

impl Build<'_> {
    fn done(&self, image: Image, cached: bool, key: String, base: String) -> Built {
        Built {
            image,
            cached,
            key,
            base,
            duration: self.started.elapsed(),
        }
    }

    /// the newest ready version of the name with one of these keys, in the region
    fn cached(&self, keys: &[String]) -> Option<&Image> {
        let has_key = |image: &Image| {
            image
                .text("specKey")
                .is_some_and(|key| keys.iter().any(|known| known == key))
        };
        newest(self.images, |image| {
            image.name() == self.spec.name
                && image.is_ready()
                && has_key(image)
                && (self.region.is_none() || image.region() == self.region)
        })
    }

    async fn create(&self) -> Result<Value> {
        let build = &self.spec.build;
        let mut spec = Map::from_iter([
            ("name".to_owned(), builder_name(&self.spec.name).into()),
            ("image".to_owned(), self.spec.base.as_str().into()),
        ]);
        if let Some(region) = self.region {
            spec.insert("region".into(), region.into());
        }
        spec.insert("vcpus".into(), build.vcpus.clone());
        spec.insert("memoryMb".into(), json_number(build.memory_mb));
        spec.insert("diskGb".into(), build.disk_gb.into());
        spec.insert("network".into(), build.network.into());
        if !build.allow.is_empty() && build.network != "open" {
            spec.insert("egressAllow".into(), json!(build.allow));
        }
        let ttl = build.timeout_seconds + TTL_MARGIN_S;
        spec.insert("ttlSeconds".into(), ttl.into());
        spec.insert("idleSeconds".into(), 0.into());
        spec.insert("labels".into(), json!({ "image-build": self.spec.name }));
        let options = CreateOptions {
            wait: CREATE_WAIT_S,
            cancel: Some(self.options.cancel),
            on_queued: None,
        };
        let sandbox = self.api.create(&spec, &options).await?;
        let place = sandbox["region"].as_str().filter(|place| !place.is_empty());
        note(format_args!(
            "builder {}{}: {} vCPUs, {} GiB, {} GB disk, network {}",
            id_of(&sandbox),
            place
                .map(|place| format!(" in {place}"))
                .unwrap_or_default(),
            plain(&build.vcpus),
            number(build.memory_mb / 1024.0),
            build.disk_gb,
            build.network
        ));
        Ok(sandbox)
    }

    /// the build in the sandbox `id`, once it runs
    async fn on(&self, id: &str, scratch: &Path) -> Result<Built, Failure> {
        let (api, spec, cancel) = (self.api, self.spec, self.options.cancel);
        let base_build = self.base_build(id).await?;
        let key = spec.content_key(&base_build, &self.builder);
        let base = format!("{}@{base_build}", spec.base);
        if let Some(known) = self.cached(std::slice::from_ref(&key)) {
            note(format_args!(
                "{} has the same spec, files and base ({base_build}): reusing it (cached)",
                known.pin()
            ));
            return Ok(self.done(known.clone(), true, key, base));
        }
        let start: String = key.chars().take(19).collect();
        note(format_args!("base {base}, key {start}…"));

        let upload = scratch.join("upload");
        stage(spec, &upload)?;
        let listing = list_files(&upload, false).await?;
        let options = UploadOptions::default();
        transfer::push(api, id, &listing, REMOTE_DIR, &options, Some(cancel), None).await?;

        let started = Instant::now();
        let bytes = self.run(id).await?;
        note(format_args!(
            "built {} in {}; downloading it",
            format_bytes(bytes),
            format_duration(started.elapsed())
        ));
        let options = PullOptions {
            cancel: Some(cancel),
            ..PullOptions::default()
        };
        transfer::pull(api, id, OUTPUT, scratch, &options).await?;
        let options = PushOptions {
            name: &spec.name,
            region: self.region,
            spec_key: Some(&key),
            base: Some(&base),
            quiet: false,
        };
        let path = scratch.join(OUTPUT_NAME).display().to_string();
        let pushed = push(api, &path, options).await?;
        Ok(self.done(pushed.image, false, key, base))
    }

    /// the fleet build of the base that the sandbox booted
    async fn base_build(&self, id: &str) -> Result<String, Failure> {
        let command = Command {
            cmd: vec!["cat".into(), "/etc/kyora-image.json".into()],
            cwd: Some("/work".into()),
            timeout_seconds: Some(60),
            ..Command::default()
        };
        let read = tokio::select! {
            () = self.options.cancel.cancelled() => return Err(Error::Interrupted.into()),
            read = stream::collect(self.api, id, command) => read?,
        };
        let manifest: Value = serde_json::from_str(&read.stdout).unwrap_or_default();
        match manifest["id"].as_str().filter(|id| !id.is_empty()) {
            Some(build) if read.code == 0 => Ok(build.to_owned()),
            _ => Err(Failure::Build(
                format!(
                    "the builder's base ({}) has no /etc/kyora-image.json with an id: not a kyora image?",
                    self.spec.base
                ),
                FAILED,
            )),
        }
    }

    /// runs the builder with its log shown here; the image's size
    async fn run(&self, id: &str) -> Result<u64, Failure> {
        let command = Command {
            cmd: ["sudo", "-n", "/bin/bash", &format!("{REMOTE_DIR}/build.sh")]
                .map(str::to_owned)
                .to_vec(),
            cwd: Some("/work".into()),
            timeout_seconds: Some(self.spec.build.timeout_seconds + 300),
            ..Command::default()
        };
        let mut log = Log::default();
        let mut output = |stream: Stream, data: &[u8]| log.push(stream, data);
        let options = stream::Options {
            cancel: Some(self.options.cancel),
            output: Some(&mut output),
            ..stream::Options::default()
        };
        let outcome = stream::run(self.api, id, command, options).await?;
        let result = log.end();
        let error = result.as_ref().and_then(|result| result.get("error"));
        if let Some(result) = &result
            && error.is_none()
            && outcome.code == 0
        {
            return Ok(result["fsBytes"].as_f64().unwrap_or_default() as u64);
        }
        let said = |name: &str| error.and_then(|error| error[name].as_str());
        let reason = said("code").unwrap_or(if outcome.error.is_some() {
            "exec_failed"
        } else {
            "build_failed"
        });
        let field = said("field").filter(|field| !field.is_empty());
        let field = field.map(|field| format!(" ({field})")).unwrap_or_default();
        let exited = format!("the build exited {}", outcome.code);
        let why = said("message")
            .or(outcome.error.as_deref())
            .unwrap_or(&exited);
        let code = match outcome.code {
            2 => 2,
            _ if reason == "invalid_spec" => 2,
            124 => 124,
            _ => 1,
        };
        Err(Failure::Build(
            format!("build failed: {reason}{field}: {why}"),
            code,
        ))
    }
}

fn builder_name(image: &str) -> String {
    let start: String = image.chars().take(18).collect();
    let id = uuid::Uuid::new_v4().simple().to_string();
    format!("build-{}-{}", start.trim_end_matches('-'), &id[..5])
}

/// the script that the builder sandbox runs as root
fn driver(spec: &Spec) -> String {
    let quoted = |text: &str| format!("'{}'", text.replace('\'', "'\\''"));
    let room = spec.build.disk_gb.saturating_sub(8).clamp(4, MAX_ROOT_GB);
    [
        ("@REMOTE_DIR@", REMOTE_DIR.to_owned()),
        ("@OUTPUT@", OUTPUT.to_owned()),
        ("@NAME@", quoted(&spec.name)),
        ("@BASE_REF@", quoted(&format!("kyora/{}", spec.base))),
        ("@TIMEOUT@", spec.build.timeout_seconds.to_string()),
        ("@MAX_ROOT_GB@", room.to_string()),
    ]
    .iter()
    .fold(
        include_str!("build.sh").to_owned(),
        |script, (name, value)| script.replace(name, value),
    )
}

/// lays out what goes up: the builder, the compiled spec, its files and the driver
fn stage(spec: &Spec, dir: &Path) -> Result<(), Failure> {
    for (path, mode, text) in BUILDER {
        write(&dir.join(path), text, *mode)?;
    }
    let compiled = stringify(&spec.compiled, 2);
    write(&dir.join("spec.json"), &format!("{compiled}\n"), 0o644)?;
    let list: String = (spec.files.iter().enumerate())
        .map(|(at, file)| format!("{at} {} {}\n", file.mode, file.path))
        .collect();
    write(&dir.join("files.list"), &list, 0o644)?;
    let files = dir.join("files");
    std::fs::create_dir_all(&files).map_err(file_error("mkdir", &files))?;
    for (at, file) in spec.files.iter().enumerate() {
        spec.stage(file, &files.join(at.to_string()))?;
    }
    write(&dir.join("build.sh"), &driver(spec), 0o755)?;
    Ok(())
}

fn write(path: &Path, text: &str, mode: u32) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(file_error("mkdir", dir))?;
    }
    std::fs::write(path, text).map_err(file_error("open", path))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::Permissions::from_mode(mode);
        std::fs::set_permissions(path, mode).map_err(file_error("chmod", path))?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    Ok(())
}

/// the builder's output, shown a line at a time
#[derive(Default)]
struct Log {
    stdout: Lines,
    stderr: Lines,
    /// the last word of the builder: the image's size, or its error
    result: Option<Value>,
}

impl Log {
    fn push(&mut self, stream: Stream, data: &[u8]) {
        if stream == Stream::Stderr {
            self.stderr.push(data);
            while let Some(line) = self.stderr.next() {
                note(String::from_utf8_lossy(line));
            }
            return;
        }
        self.stdout.push(data);
        while let Some(line) = self.stdout.next() {
            match render(&String::from_utf8_lossy(line)) {
                Line::Text(text) => note(text),
                Line::Result(result) => self.result = Some(result),
            }
        }
    }

    /// shows what came without its newline
    fn end(mut self) -> Option<Value> {
        for stream in [Stream::Stdout, Stream::Stderr] {
            let lines = match stream {
                Stream::Stdout => &self.stdout,
                Stream::Stderr => &self.stderr,
            };
            if !lines.rest().is_empty() {
                self.push(stream, b"\n");
            }
        }
        self.result
    }
}

#[derive(Debug, PartialEq)]
enum Line {
    Text(String),
    Result(Value),
}

/// a line of the builder's NDJSON log as people read it; any other line as it came
fn render(line: &str) -> Line {
    let record: Value = match serde_json::from_str(line) {
        Ok(record @ (Value::Object(_) | Value::Array(_))) => record,
        _ => return Line::Text(line.to_owned()),
    };
    if record.get("fsBytes").is_some() || record.get("error").is_some() {
        return Line::Result(record);
    }
    let data = record["data"].as_str().unwrap_or_default();
    if record["stream"] == "sys" {
        return Line::Text(format!("==> {data}"));
    }
    let phase = record["phase"].as_str().unwrap_or("build");
    let step = Some(&record["step"]).filter(|step| step.is_number());
    let step = step
        .map(|step| format!(" {}", plain(step)))
        .unwrap_or_default();
    Line::Text(format!("[{phase}{step}] {data}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_builders_log_reads_as_text() {
        for (line, text) in [
            (r#"{"stream":"sys","data":"pack done"}"#, "==> pack done"),
            (
                r#"{"phase":"npm","step":null,"stream":"out","data":"added 1 package"}"#,
                "[npm] added 1 package",
            ),
            (r#"{"phase":"run","step":2,"data":"ok"}"#, "[run 2] ok"),
            ("not json", "not json"),
            ("5", "5"),
            ("[1]", "[build] "),
        ] {
            assert_eq!(render(line), Line::Text(text.into()));
        }
        let result = json!({ "fsBytes": 4_194_304 });
        assert_eq!(render(&result.to_string()), Line::Result(result));
    }

    #[test]
    fn a_last_line_without_its_newline_counts() {
        let mut log = Log::default();
        log.push(Stream::Stdout, b"{\"fsBytes\"");
        log.push(Stream::Stdout, b": 7}");
        assert_eq!(log.end(), Some(json!({ "fsBytes": 7 })));
    }

    #[test]
    fn the_builders_files_are_sorted() {
        assert!(BUILDER.is_sorted_by_key(|(path, ..)| path));
        assert_eq!(builder_hash().len(), 71);
    }

    #[test]
    fn a_builders_name_is_short() {
        let name = builder_name("a-very-long-image-name");
        assert!(
            name.starts_with("build-a-very-long-image-") && name.len() == 29,
            "{name}"
        );
        assert!(builder_name("ab---------------------").starts_with("build-ab-"));
    }
}
