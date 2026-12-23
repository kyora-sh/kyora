use super::{make_parent, plain, rows, shown};
use crate::commands::vms::stream::{Stream, write_out};
use crate::commands::vms::transfer::file_error;
use crate::core::args::{Opt, Values, flag, parse, text};
use crate::core::client::{self, ApiError, detail, encode, until_cancelled};
use crate::core::config::{self, env};
use crate::core::interrupt::Interrupt;
use crate::core::output::{Error, Result, note, print, print_json, println};
use crate::core::units::{fixed, js_number};
use form_urlencoded::Serializer;
use futures::TryStreamExt;
use kyora_switch::json::{compact, number};
use reqwest::{Body, Method, RequestBuilder, Response};
use serde_json::{Map, Value, json};
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

/// the largest PUT that kyora cloud takes in one; what is larger goes in parts
const SINGLE_PUT: u64 = 90 * 1000 * 1000;
const PART_SIZE: u64 = 64 * 1024 * 1024;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
/// how long a cancelled upload still waits to hear its ID, without which it can't be aborted
const START_GRACE: Duration = Duration::from_secs(10);
const ABORT_TIMEOUT: Duration = Duration::from_secs(30);

const OPTIONS: &[Opt] = &[
    flag("json"),
    flag("help").short('h'),
    text("region"),
    flag("force"),
    flag("put"),
    flag("inline"),
    text("ttl"),
    text("length"),
    text("limit"),
    flag("delimiter"),
    text("month"),
    text("content-type"),
];

fn usage(message: impl Into<String>) -> Error {
    Error::usage("kyora vm storage", message)
}

fn refused(message: &str, code: &str) -> Error {
    ApiError::new(format!("storage: {message}"), 0, Some(code)).into()
}

