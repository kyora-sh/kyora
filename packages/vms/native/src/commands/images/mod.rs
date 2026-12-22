mod build;
mod chunks;
pub mod js;
mod kyora_yml;
mod push;
pub mod refs;
mod spec;

use super::groups::Group;
use super::vms::Ctx;
use super::vms::transfer::{file_error, local};
use crate::core::args::{self, Opt, Values, flag, text};
use crate::core::client::{Api, ApiError, SHORT};
use crate::core::config;
use crate::core::interrupt::Interrupt;
use crate::core::output::{Error, FAILED, Result, json, note, println};
use crate::core::units::{fixed, format_bytes, format_duration, plain, quoted};
use build::{Built, Failure};
use kyora_switch::json::{number, stringify};
use kyora_yml::sorted_unique;
use push::{PushOptions, image_path, push};
use refs::{Image, find_version, is_account_image_name, is_image_id, is_image_ref, newest};
use reqwest::Method;
use serde_json::{Map, Value, json};
use spec::SPEC_FILE;
use std::path::Path;

const OPTIONS: &[Opt] = &[
    text("name"),
    text("region"),
    text("from"),
    text("file"),
    text("package").multiple(),
    text("allow").multiple(),
    flag("json"),
];

/// `kyora image …`
pub async fn main(args: &[String]) -> Result<i32> {
    let help = "kyora";
    let parsed = args::parse(args, OPTIONS, true).map_err(|error| Error::usage(help, error))?;
    let api = Api::new(&config::load()?);
    let call = Call {
        api: &api,
        words: &parsed.positionals,
        values: &parsed.values,
        json: parsed.values.has("json"),
        help,
    };
    call.run().await
}

/// `kyora vms image …` and `kyora vms images …`, which is also the fleet's list and the rebuild of a profile on its machines
pub async fn vms(ctx: &Ctx) -> Result<i32> {
    let help = Group::Vms.command();
    let call = Call {
        api: &ctx.api,
        words: &ctx.positionals,
        values: &ctx.values,
        json: ctx.json,
        help: &help,
    };
    if ctx.verb == "image" {
        return call.run().await;
    }
    let sub = ctx.positionals.first().map(String::as_str);
    let machines = ctx.values.has("node") || ctx.values.has("all");
    match sub {
        None => call.fleet().await,
        Some("build") if machines => call.fleet_build().await,
        Some(_) if machines => Err(call.usage("--node and --all go with images build <profile>")),
        Some(_) => call.run().await,
    }
}

/// takes the account's images out of the server's list
fn account_images(listed: &mut Value) -> Vec<Image> {
    let images = listed.get_mut("account").and_then(Value::as_array_mut);
    let images = images.map(std::mem::take).unwrap_or_default();
    images.into_iter().map(Image).collect()
}

/// one parsed image command
struct Call<'a> {
    api: &'a Api,
    words: &'a [String],
    values: &'a Values,
    json: bool,
    /// the command whose help a usage error names
    help: &'a str,
}

