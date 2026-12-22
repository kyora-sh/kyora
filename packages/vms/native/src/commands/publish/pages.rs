use super::files::{PageFile, page_files};
use crate::commands::vms::sandbox::storage::{Data, Storage, is_bucket};
use crate::commands::vms::sandbox::{rows, shown};
use crate::commands::vms::transfer::local;
use crate::core::args::{Opt, flag, parse, text};
use crate::core::client::{Api, ApiError, Request, SHORT, encode, until_cancelled};
use crate::core::config::{self, Config};
use crate::core::output::{Error, Result, note, print, print_json, println};
use crate::core::units::format_bytes;
use futures::future::join_all;
use reqwest::Method;
use serde::Serialize;
use serde_json::{Value, json};
use std::cell::Cell;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const DEFAULT_BUCKET: &str = "pages";
const IN_FLIGHT: usize = 8;
/// where a publish without a name goes: no page is called that, so its files are never among a named page's
const UNNAMED: &str = "_";
/// how long deleting old files may take
const CLEANUP: Duration = Duration::from_secs(5 * 60);

const OPTIONS: &[Opt] = &[
    text("name"),
    flag("public"),
    flag("spa"),
    text("bucket"),
    flag("keep-files"),
    flag("json"),
    flag("help").short('h'),
];

struct Verb {
    name: &'static str,
    args: usize,
    options: &'static [&'static str],
    usage: &'static str,
}

const VERBS: &[Verb] = &[
    Verb {
        name: "publish",
        args: 1,
        options: &["name", "public", "spa", "bucket"],
        usage: "kyora publish <dir|file> [--name N] [--public] [--spa] [--bucket B]",
    },
    Verb {
        name: "ls",
        args: 0,
        options: &[],
        usage: "kyora pages ls",
    },
    Verb {
        name: "show",
        args: 1,
        options: &[],
        usage: "kyora pages show <name>",
    },
    Verb {
        name: "rm",
        args: 1,
        options: &["keep-files"],
        usage: "kyora pages rm <name> [--keep-files]",
    },
    Verb {
        name: "login",
        args: 1,
        options: &[],
        usage: "kyora pages login <name>",
    },
];

fn usage(message: impl Into<String>) -> Error {
    Error::usage("kyora pages", message)
}

/// a DNS label; kyora cloud also refuses reserved names and ones under 4 characters
fn is_name(name: &str) -> bool {
    let fits = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-';
    (1..=63).contains(&name.len())
        && name.bytes().all(fits)
        && !name.starts_with('-')
        && !name.ends_with('-')
}

pub fn check_name(name: &str) -> Result<()> {
    if is_name(name) {
        return Ok(());
    }
    Err(usage(
        "a page's name is 1-63 characters of a-z, 0-9 and -, not starting or ending with -",
    ))
}

fn check_bucket(bucket: &str) -> Result<()> {
    if is_bucket(bucket) {
        return Ok(());
    }
    Err(usage(
        "a bucket's name is 3-63 characters of a-z, 0-9 and -",
    ))
}

/// a publish's own directory in the bucket: when it was made, and 32 random bits
fn publish_id() -> String {
    let stamp = jiff::Timestamp::now().strftime("%Y%m%dt%H%M%Sz");
    let random = uuid::Uuid::new_v4().simple().to_string();
    format!("{stamp}-{}", &random[..8])
}

fn is_publish_id(id: &str) -> bool {
    let pattern = b"00000000t000000z-ffffffff";
    let fits = |(byte, kind): (u8, &u8)| match kind {
        b'0' => byte.is_ascii_digit(),
        b'f' => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        kind => byte == *kind,
    };
    id.len() == pattern.len() && id.bytes().zip(pattern).all(fits)
}

/// a prefix that a publish made, `<name>/<publish id>/`: the only kind ever deleted
fn is_published(prefix: &str) -> bool {
    match prefix.split('/').collect::<Vec<_>>()[..] {
        [owner, id, ""] => (owner == UNNAMED || is_name(owner)) && is_publish_id(id),
        _ => false,
    }
}