/// a bucket's name, as kyora cloud takes it: nothing else may go into a storage request's path
pub fn is_bucket(name: &str) -> bool {
    (3..=63).contains(&name.len())
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// what an upload sends: bytes at hand, or a file that is read while it is sent
pub enum Data {
    Bytes(Vec<u8>),
    File { path: PathBuf, size: u64 },
}

impl Data {
    fn size(&self) -> u64 {
        match self {
            Self::Bytes(bytes) => bytes.len() as u64,
            Self::File { size, .. } => *size,
        }
    }

    async fn part(&self, offset: u64, size: u64) -> Result<Body> {
        match self {
            Self::Bytes(bytes) => Ok(bytes[offset as usize..][..size as usize].to_vec().into()),
            Self::File { path, .. } => {
                let mut file = File::open(path).await.map_err(file_error("open", path))?;
                file.seek(SeekFrom::Start(offset)).await?;
                let chunks = futures::stream::try_unfold(file.take(size), |mut file| async move {
                    let mut chunk = Vec::with_capacity(64 * 1024);
                    let read = (&mut file).take(64 * 1024).read_to_end(&mut chunk).await?;
                    Ok::<_, std::io::Error>((read > 0).then_some((chunk, file)))
                });
                Ok(Body::wrap_stream(chunks))
            }
        }
    }
}

/// one list of a listing's page; an answer without it doesn't say that there is nothing
fn listed(page: &Value, name: &str) -> Result<Vec<Value>> {
    let list = page[name].as_array().cloned();
    list.ok_or_else(|| refused("incomplete listing", "bad_response"))
}

/// `start` to its end, or for START_GRACE after a cancel
async fn answered<T>(
    cancel: Option<&CancellationToken>,
    start: impl Future<Output = Result<T>>,
) -> Result<T> {
    let too_late = async {
        match cancel {
            Some(cancel) => cancel.cancelled().await,
            None => std::future::pending().await,
        }
        tokio::time::sleep(START_GRACE).await;
    };
    tokio::select! {
        () = too_late => Err(Error::Interrupted),
        done = start => done,
    }
}

async fn read(response: Response) -> Result<Value> {
    client::body(response).await.map_err(|error| {
        Error::failed(format!(
            "storage: the answer could not be read ({})",
            detail(&*error)
        ))
    })
}

/// kyora cloud's object storage, with a login's key or a scoped one
pub struct Storage {
    url: String,
    key: String,
    http: reqwest::Client,
}

impl Storage {
    pub fn new(url: &str, key: &str) -> Self {
        // a redirect would carry the key to wherever it points
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("kyora-vms/", env!("CARGO_PKG_VERSION")))
            .build();
        Self {
            url: url.to_owned(),
            key: key.to_owned(),
            http: http.unwrap_or_default(),
        }
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.url))
            .bearer_auth(&self.key)
    }

    async fn send(&self, request: RequestBuilder) -> Result<Response> {
        let response = request.send().await.map_err(|error| {
            let message = format!("storage: can't reach {} ({})", self.url, detail(&error));
            ApiError::new(message, 0, None)
        })?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let problem: Value = client::body(response).await.unwrap_or_default();
        let message = problem["message"]
            .as_str()
            .map_or_else(|| format!("HTTP {}", status.as_u16()), str::to_owned);
        Err(ApiError::new(
            format!("storage: {message}"),
            status.as_u16(),
            problem["error"].as_str(),
        )
        .into())
    }

    pub async fn call(&self, method: Method, path: &str, body: Option<Value>) -> Result<Response> {
        let request = self.request(method, path);
        let request = match body {
            Some(body) => request
                .header("content-type", "application/json")
                .body(compact(&body)),
            None => request,
        };
        self.send(request).await
    }

    pub async fn json(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        read(self.call(method, path, body).await?).await
    }

    fn object(bucket: &str, key: &str) -> Result<String> {
        // a . or .. segment would be resolved away, and the request would go to some other path
        if key.split('/').any(|part| matches!(part, "." | "..")) {
            return Err(refused(
                "a key's segments can't be . or ..",
                "invalid_request",
            ));
        }
        let key: Vec<String> = key.split('/').map(encode).collect();
        Ok(format!("/v1/storage/buckets/{bucket}/o/{}", key.join("/")))
    }

    pub async fn get(&self, bucket: &str, key: &str) -> Result<Response> {
        self.send(self.request(Method::GET, &Self::object(bucket, key)?))
            .await
    }

    pub async fn delete(&self, bucket: &str, key: &str) -> Result<()> {
        self.send(self.request(Method::DELETE, &Self::object(bucket, key)?))
            .await?;
        Ok(())
    }

    async fn put_part(
        &self,
        path: &str,
        data: &Data,
        (offset, size): (u64, u64),
        kind: Option<&str>,
    ) -> Result<Value> {
        let request = self
            .request(Method::PUT, path)
            .header("content-length", size)
            .body(data.part(offset, size).await?);
        read(self.send(typed(request, kind)).await?).await
    }

    /// `data` in one PUT, or in parts when it is larger than one may be; a cancelled upload is aborted
    pub async fn put(
        &self,
        bucket: &str,
        key: &str,
        data: &Data,
        kind: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value> {
        let path = Self::object(bucket, key)?;
        let kind = kind.filter(|kind| !kind.is_empty());
        if data.size() <= SINGLE_PUT {
            let put = self.put_part(&path, data, (0, data.size()), kind);
            return until_cancelled(cancel, put).await;
        }
        let cancelled = || cancel.is_some_and(CancellationToken::is_cancelled);
        if cancelled() {
            return Err(Error::Interrupted);
        }
        let start = self.request(Method::POST, &format!("{path}?uploads"));
        let start = async { read(self.send(typed(start, kind)).await?).await };
        let started = answered(cancel, start).await?;
        let upload = started["uploadId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| refused("missing upload ID", "bad_response"))?;
        let path = format!("{path}?uploadId={}", encode(upload));
        let stored = if cancelled() {
            Err(Error::Interrupted)
        } else {
            until_cancelled(cancel, self.put_parts(&path, data, &started)).await
        };
        if stored.is_err() {
            let abort = self.request(Method::DELETE, &path).timeout(ABORT_TIMEOUT);
            let _ = self.send(abort).await;
        }
        stored
    }

    async fn put_parts(&self, path: &str, data: &Data, started: &Value) -> Result<Value> {
        let whole = |name: &str| {
            started[name]
                .as_f64()
                .filter(|value| value.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(value))
                .map(|value| value as u64)
        };
        let (Some(size), Some(most)) = (
            whole("maxPartBytes")
                .map(|most| most.min(PART_SIZE))
                .filter(|size| *size >= 64 * 1024),
            whole("maxParts"),
        ) else {
            return Err(refused("invalid multipart limits", "bad_response"));
        };
        let count = data.size().div_ceil(size);
        if count > most {
            return Err(refused("file needs too many parts", "invalid_request"));
        }
        let mut parts = Vec::new();
        for number in 1..=count {
            let offset = (number - 1) * size;
            let span = (offset, size.min(data.size() - offset));
            let path = format!("{path}&partNumber={number}");
            let receipt = self.put_part(&path, data, span, None).await?;
            let etag = receipt["etag"]
                .as_str()
                .filter(|etag| !etag.trim().is_empty())
                .filter(|_| receipt["partNumber"].as_f64() == Some(number as f64))
                .ok_or_else(|| refused("invalid part receipt", "bad_response"))?;
            parts.push(json!({ "partNumber": number, "etag": etag }));
        }
        self.json(Method::POST, path, Some(json!({ "parts": parts })))
            .await
    }

    /// every object under a prefix, page after page, up to `limit`
    pub async fn list(
        &self,
        bucket: &str,
        prefix: &str,
        limit: Option<u64>,
        delimiter: bool,
    ) -> Result<Value> {
        let (mut objects, mut prefixes) = (Vec::new(), Vec::new());
        let mut cursor: Option<String> = None;
        loop {
            let left = limit.map(|limit| limit.saturating_sub(objects.len() as u64));
            let page = left.unwrap_or(1000).min(1000).to_string();
            let mut query = Serializer::new(String::new());
            query
                .append_pair("prefix", prefix)
                .append_pair("limit", &page);
            if let Some(cursor) = &cursor {
                query.append_pair("cursor", cursor);
            }
            if delimiter {
                query.append_pair("delimiter", "/");
            }
            let path = format!("/v1/storage/buckets/{bucket}/o?{}", query.finish());
            let page = self.json(Method::GET, &path, None).await?;
            objects.extend(listed(&page, "objects")?);
            prefixes.extend(listed(&page, "prefixes")?);
            cursor = super::text(&page, "cursor").map(str::to_owned);
            if cursor.is_none() || limit.is_some_and(|limit| objects.len() as u64 >= limit) {
                return Ok(json!({ "objects": objects, "prefixes": prefixes }));
            }
        }
    }
}

fn typed(request: RequestBuilder, kind: Option<&str>) -> RequestBuilder {
    match kind {
        Some(kind) => request.header("content-type", kind),
        None => request,
    }
}

/// a presign's body: a GET, which downloads or with `inline` shows media, or a PUT with its length signed when that is given
pub fn presign_request(
    key: &str,
    put: bool,
    ttl: Option<u64>,
    length: Option<u64>,
    inline: bool,
) -> Value {
    let mut request = json!({ "key": key, "method": if put { "PUT" } else { "GET" } });
    if let Some(ttl) = ttl {
        request["ttlSeconds"] = ttl.into();
    }
    if let Some(length) = length {
        request["contentLength"] = length.into();
    }
    if inline {
        request["inline"] = true.into();
    }
    request
}

/// a file's content type by its extension
pub fn mime_type(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_lowercase();
    Some(match extension.as_str() {
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "xml" => "application/xml",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "gz" | "tgz" => "application/gzip",
        "tar" => "application/x-tar",
        "zst" => "application/zstd",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => return None,
    })
}

/// a size in units of 1000, as storage is billed
fn human(bytes: &Value) -> String {
    let Some(mut value) = bytes.as_f64() else {
        return "undefined B".into();
    };
    if value < 1000.0 {
        return format!("{} B", number(value));
    }
    let mut unit = "B";
    for next in ["KB", "MB", "GB", "TB"] {
        if value < 1000.0 {
            break;
        }
        value /= 1000.0;
        unit = next;
    }
    format!("{} {unit}", fixed(value, 1))
}

fn bucket_arg<'a>(name: &'a str, verb: &str) -> Result<&'a str> {
    if name.is_empty() {
        return Err(usage(format!("storage {verb} needs a bucket")));
    }
    if !is_bucket(name) {
        return Err(usage(
            "a bucket's name is 3-63 characters of a-z, 0-9 and -",
        ));
    }
    Ok(name)
}