impl Call<'_> {
    fn usage(&self, message: impl Into<String>) -> Error {
        Error::usage(self.help, message)
    }

    /// `usage: kyora vms image <words>`
    fn usage_of(&self, words: &str) -> Error {
        self.usage(format!("usage: {} image {words}", Group::Vms.command()))
    }

    fn word(&self, at: usize) -> Option<&str> {
        let word = self.words.get(at).map(String::as_str);
        word.filter(|word| !word.is_empty())
    }

    fn given(&self, name: &str) -> Option<&str> {
        self.values.text(name).filter(|value| !value.is_empty())
    }

    fn names_or_places(&self) -> bool {
        self.given("name").is_some() || self.given("region").is_some()
    }

    async fn run(&self) -> Result<i32> {
        let sub = self.words.first().map(String::as_str);
        let builds = ["from", "file", "package", "allow"];
        if sub != Some("build") && builds.iter().any(|name| self.values.has(name)) {
            return Err(self.usage("--from, --file, --package and --allow go with image build"));
        }
        match sub {
            Some("build") => self.build().await,
            Some("check") => self.check(),
            Some("lock") => self.lock().await,
            Some("versions") => self.versions().await,
            Some("push") => self.push().await,
            Some("ls" | "list") => self.ls().await,
            Some("rm" | "delete") => self.rm().await,
            Some("usage") => self.month().await,
            _ => Err(self.usage_all()),
        }
    }

    fn usage_all(&self) -> Error {
        let vms = Group::Vms.command();
        self.usage(format!(
            "usage: {vms} image build [kyora.image.json] [--name N] [--region R] [--json]
       {vms} image build <name> --from gha-runner [--file setup.sh] [--package P]... [--allow HOST]... [--region R]
       {vms} image lock [kyora.image.json] [--name N]        pin the newest version in kyora.image.lock
       {vms} image check [dir] [--json]                     what CI makes of dir/.github/kyora.yml; 1 when it refuses some
       {vms} image ls | versions <name> | rm <name@N|img_…> | usage
       {vms} image push <file.ext4> --name N [--region R]"
        ))
    }

    async fn listed(&self) -> Result<Vec<Image>> {
        let mut listed: Value = self
            .api
            .request("list images", Method::GET, "/v1/images")
            .timeout(SHORT)
            .json()
            .await?;
        Ok(account_images(&mut listed))
    }

    async fn versions(&self) -> Result<i32> {
        let name = self.word(1).filter(|_| self.word(2).is_none());
        let Some(name) = name.filter(|_| !self.names_or_places()) else {
            return Err(self.usage_of("versions <name>"));
        };
        let mut versions = self.listed().await?;
        versions.retain(|image| image.name() == name);
        versions.sort_by_key(|image| std::cmp::Reverse(image.version()));
        if self.json {
            json(&json!({ "name": name, "versions": versions }));
            return Ok(0);
        }
        if versions.is_empty() {
            note(format_args!(
                "no versions of {name} in this account ({} image ls)",
                Group::Vms.command()
            ));
        }
        for image in &versions {
            let base = image.text("base").filter(|base| !base.is_empty());
            println(format_args!(
                "{}  {}  {}  {}  sha256:{}  {}  {}{}",
                image.text("ref").unwrap_or_default(),
                image.text("status").unwrap_or_default(),
                image.region().unwrap_or("-"),
                format_bytes(image.bytes()),
                start(image.sha256(), 12),
                image.id(),
                at(image.text("readyAt").or(image.text("createdAt"))),
                base.map(|base| format!("  on {base}")).unwrap_or_default()
            ));
        }
        Ok(0)
    }

    async fn push(&self) -> Result<i32> {
        let Some(path) = self.word(1).filter(|_| self.word(2).is_none()) else {
            return Err(self.usage_of("push <file.ext4> --name <name> [--region <id>]"));
        };
        let name = self.values.text("name");
        let Some(name) = name.filter(|name| is_account_image_name(name)) else {
            return Err(self.usage("image push needs --name: 1-64 characters of a-z, 0-9 and -, starting with a letter"));
        };
        let options = PushOptions {
            name,
            region: self.given("region"),
            quiet: self.json,
            ..PushOptions::default()
        };
        let pushed = push(self.api, path, options).await?;
        if self.json {
            let mut report = pushed.image.0;
            if let Some(report) = report.as_object_mut() {
                report.insert("uploaded".into(), pushed.uploaded.into());
                report.insert("uploadedBytes".into(), pushed.uploaded_bytes.into());
            }
            json(&report);
        } else {
            println(pushed.image.text("ref").unwrap_or(pushed.image.id()));
        }
        Ok(0)
    }

    async fn ls(&self) -> Result<i32> {
        if self.word(1).is_some() || self.names_or_places() {
            return Err(self.usage_of("ls"));
        }
        let images = self.listed().await?;
        let names = sorted_unique(images.iter().map(|image| image.name().to_owned()));
        let groups: Vec<Named<'_>> = names.iter().map(|name| Named::of(name, &images)).collect();
        if self.json {
            let names: Vec<Value> = groups.iter().map(Named::report).collect();
            json(&json!({ "images": images, "names": names }));
            return Ok(0);
        }
        if groups.is_empty() {
            note(format_args!(
                "no images in this account yet: {} image build",
                Group::Vms.command()
            ));
        }
        for group in &groups {
            println(group.line());
        }
        Ok(0)
    }

    async fn rm(&self) -> Result<i32> {
        let wanted = self.word(1).filter(|_| self.word(2).is_none());
        let Some(wanted) = wanted.filter(|_| !self.names_or_places()) else {
            return Err(self.usage_of("rm <name@N|img_…>"));
        };
        let vms = Group::Vms.command();
        let id = if is_image_id(wanted) {
            wanted.to_owned()
        } else if is_image_ref(wanted) {
            let images = self.listed().await?;
            let missing = || {
                let message = format!("no such image: {wanted} ({vms} image versions)");
                Error::from(ApiError::new(message, 404, Some("image_not_found")))
            };
            find_version(&images, wanted)
                .ok_or_else(missing)?
                .id()
                .to_owned()
        } else {
            return Err(self.usage(format!(
                "image rm takes one version: name@N or img_… ({vms} image versions {wanted}), got {}",
                quoted(wanted)
            )));
        };
        self.api
            .request("delete image", Method::DELETE, image_path(&id))
            .timeout(SHORT)
            .send()
            .await?;
        if self.json {
            json(&json!({ "deleted": id, "ref": wanted }));
        }
        Ok(0)
    }

    async fn month(&self) -> Result<i32> {
        if self.word(1).is_some() || self.names_or_places() {
            return Err(self.usage_of("usage"));
        }
        let used: Value = self
            .api
            .request("image usage", Method::GET, "/v1/images/usage")
            .timeout(SHORT)
            .json()
            .await?;
        if self.json {
            json(&used);
            return Ok(0);
        }
        let amount = |name: &str| used[name].as_f64().unwrap_or_default();
        println(format_args!(
            "{}: {} stored in {} image(s), {} GB-months so far, ${} at ${}/GB-month",
            used["month"].as_str().unwrap_or_default(),
            format_bytes(amount("storedBytes") as u64),
            plain(&used["images"]),
            fixed(amount("gbMonths"), 4),
            fixed(amount("usd"), 4),
            number(amount("rate"))
        ));
        Ok(0)
    }

    /// 0 when CI takes all of the file, warnings or not; 1 when it ignores the file or an image in it; 2 without a file
    fn check(&self) -> Result<i32> {
        if self.word(2).is_some() || self.names_or_places() {
            return Err(self.usage_of("check [dir] [--json]"));
        }
        let dir = local(self.words.get(1).map_or(".", String::as_str))?;
        let is_there = |file: &&str| dir.join(file).is_file();
        let Some(file) = kyora_yml::PATHS.into_iter().find(is_there) else {
            note(format_args!(
                "image check: no {} in {}",
                kyora_yml::PATHS.join(" or "),
                dir.display()
            ));
            return Ok(2);
        };
        let (parsed, refused) = match read_head(&dir.join(file)) {
            Ok(bytes) if bytes.len() > kyora_yml::MAX_BYTES => kyora_yml::too_large(),
            Ok(bytes) => kyora_yml::parse(&String::from_utf8_lossy(&bytes)),
            Err(error) => kyora_yml::unreadable(&format!("can't be read ({error})")),
        };
        if self.json {
            let mut report = Map::from_iter([
                ("file".to_owned(), file.into()),
                ("ok".to_owned(), refused.is_empty().into()),
                ("refused".to_owned(), json!(refused)),
            ]);
            if let Value::Object(parsed) = json!(parsed) {
                report.extend(parsed);
            }
            json(&report);
        } else {
            for warning in &parsed.warnings {
                println(format_args!("{file}: {warning}"));
            }
            if !refused.is_empty() {
                println(format_args!("{file}: refused {}", refused.join(", ")));
            } else if parsed.warnings.is_empty() {
                println(format_args!("{file}: ok"));
            }
        }
        Ok(i32::from(!refused.is_empty()))
    }

    /// 0 built or reused, 1 the build failed, 2 a bad spec, 125 kyora failed
    async fn build(&self) -> Result<i32> {
        if self.word(2).is_some() {
            return Err(self.usage_all());
        }
        let mut name = self.values.text("name");
        if name.is_some_and(|name| !is_account_image_name(name)) {
            return Err(self
                .usage("--name takes 1-64 lowercase letters, digits and dashes, a letter first"));
        }
        let spec = self.words.get(1).map(String::as_str);
        let mut raw = None;
        let path = if let Some(from) = self.values.text("from") {
            // the word is the image's name here, not a spec
            if let (Some(spec), Some(name)) = (spec, name)
                && spec != name
            {
                return Err(self.usage(format!(
                    "image build --from: the name is {spec} or --name {name}, not both"
                )));
            }
            name = name.or(spec);
            let Some(name) = name else {
                return Err(self.usage(format!("image build --from needs the image's name: {} images build <name> --from gha-runner --file setup.sh", Group::Vms.command())));
            };
            if !is_account_image_name(name) {
                return Err(self.usage(
                    "the image's name is 1-64 lowercase letters, digits and dashes, a letter first",
                ));
            }
            raw = Some(self.spec_on(name, from)?);
            format!("--from {from}")
        } else if ["file", "package", "allow"]
            .iter()
            .any(|name| self.values.has(name))
        {
            return Err(self.usage(
                "--file, --package and --allow go with --from <base>, e.g. --from gha-runner",
            ));
        } else {
            local(spec.unwrap_or(SPEC_FILE))?.display().to_string()
        };
        let interrupt = Interrupt::new();
        let options = build::Options {
            path,
            raw,
            name,
            region: self.given("region"),
            cancel: interrupt.token(),
        };
        let failure = match build::build(self.api, &options).await {
            Ok(built) => {
                self.report(&built);
                return Ok(0);
            }
            Err(failure) => failure,
        };
        if let Some(code) = interrupt.code() {
            return Ok(code);
        }
        match failure {
            Failure::Build(message, code) => {
                note(message);
                Ok(code)
            }
            Failure::Kyora(error) => {
                note(&error);
                Ok(error.exit_code())
            }
        }
    }

    fn report(&self, built: &Built) {
        if self.json {
            return json(&built.report());
        }
        let image = &built.image;
        note(format_args!(
            "{}{}: {}, sha256:{}…, in {}, {}; boot it with {} create --image {}",
            image.pin(),
            if built.cached { " (cached)" } else { "" },
            format_bytes(image.bytes()),
            start(image.sha256(), 12),
            image.region().unwrap_or("-"),
            format_duration(built.duration),
            Group::Vms.command(),
            image.pin()
        ));
        println(image.pin());
    }

    /// the spec that a kyora.yml's `image:` makes, from a setup script and packages
    fn spec_on(&self, name: &str, base: &str) -> Result<Value> {
        let packages = self.values.list("package").unwrap_or_default();
        if let Some(item) = packages.iter().find(|item| !kyora_yml::is_package(item)) {
            return Err(self.usage(format!(
                "--package takes an Ubuntu package name: {}",
                quoted(item)
            )));
        }
        let file = self.values.text("file");
        if file.is_none() && packages.is_empty() {
            return Err(self.usage(
                "image build --from needs what to add to the base: --file setup.sh or --package P",
            ));
        }
        let mut spec = Map::from_iter([
            ("name".to_owned(), name.into()),
            ("base".to_owned(), base.into()),
        ]);
        if !packages.is_empty() {
            let packages = sorted_unique(packages.iter().cloned());
            spec.insert("apt".into(), packages.into());
        }
        if let Some(file) = file {
            let path = Path::new(file);
            if !path.is_file() {
                return Err(self.usage(format!("--file {file}: no such file")));
            }
            let setup = std::fs::read(path).map_err(file_error("open", path))?;
            if !setup.is_empty() {
                let setup = String::from_utf8_lossy(&setup);
                spec.insert("run".into(), json!([setup]));
            }
        }
        if let Some(allow) = self.values.list("allow") {
            spec.insert("build".into(), json!({ "allow": allow }));
        }
        Ok(spec.into())
    }

    /// pins the newest version of the spec's name in kyora.image.lock next to the spec
    async fn lock(&self) -> Result<i32> {
        if self.word(2).is_some() || self.given("region").is_some() {
            return Err(self.usage_of("lock [kyora.image.json] [--name N]"));
        }
        let path = local(self.words.get(1).map_or(SPEC_FILE, String::as_str))?;
        let mut name = self.values.text("name").map(str::to_owned);
        if name.is_none() {
            let shown = path.display();
            if !path.is_file() {
                return Err(self.usage(format!("image lock: no {shown}; give the spec, or --name")));
            }
            let spec: Option<Value> = std::fs::read(&path)
                .ok()
                .and_then(|text| serde_json::from_slice(&text).ok())
                .filter(|spec: &Value| !spec.is_null());
            let spec =
                spec.ok_or_else(|| self.usage(format!("image lock: {shown} is not JSON")))?;
            name = spec["name"].as_str().map(str::to_owned);
        }
        let Some(name) = name.filter(|name| is_account_image_name(name)) else {
            return Err(self.usage("image lock: the spec has no image name; pass --name"));
        };
        let images = self.listed().await?;
        let latest = find_version(&images, &name).ok_or_else(|| {
            let message = format!(
                "no ready version of {name} in this account: {} image build first",
                Group::Vms.command()
            );
            Error::from(ApiError::new(message, 404, Some("image_not_found")))
        })?;
        let lock = refs::write_lock(path.parent().unwrap_or(&path), latest)?;
        let lock = lock.display();
        if self.json {
            json(&json!({
                "lock": lock.to_string(),
                "name": name,
                "ref": latest.text("ref"),
                "version": latest.version(),
                "digest": format!("sha256:{}", latest.sha256()),
                "id": latest.id(),
                "region": latest.region(),
            }));
        } else {
            note(format_args!(
                "{lock}: {name} pinned to {} (sha256:{}…)",
                latest.text("ref").unwrap_or_default(),
                start(latest.sha256(), 12)
            ));
        }
        Ok(0)
    }

    fn no_image_options(&self) -> Result<()> {
        let image = ["name", "region", "from", "file", "package", "allow"];
        if image.iter().any(|name| self.values.has(name)) {
            return Err(self.usage(format!(
                "usage: {} images [--json], or images build <profile> --node <name> | --all",
                Group::Vms.command()
            )));
        }
        Ok(())
    }

    /// the fleet's images and where they are
    async fn fleet(&self) -> Result<i32> {
        self.no_image_options()?;
        let listed: Value = self
            .api
            .request("list images", Method::GET, "/v1/images")
            .timeout(SHORT)
            .json()
            .await?;
        if self.json {
            json(&listed);
            return Ok(0);
        }
        let list = |value: &Value, name: &str| value[name].as_array().cloned().unwrap_or_default();
        let is = |value: &Value, name: &str| value[name] == true;
        for image in list(&listed, "images") {
            for region in list(&image, "regions") {
                let state = if is(&region, "available") {
                    "available"
                } else if is(&region, "building") {
                    "building"
                } else if is(&region, "unknown") {
                    "unknown"
                } else {
                    "missing"
                };
                let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
                println(format_args!(
                    "{}  {}  {state}",
                    text(&image["name"]),
                    text(&region["region"])
                ));
                for machine in list(&region, "machines") {
                    let present = match machine.get("present") {
                        Some(Value::Bool(true)) => "present",
                        Some(Value::Null) => "unknown",
                        _ => "missing",
                    };
                    println(format_args!(
                        "  {}  {present}{}  {}  {}  {}",
                        text(&machine["machine"]),
                        if is(&machine, "building") {
                            " (building)"
                        } else {
                            ""
                        },
                        text(&machine["version"]),
                        text(&machine["hash"]),
                        text(&machine["builtAt"])
                    ));
                }
            }
        }
        Ok(0)
    }

    /// starts the rebuild of a profile on one machine, or on all
    async fn fleet_build(&self) -> Result<i32> {
        self.no_image_options()?;
        let node = self.given("node");
        let profile = self.word(1).filter(|_| self.word(2).is_none());
        let Some(profile) = profile.filter(|_| node.is_some() != self.values.has("all")) else {
            return Err(self.usage(format!(
                "usage: {} images build <profile> --node <name> | --all",
                Group::Vms.command()
            )));
        };
        let place = match node {
            Some(node) => json!({ "profile": profile, "node": node }),
            None => json!({ "profile": profile, "all": true }),
        };
        let started: Value = self
            .api
            .request("build image", Method::POST, "/v1/images/build")
            .body_json(place)
            .timeout(SHORT)
            .json()
            .await?;
        let builds = started["builds"].as_array().map_or(&[][..], Vec::as_slice);
        let is_accepted = |build: &Value| build["accepted"] == true;
        if self.json {
            json(&started);
        } else {
            for build in builds {
                let machine = build["machine"].as_str().unwrap_or_default();
                if is_accepted(build) {
                    println(format_args!("{machine}: build accepted"));
                } else {
                    println(format_args!("{machine}: {}", stringify(&build["error"], 0)));
                }
            }
        }
        Ok(if builds.iter().all(is_accepted) {
            0
        } else {
            FAILED
        })
    }
}