/// `each` over the items, IN_FLIGHT at a time; the first failure stops the rest from starting, and is returned once all in flight
/// are done
async fn in_parallel<T>(items: &[T], each: impl AsyncFn(&T) -> Result<()>) -> Result<()> {
    let (next, failed) = (Cell::new(0), Cell::new(false));
    let worker = async || {
        while !failed.get()
            && let Some(item) = items.get(next.get())
        {
            next.set(next.get() + 1);
            if let Err(error) = each(item).await {
                failed.set(true);
                return Err(error);
            }
        }
        Ok(())
    };
    let workers = (0..IN_FLIGHT.min(items.len())).map(|_| worker());
    join_all(workers).await.into_iter().collect()
}

fn go_on(cancel: Option<&CancellationToken>) -> Result<()> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(Error::Interrupted);
    }
    Ok(())
}

fn field<'a>(page: &'a Value, name: &str) -> &'a str {
    page[name].as_str().unwrap_or_default()
}

fn is_at(page: &Value, bucket: &str, prefix: &str) -> bool {
    field(page, "bucket") == bucket && field(page, "prefix") == prefix
}

fn files_in_words(count: usize) -> String {
    format!("{count} file{}", if count == 1 { "" } else { "s" })
}

#[derive(Default)]
pub struct Publish<'a> {
    pub source: &'a str,
    pub name: Option<&'a str>,
    pub bucket: Option<&'a str>,
    pub public: bool,
    pub spa: bool,
    /// stops it until the page is switched over; the files uploaded by then are deleted
    pub cancel: Option<&'a CancellationToken>,
}

#[derive(Serialize)]
pub struct Deleted {
    bucket: String,
    prefix: String,
    deleted: usize,
}

#[derive(Serialize)]
pub struct Published {
    page: Value,
    files: usize,
    bytes: u64,
    /// where the page was served from before, now deleted; None when there was nothing or it was kept
    replaced: Option<Deleted>,
}

#[derive(Serialize)]
pub struct Removed {
    name: String,
    removed: bool,
    files: Option<Deleted>,
}

pub struct Pages {
    api: Api,
    storage: Storage,
}

impl Pages {
    pub fn new(config: &Config) -> Result<Self> {
        let key = config.key.as_deref().ok_or_else(|| {
            Error::failed("pages: not logged in; run kyora login, or set KYORA_TOKEN")
        })?;
        Ok(Self {
            api: Api::new(config),
            storage: Storage::new(&config.url, key),
        })
    }