fn whole_number(values: &Values, name: &str) -> Result<Option<u64>> {
    let Some(given) = values.text(name) else {
        return Ok(None);
    };
    let value = js_number(given);
    if value.fract() != 0.0 || !(0.0..=MAX_SAFE_INTEGER).contains(&value) {
        return Err(usage(format!("--{name} takes a whole number")));
    }
    Ok(Some(value as u64))
}

fn flags(verb: &str) -> Option<&'static [&'static str]> {
    Some(match verb {
        "ls" => &["limit", "delimiter"],
        "mb" => &["region"],
        "rb" => &["force"],
        "put" => &["content-type"],
        "get" | "rm" => &[],
        "presign" => &["put", "ttl", "length", "inline"],
        "usage" => &["month"],
        _ => return None,
    })
}

pub async fn storage(args: &[String]) -> Result<i32> {
    let parsed = parse(args, OPTIONS, true).map_err(usage)?;
    let values = parsed.values;
    let words: Vec<&str> = parsed.positionals.iter().map(String::as_str).collect();
    let (verb, rest) = match words.split_first() {
        Some((verb, rest)) if !matches!(*verb, "" | "help") && !values.has("help") => (*verb, rest),
        _ => {
            print(include_str!("storage.txt"));
            return Ok(0);
        }
    };
    let allowed = flags(verb).ok_or_else(|| {
        usage(format!(
            "unknown storage command \"{verb}\"; run `kyora vm storage --help`"
        ))
    })?;
    if let Some(name) = values
        .names()
        .find(|name| *name != "json" && !allowed.contains(name))
    {
        return Err(usage(format!("storage {verb} does not take --{name}")));
    }
    if verb == "presign" && values.has("length") && !values.has("put") {
        return Err(usage("--length is for --put"));
    }
    if verb == "presign" && values.has("inline") && values.has("put") {
        return Err(usage("--inline is for a GET (without --put)"));
    }
    let config = config::load()?;
    let key = env("KYORA_STORAGE_KEY").or(config.key).ok_or_else(|| {
        Error::failed("storage: no key; run kyora vm login, or set KYORA_STORAGE_KEY")
    })?;
    let run = Run {
        storage: Storage::new(&config.url, &key),
        json: values.has("json"),
        values,
    };
    match verb {
        "ls" => run.ls(rest).await?,
        "mb" => run.mb(rest).await?,
        "rb" => run.rb(rest).await?,
        "put" => return run.put(rest).await,
        "get" => run.get(rest).await?,
        "rm" => run.rm(rest).await?,
        "presign" => run.presign(rest).await?,
        _ => run.usage(rest).await?,
    }
    Ok(0)
}