/// a file's bytes, one more than the most CI reads at most
fn read_head(path: &Path) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(path)
        .map_err(file_error("open", path))?
        .take(kyora_yml::MAX_BYTES as u64 + 1)
        .read_to_end(&mut head)
        .map_err(file_error("read", path))?;
    Ok(head)
}

fn start(text: &str, length: usize) -> String {
    text.chars().take(length).collect()
}

/// an API time for people: `2026-10-06 12:00:00Z`
fn at(iso: Option<&str>) -> String {
    let time = iso.unwrap_or_default().replacen('T', " ", 1);
    let whole = time.strip_suffix('Z').and_then(|time| {
        let (whole, fraction) = time.rsplit_once('.')?;
        let digits = !fraction.is_empty() && fraction.bytes().all(|byte| byte.is_ascii_digit());
        digits.then(|| format!("{whole}Z"))
    });
    whole.unwrap_or(time)
}

/// an account's images of one name
struct Named<'a> {
    name: &'a str,
    latest: Option<&'a Image>,
    versions: usize,
    regions: Vec<String>,
    pending: usize,
}

impl<'a> Named<'a> {
    fn of(name: &'a str, images: &'a [Image]) -> Self {
        let all = || images.iter().filter(|image| image.name() == name);
        let ready = || all().filter(|image| image.is_ready());
        Self {
            name,
            latest: newest(images, |image| image.name() == name && image.is_ready()),
            versions: ready().count(),
            regions: sorted_unique(ready().map(|image| image.region().unwrap_or("-").to_owned())),
            pending: all().count() - ready().count(),
        }
    }

    fn report(&self) -> Value {
        json!({
            "name": self.name,
            "versions": self.versions,
            "regions": self.regions,
            "pending": self.pending,
            "latest": self.latest.and_then(|latest| latest.text("ref")),
            "sizeBytes": self.latest.map(Image::bytes),
        })
    }

    fn line(&self) -> String {
        let latest = self.latest.and_then(|latest| latest.text("ref"));
        let size = self.latest.map(|latest| format_bytes(latest.bytes()));
        let regions = self.regions.join(",");
        let pending = match self.pending {
            0 => String::new(),
            pending => format!("  ({pending} not ready)"),
        };
        format!(
            "{}  {}  {} version{}  {}  {}{pending}",
            self.name,
            latest.unwrap_or("-"),
            self.versions,
            if self.versions == 1 { "" } else { "s" },
            size.as_deref().unwrap_or("-"),
            if regions.is_empty() { "-" } else { &regions }
        )
    }
}