    fn request(&self, action: impl Into<String>, method: Method, path: &str) -> Request<'_> {
        self.api
            .request(action, method, format!("/v1/pages{path}"))
            .timeout(SHORT)
            .no_hint()
    }

    pub async fn list(&self) -> Result<Vec<Value>> {
        let answer: Value = self.request("list pages", Method::GET, "").json().await?;
        let is_page =
            |page: &Value| !field(page, "bucket").is_empty() && page["prefix"].is_string();
        let pages = answer["pages"].as_array();
        let pages = pages.filter(|pages| pages.iter().all(is_page));
        pages.cloned().ok_or_else(|| {
            let message = "list pages: incomplete page listing";
            ApiError::new(message, 0, Some("bad_response")).into()
        })
    }

    /// what a call about one page answers; an empty answer says nothing about it
    async fn ask(&self, action: String, method: Method, path: &str) -> Result<Value> {
        let answer: Value = self.request(action.as_str(), method, path).json().await?;
        if answer.is_null() {
            return Err(Error::failed(format!("{action}: the answer is empty")));
        }
        Ok(answer)
    }

    async fn page(&self, name: &str) -> Result<Value> {
        let path = format!("/{}", encode(name));
        self.ask(format!("page {name}"), Method::GET, &path).await
    }

    pub async fn login(&self, name: &str) -> Result<Value> {
        let path = format!("/{}/login", encode(name));
        self.ask(format!("sign in to {name}"), Method::POST, &path)
            .await
    }

    async fn ensure_bucket(&self, bucket: &str) -> Result<()> {
        const PATH: &str = "/v1/storage/buckets";
        let answer = self.storage.json(Method::GET, PATH, None).await?;
        if (rows(&answer, "buckets").iter()).any(|entry| entry["name"] == bucket) {
            return Ok(());
        }
        let made = self
            .storage
            .call(Method::POST, PATH, Some(json!({ "name": bucket })));
        match made.await {
            // made by a publish running beside this one
            Err(error) if error.status() == Some(409) => Ok(()),
            made => made.map(drop),
        }
    }

    /// deletes every object under `prefix` and says how many there were
    async fn delete_prefix(&self, bucket: &str, prefix: &str) -> Result<usize> {
        let deletion = async {
            let listed = self.storage.list(bucket, prefix, None, false).await?;
            let objects = rows(&listed, "objects");
            let is_ours = |object: &Value| {
                (object["key"].as_str()).is_some_and(|key| key.starts_with(prefix))
            };
            if prefix.is_empty() || !objects.iter().all(is_ours) {
                return Err(Error::failed(
                    "storage returned keys outside the requested prefix",
                ));
            }
            let delete = async |object: &Value| match self
                .storage
                .delete(bucket, field(object, "key"))
                .await
            {
                Err(error) if error.status() == Some(404) => Ok(()),
                done => done,
            };
            in_parallel(&objects, delete).await?;
            Ok(objects.len())
        };
        tokio::time::timeout(CLEANUP, deletion)
            .await
            .unwrap_or_else(|_| Err(Error::failed("The operation timed out.")))
    }

    /// Deletes what a page was served from before, if a publish made it and no page serves it now. When the files are kept, it says
    /// why.
    async fn delete_unserved(&self, bucket: &str, prefix: &str) -> Option<Deleted> {
        let kept = |why: &str| {
            note(format_args!("kept {bucket}/{prefix}: {why}"));
            None
        };
        if !is_published(prefix) {
            return kept("not a prefix kyora publish made");
        }
        let Ok(pages) = self.list().await else {
            return kept("could not check that no page serves them");
        };
        let is_served = |page: &Value| {
            let served = field(page, "prefix");
            field(page, "bucket") == bucket
                && (served.starts_with(prefix) || prefix.starts_with(served))
        };
        if pages.iter().any(is_served) {
            return kept("a page serves files there");
        }
        match self.delete_prefix(bucket, prefix).await {
            Ok(deleted) => Some(Deleted {
                bucket: bucket.to_owned(),
                prefix: prefix.to_owned(),
                deleted,
            }),
            Err(error) => {
                note(format_args!(
                    "the files in {bucket}/{prefix} were not all deleted: {error}"
                ));
                None
            }
        }
    }

    async fn upload(
        &self,
        bucket: &str,
        prefix: &str,
        files: &[PageFile],
        cancel: Option<&CancellationToken>,
    ) -> Result<()> {
        let put = async |file: &PageFile| {
            go_on(cancel)?;
            let listed = file.clone();
            let bytes = tokio::task::spawn_blocking(move || listed.read())
                .await
                .unwrap_or_else(|error| Err(Error::failed(error.to_string())))?;
            let key = format!("{prefix}{}", file.key);
            let data = Data::Bytes(bytes);
            self.storage
                .put(bucket, &key, &data, Some(file.kind), cancel)
                .await
                .map(drop)
        };
        in_parallel(files, put).await?;
        go_on(cancel)
    }

    async fn discard(&self, bucket: &str, prefix: &str) {
        if self.delete_prefix(bucket, prefix).await.is_err() {
            note(format_args!(
                "could not delete {bucket}/{prefix} after the failed publish"
            ));
        }
    }

    /// Uploads to a fresh prefix, points the page at it, then deletes what it was served from before. A publish that fails before
    /// the switch deletes its own upload, and the page keeps serving what it served.
    pub async fn publish(&self, options: Publish<'_>) -> Result<Published> {
        let bucket = options.bucket.unwrap_or(DEFAULT_BUCKET);
        check_bucket(bucket)?;
        let source = options.source.to_owned();
        let files = tokio::task::spawn_blocking(move || page_files(&source))
            .await
            .unwrap_or_else(|error| Err(Error::failed(error.to_string())))?;
        let bytes = files.iter().map(|file| file.size).sum();
        options.name.map_or(Ok(()), check_name)?;
        let previous = match options.name {
            Some(name) => match self.page(name).await {
                Err(error) if error.status() == Some(404) => None,
                page => Some(page?),
            },
            None => None,
        };
        until_cancelled(options.cancel, self.ensure_bucket(bucket)).await?;
        let prefix = &format!("{}/{}/", options.name.unwrap_or(UNNAMED), publish_id());
        note(format_args!(
            "uploading {} ({}) to {bucket}/{prefix}",
            files_in_words(files.len()),
            format_bytes(bytes)
        ));
        let uploaded = self.upload(bucket, prefix, &files, options.cancel).await;
        if let Err(error) = uploaded {
            self.discard(bucket, prefix).await;
            return Err(error);
        }

        let mut page = json!({});
        match options.name {
            Some(name) => page["name"] = name.into(),
            None => {
                let path = local(options.source)?;
                let name = path.file_name().unwrap_or_default();
                page["hint"] = name.to_string_lossy().into();
            }
        }
        page["bucket"] = bucket.into();
        page["prefix"] = prefix.as_str().into();
        for (name, is_on) in [("public", options.public), ("spa", options.spa)] {
            if is_on {
                page[name] = true.into();
            }
        }
        let switched = self.request("publish", Method::POST, "").body_json(page);
        let page = match switched.json::<Value>().await {
            Ok(page) => page,
            Err(error) => self.switched_anyway(bucket, prefix, error).await?,
        };
        if page.is_null() {
            return Err(Error::failed("publish: the answer is empty"));
        }
        let replaced = match &previous {
            Some(before) if !is_at(before, field(&page, "bucket"), field(&page, "prefix")) => {
                self.delete_unserved(field(before, "bucket"), field(before, "prefix"))
                    .await
            }
            _ => None,
        };
        Ok(Published {
            page,
            files: files.len(),
            bytes,
            replaced,
        })
    }

    /// The page after a switch that failed with `error`. A refusal from kyora cloud means it was not switched. Without an answer,
    /// or with one from something on the way, the switch may have happened or may still happen, so the files stay.
    async fn switched_anyway(&self, bucket: &str, prefix: &str, error: Error) -> Result<Value> {
        if (error.status()).is_some_and(|status| (400..500).contains(&status) && status != 408) {
            self.discard(bucket, prefix).await;
            return Err(error);
        }
        let mut pages = self.list().await.unwrap_or_default().into_iter();
        pages
            .find(|page| is_at(page, bucket, prefix))
            .ok_or_else(|| {
                Error::failed(format!(
                    "{error}; the page may still switch to {bucket}/{prefix}, so its files are kept (`kyora pages ls` shows where each page points)"
                ))
            })
    }

    /// releases the name, then deletes the page's files unless they are to be kept
    pub async fn remove(
        &self,
        name: &str,
        keep_files: bool,
        cancel: Option<&CancellationToken>,
    ) -> Result<Removed> {
        check_name(name)?;
        let page = self.page(name).await?;
        go_on(cancel)?;
        let name = shown(&page, "name");
        let path = format!("/{}", encode(&name));
        self.request(format!("remove page {name}"), Method::DELETE, &path)
            .send()
            .await?;
        let files = if keep_files {
            None
        } else {
            self.delete_unserved(field(&page, "bucket"), field(&page, "prefix"))
                .await
        };
        Ok(Removed {
            name,
            removed: true,
            files,
        })
    }
}