struct Run {
    storage: Storage,
    values: Values,
    json: bool,
}

impl Run {
    async fn ls(&self, args: &[&str]) -> Result<()> {
        let (bucket, prefix) = match args {
            [] => return self.buckets().await,
            [bucket] => (*bucket, ""),
            [bucket, prefix] => (*bucket, *prefix),
            _ => return Err(usage("storage ls takes a bucket and a prefix at most")),
        };
        let bucket = bucket_arg(bucket, "ls")?;
        let limit = whole_number(&self.values, "limit")?;
        let listed = self
            .storage
            .list(bucket, prefix, limit, self.values.has("delimiter"))
            .await?;
        if self.json {
            print_json(&listed);
            return Ok(());
        }
        for prefix in rows(&listed, "prefixes") {
            println(format_args!("{:10}  {}", "", plain(&prefix)));
        }
        for object in rows(&listed, "objects") {
            println(format_args!(
                "{:>10}  {}",
                human(&object["size"]),
                shown(&object, "key")
            ));
        }
        Ok(())
    }

    async fn buckets(&self) -> Result<()> {
        let answer = self
            .storage
            .json(Method::GET, "/v1/storage/buckets", None)
            .await?;
        let buckets = rows(&answer, "buckets");
        if self.json {
            print_json(&json!({ "buckets": buckets }));
        } else if buckets.is_empty() {
            note("no buckets yet: kyora vm storage mb <name>");
        } else {
            for bucket in &buckets {
                let [name, region, created] =
                    ["name", "region", "createdAt"].map(|field| shown(bucket, field));
                println(format_args!("{name}\t{region}\t{created}"));
            }
        }
        Ok(())
    }

    async fn mb(&self, args: &[&str]) -> Result<()> {
        let [bucket] = args else {
            return Err(usage("usage: kyora vm storage mb <bucket> [--region ID]"));
        };
        let mut body = Map::new();
        body.insert("name".into(), bucket_arg(bucket, "mb")?.into());
        if let Some(region) = super::filled(self.values.text("region")) {
            body.insert("region".into(), region.into());
        }
        let made = self
            .storage
            .json(Method::POST, "/v1/storage/buckets", Some(body.into()))
            .await?;
        if self.json {
            print_json(&made);
        } else {
            println(format_args!(
                "{} ({})",
                shown(&made, "name"),
                shown(&made, "region")
            ));
        }
        Ok(())
    }

    /// deletes the bucket; with `--force` the server empties it first, some objects a call
    async fn rb(&self, args: &[&str]) -> Result<()> {
        let [bucket] = args else {
            return Err(usage("usage: kyora vm storage rb <bucket> [--force]"));
        };
        let bucket = bucket_arg(bucket, "rb")?;
        let force = if self.values.has("force") {
            "?force"
        } else {
            ""
        };
        let path = format!("/v1/storage/buckets/{bucket}{force}");
        let mut deleted = 0;
        loop {
            let answer = self.storage.json(Method::DELETE, &path, None).await?;
            deleted += answer["objectsDeleted"].as_u64().unwrap_or(0);
            if super::is(&answer, "done") {
                break;
            }
            if !self.json {
                note(format_args!("{deleted} objects deleted so far…"));
            }
        }
        if self.json {
            print_json(&json!({ "name": bucket, "deleted": true, "objectsDeleted": deleted }));
        } else if deleted > 0 {
            println(format_args!("deleted {bucket} and {deleted} objects"));
        } else {
            println(format_args!("deleted {bucket}"));
        }
        Ok(())
    }