fn visibility(page: &Value) -> &'static str {
    if page["private"] == true {
        "private"
    } else {
        "public"
    }
}

/// `kyora pages <verb> …`
pub async fn main(args: &[String]) -> Result<i32> {
    let parsed = parse(args, OPTIONS, true).map_err(usage)?;
    let values = parsed.values;
    let words: Vec<&str> = parsed.positionals.iter().map(String::as_str).collect();
    let (given, rest) = match words.split_first() {
        Some((verb, rest)) if !matches!(*verb, "" | "help") && !values.has("help") => (*verb, rest),
        _ => {
            print(include_str!("pages.txt"));
            return Ok(0);
        }
    };
    let name = match given {
        "list" => "ls",
        "delete" | "remove" => "rm",
        name => name,
    };
    let verb = (VERBS.iter().find(|verb| verb.name == name))
        .ok_or_else(|| usage(format!("unknown pages command \"{given}\"")))?;
    let mut unknown = values
        .names()
        .filter(|name| *name != "json" && !verb.options.contains(name));
    if let Some(option) = unknown.next() {
        return Err(usage(format!("{name} does not take --{option}")));
    }
    if rest.len() != verb.args {
        return Err(usage(format!("usage: {}", verb.usage)));
    }
    values.text("name").map_or(Ok(()), check_name)?;
    values.text("bucket").map_or(Ok(()), check_bucket)?;
    let target = rest.first().copied().unwrap_or_default();
    if !matches!(name, "publish" | "ls") {
        check_name(target)?;
    }
    let is_json = values.has("json");
    let pages = Pages::new(&config::load()?)?;

    match name {
        "publish" => {
            let options = Publish {
                source: target,
                name: values.text("name"),
                bucket: values.text("bucket"),
                public: values.has("public"),
                spa: values.has("spa"),
                cancel: None,
            };
            let published = pages.publish(options).await?;
            if is_json {
                print_json(&published);
                return Ok(0);
            }
            let page = &published.page;
            let name = shown(page, "name");
            let hint = if page["private"] == true {
                format!(" (`kyora pages login {name}` signs a browser in)")
            } else {
                String::new()
            };
            println(shown(page, "url"));
            note(format_args!(
                "{name}: {}, {}, {}{hint}",
                files_in_words(published.files),
                format_bytes(published.bytes),
                visibility(page)
            ));
        }
        "ls" => {
            let pages = pages.list().await?;
            if is_json {
                print_json(&json!({ "pages": pages }));
                return Ok(0);
            }
            if pages.is_empty() {
                note("no pages yet: kyora publish <dir>");
            }
            for page in &pages {
                println(format_args!(
                    "{}\t{}\t{}\t{}",
                    shown(page, "name"),
                    visibility(page),
                    shown(page, "url"),
                    shown(page, "updatedAt")
                ));
            }
        }
        "show" => {
            let page = pages.page(target).await?;
            if is_json {
                print_json(&page);
                return Ok(0);
            }
            println(shown(&page, "url"));
            println(format_args!(
                "  {}{} · {}/{} · updated {}",
                visibility(&page),
                if page["spa"] == true { " · spa" } else { "" },
                shown(&page, "bucket"),
                shown(&page, "prefix"),
                shown(&page, "updatedAt")
            ));
        }
        "rm" => {
            let removed = pages.remove(target, values.has("keep-files"), None).await?;
            if is_json {
                print_json(&removed);
                return Ok(0);
            }
            let files = removed.files.map_or_else(String::new, |files| {
                format!(" and {}", files_in_words(files.deleted))
            });
            println(format_args!("removed {}{files}", removed.name));
        }
        _ => {
            let mut answer = pages.login(target).await?;
            let url = shown(&answer, "loginUrl");
            if is_json {
                let mut login = json!({});
                if let Some(url) = answer.get_mut("loginUrl") {
                    login["loginUrl"] = url.take();
                }
                print_json(&login);
                return Ok(0);
            }
            println(url);
            note("open it within 60 seconds; it signs that browser in to the page");
        }
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_a_publish_made_is_deleted() {
        let id = publish_id();
        for prefix in [
            format!("report/{id}/"),
            format!("_/{id}/"),
            "a-1/20261222t101112z-0123abcd/".into(),
        ] {
            assert!(is_published(&prefix), "{prefix}");
        }
        for prefix in [
            String::new(),
            "/".into(),
            "report/".into(),
            format!("report/{id}"),
            format!("report/{id}/x"),
            format!("Report/{id}/"),
            format!("-a/{id}/"),
            format!("/{id}/"),
            "report/20261222T101112Z-0123abcd/".into(),
            "report/20261222t101112z-0123abcg/".into(),
        ] {
            assert!(!is_published(&prefix), "{prefix}");
        }
    }

    #[tokio::test]
    async fn a_failure_stops_what_has_not_started_and_waits_for_what_has() {
        let (started, done) = (Cell::new(0), Cell::new(0));
        let items: Vec<usize> = (0..40).collect();
        let failed = in_parallel(&items, async |item| {
            started.set(started.get() + 1);
            tokio::task::yield_now().await;
            if *item == 2 {
                return Err(Error::failed("no"));
            }
            tokio::task::yield_now().await;
            done.set(done.get() + 1);
            Ok(())
        });
        assert_eq!(failed.await.unwrap_err().to_string(), "no");
        assert_eq!((started.get(), done.get()), (IN_FLIGHT, IN_FLIGHT - 1));
    }
}