    async fn put(&self, args: &[&str]) -> Result<i32> {
        let [bucket, key, source] = args else {
            return Err(usage("usage: kyora vm storage put <bucket> <key> <file|->"));
        };
        let path = Path::new(source);
        let (data, by_name) = if *source == "-" {
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut std::io::stdin(), &mut bytes)?;
            (Data::Bytes(bytes), None)
        } else {
            let file = tokio::fs::metadata(path)
                .await
                .ok()
                .filter(std::fs::Metadata::is_file)
                .ok_or_else(|| Error::failed(format!("no such file: {source}")))?;
            let data = Data::File {
                path: path.to_owned(),
                size: file.len(),
            };
            (data, mime_type(path))
        };
        let kind = self.values.text("content-type").or(by_name);
        let bucket = bucket_arg(bucket, "put")?;
        let interrupt = Interrupt::doing("stopping the upload");
        let cancel = Some(interrupt.token());
        let stored = match self.storage.put(bucket, key, &data, kind, cancel).await {
            Ok(stored) => stored,
            Err(error) => return interrupt.code().ok_or(error),
        };
        if self.json {
            print_json(&stored);
        } else {
            println(format_args!(
                "{}  {}",
                shown(&stored, "key"),
                human(&stored["size"])
            ));
        }
        Ok(0)
    }

    async fn get(&self, args: &[&str]) -> Result<()> {
        let (bucket, key, target) = match args {
            [bucket, key] => (bucket, key, None),
            [bucket, key, target] => (
                bucket,
                key,
                Some(*target).filter(|target| !matches!(*target, "" | "-")),
            ),
            _ => {
                return Err(usage("usage: kyora vm storage get <bucket> <key> [file|-]"));
            }
        };
        let response = self.storage.get(bucket_arg(bucket, "get")?, key).await?;
        let mut body = response.bytes_stream().map_err(|error| {
            Error::failed(format!(
                "storage: the download broke off ({})",
                detail(&error)
            ))
        });
        let Some(target) = target else {
            while let Some(chunk) = body.try_next().await? {
                write_out(Stream::Stdout, &chunk);
            }
            return Ok(());
        };
        let path = Path::new(target);
        make_parent(path).await?;
        let mut file = File::create(path).await.map_err(file_error("open", path))?;
        let mut size: u64 = 0;
        while let Some(chunk) = body.try_next().await? {
            file.write_all(&chunk)
                .await
                .map_err(file_error("write", path))?;
            size += chunk.len() as u64;
        }
        file.flush().await.map_err(file_error("write", path))?;
        if self.json {
            print_json(&json!({ "key": key, "file": target, "size": size }));
        } else {
            note(format_args!("{target}  {}", human(&size.into())));
        }
        Ok(())
    }

    async fn rm(&self, args: &[&str]) -> Result<()> {
        let [bucket, key] = args else {
            return Err(usage("usage: kyora vm storage rm <bucket> <key>"));
        };
        self.storage.delete(bucket_arg(bucket, "rm")?, key).await?;
        if self.json {
            print_json(&json!({ "key": key, "deleted": true }));
        }
        Ok(())
    }

    async fn presign(&self, args: &[&str]) -> Result<()> {
        let [bucket, key] = args else {
            return Err(usage(
                "usage: kyora vm storage presign <bucket> <key> [--put [--length N]] [--ttl S]",
            ));
        };
        let path = format!(
            "/v1/storage/buckets/{}/presign",
            bucket_arg(bucket, "presign")?
        );
        let (put, inline) = (self.values.has("put"), self.values.has("inline"));
        let ttl = whole_number(&self.values, "ttl")?;
        let length = whole_number(&self.values, "length")?;
        let request = presign_request(key, put, ttl, length, inline);
        let signed = self
            .storage
            .json(Method::POST, &path, Some(request))
            .await?;
        if self.json {
            print_json(&signed);
            return Ok(());
        }
        println(shown(&signed, "url"));
        note(format_args!(
            "{} {} until {}",
            if put { "PUT" } else { "GET" },
            shown(&signed, "key"),
            shown(&signed, "expiresAt")
        ));
        Ok(())
    }

    async fn usage(&self, args: &[&str]) -> Result<()> {
        if !args.is_empty() {
            return Err(usage("storage usage takes no arguments"));
        }
        let month = self.values.text("month");
        let is_month = |text: &str| {
            text.len() == 7
                && text.bytes().enumerate().all(|(at, byte)| match at {
                    4 => byte == b'-',
                    _ => byte.is_ascii_digit(),
                })
        };
        if month.is_some_and(|month| !is_month(month)) {
            return Err(usage("--month is YYYY-MM"));
        }
        let query = month.map_or_else(String::new, |month| format!("?month={month}"));
        let answer = self
            .storage
            .json(Method::GET, &format!("/v1/usage{query}"), None)
            .await?;
        if self.json {
            print_json(&answer);
            return Ok(());
        }
        let storage = &answer["storage"];
        let number = |value: &Value, digits: i32| fixed(value.as_f64().unwrap_or(0.0), digits);
        let through = super::text(storage, "meteredThrough").map_or_else(
            || "no usage recorded yet".to_owned(),
            |at| format!("usage through {at}"),
        );
        println(format_args!(
            "storage, {} ({through}): ${}",
            shown(storage, "month"),
            number(&storage["total"]["usd"], 2)
        ));
        for line in rows(storage, "regions") {
            println(format_args!(
                "  {}\t{} GB-months\t{} writes and lists\t{} reads\t${}",
                shown(&line, "region"),
                number(&line["gbMonths"], 3),
                shown(&line, "classA"),
                shown(&line, "classB"),
                number(&line["usd"], 2)
            ));
        }
        println(format_args!(
            "cap: {} of {}",
            human(&storage["cap"]["usedBytes"]),
            human(&storage["cap"]["bytes"])
        ));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_are_in_units_of_a_thousand() {
        for (bytes, words) in [
            (0_i64, "0 B"),
            (999, "999 B"),
            (1000, "1.0 KB"),
            (1_550_000, "1.6 MB"),
            (999_999, "1000.0 KB"),
            (5_000_000_000_000_000, "5000.0 TB"),
        ] {
            assert_eq!(human(&bytes.into()), words);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_start_is_waited_for_but_not_for_ever() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let after = |seconds| async move {
            tokio::time::sleep(Duration::from_secs(seconds)).await;
            Ok(())
        };
        assert!(answered(Some(&cancel), after(9)).await.is_ok());
        let late = answered(Some(&cancel), after(11)).await;
        assert!(matches!(late, Err(Error::Interrupted)));
    }

    #[test]
    fn a_buckets_name_is_checked() {
        for (name, valid) in [
            ("abc", true),
            ("a-1", true),
            ("ab", false),
            ("-ab", false),
            ("ab-", false),
            ("aBc", false),
            ("a/b", false),
        ] {
            assert_eq!(is_bucket(name), valid, "{name}");
        }
        assert!(is_bucket(&"a".repeat(63)) && !is_bucket(&"a".repeat(64)));
    }
}
