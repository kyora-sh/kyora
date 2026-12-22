use super::files::local;
use super::machines::TRANSFER;
use super::tools::{Answer, Args, Context, refuse};
use crate::commands::publish::content_type;
use crate::commands::vms::sandbox::storage::{Data, Storage, is_bucket, presign_request};
use crate::commands::vms::transfer::file_error;
use crate::core::client::{detail, until_cancelled};
use crate::core::config::env;
use crate::core::output::{Error, Result};
use reqwest::{Method, Response};
use serde_json::{Value, json};
use std::fs::symlink_metadata;
use std::path::Path;
use std::time::Duration;
use tokio::fs::{OpenOptions, create_dir_all, remove_file, rename};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

/// how long a request that moves no file may take
const QUICK: Duration = Duration::from_secs(2 * 60);
const BUCKETS: &str = "/v1/storage/buckets";

/// with the storage key in the environment, or else the login's
fn storage(context: &Context) -> Storage {
    let config = &context.config;
    let key = env("KYORA_STORAGE_KEY").or_else(|| config.key.clone());
    Storage::new(&config.url, &key.unwrap_or_default())
}

fn bucket(args: &Args) -> Answer<&str> {
    let bucket = args.required("bucket");
    if is_bucket(bucket) {
        Ok(bucket)
    } else {
        refuse("a bucket's name is 3-63 characters of a-z, 0-9 and -")
    }
}

async fn quick<T>(context: &Context, work: impl Future<Output = Result<T>>) -> Answer<T> {
    let work = async |cancel: CancellationToken| Ok(until_cancelled(Some(&cancel), work).await?);
    context.within(QUICK, work).await
}

pub async fn buckets(context: &Context) -> Answer {
    let storage = storage(context);
    quick(context, storage.json(Method::GET, BUCKETS, None)).await
}

pub async fn list(args: &Args, context: &Context) -> Answer {
    let (storage, bucket) = (storage(context), bucket(args)?);
    let prefix = args.text("prefix").unwrap_or_default();
    let limit = Some(args.whole("limit").unwrap_or(1000));
    let listed = storage.list(bucket, prefix, limit, args.is_on("delimiter"));
    quick(context, listed).await
}

pub async fn put(args: &Args, context: &Context) -> Answer {
    let (data, kind) = match (args.text("file"), args.text("content")) {
        (Some(file), None) => {
            let path = local(&context.cwd, file)?;
            let stats = symlink_metadata(&path).ok();
            let Some(stats) = stats.filter(std::fs::Metadata::is_file) else {
                return refuse("expected a regular file");
            };
            let kind = content_type(&path.to_string_lossy());
            let size = stats.len();
            (Data::File { path, size }, kind)
        }
        (None, Some(text)) => (Data::Bytes(text.into()), "text/plain; charset=utf-8"),
        _ => return refuse("give file or content, one of them"),
    };
    let kind = args.text("content_type").unwrap_or(kind);
    let (storage, bucket, key) = (storage(context), bucket(args)?, args.required("key"));
    let put = async |cancel: CancellationToken| {
        let cancel = Some(&cancel);
        Ok(storage.put(bucket, key, &data, Some(kind), cancel).await?)
    };
    context.within(TRANSFER, put).await
}

async fn next_part(response: &mut Response) -> Result<Option<bytes::Bytes>> {
    response.chunk().await.map_err(|error| {
        let detail = detail(&error);
        Error::failed(format!("storage: the download broke off ({detail})"))
    })
}

/// Writes a download to a new file that only this account can read; how many bytes it had. A cancel ends the wait for the server, never a
/// step on the disk: the file is as it will stay once this returns.
async fn save(response: &mut Response, path: &Path, cancel: &CancellationToken) -> Result<u64> {
    if let Some(parent) = path.parent() {
        create_dir_all(parent)
            .await
            .map_err(file_error("mkdir", parent))?;
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await.map_err(file_error("open", path))?;
    let copy = async {
        let mut size = 0;
        while let Some(part) = until_cancelled(Some(cancel), next_part(response)).await? {
            let written = file.write_all(&part).await;
            written.map_err(file_error("write", path))?;
            size += part.len() as u64;
        }
        Ok(size)
    };
    let copied: Result<u64> = copy.await;
    let flushed = file.flush().await.map_err(file_error("write", path));
    let size = copied?;
    flushed?;
    Ok(size)
}

/// Downloads next to `path` and then takes its place, so that a download that fails leaves what is there. The path is checked again before
/// each step: it may have changed during the request.
async fn download(
    context: &Context,
    response: &mut Response,
    path: &Path,
    cancel: &CancellationToken,
) -> Answer<u64> {
    let name = format!(".kyora-{}", uuid::Uuid::new_v4());
    let temporary = path.with_file_name(name);
    let check = |path: &Path| local(&context.cwd, &path.to_string_lossy());
    let steps = async {
        check(path)?;
        let size = save(response, &check(&temporary)?, cancel).await?;
        if cancel.is_cancelled() {
            return Err(Error::Interrupted.into());
        }
        let (from, to) = (check(&temporary)?, check(path)?);
        rename(&from, &to).await.map_err(|error| {
            let failed = file_error("rename", &from)(error);
            Error::failed(format!("{failed} -> '{}'", to.display()))
        })?;
        Ok(size)
    };
    let done = steps.await;
    if done.is_err()
        && let Ok(temporary) = check(&temporary)
    {
        let _ = remove_file(temporary).await;
    }
    done
}

/// a download as text, unless it is too long or no text
async fn text(response: &mut Response, key: &str, limit: u64) -> Result<(u64, String)> {
    let over = || {
        Error::failed(format!(
            "{key} is over max_bytes ({limit}); pass file to save it"
        ))
    };
    if response.content_length().is_some_and(|size| size > limit) {
        return Err(over());
    }
    let mut bytes = Vec::new();
    while let Some(part) = next_part(response).await? {
        bytes.extend_from_slice(&part);
        if bytes.len() as u64 > limit {
            return Err(over());
        }
    }
    let size = bytes.len() as u64;
    let text = String::from_utf8(bytes)
        .map_err(|_| Error::failed(format!("{key} is not text; pass file to save it")))?;
    let text = text
        .strip_prefix('\u{feff}')
        .map(str::to_owned)
        .unwrap_or(text);
    Ok((size, text))
}

pub async fn get(args: &Args, context: &Context) -> Answer {
    let path = match args.text("file") {
        Some(file) => Some(local(&context.cwd, file)?),
        None => None,
    };
    let (storage, bucket, key) = (storage(context), bucket(args)?, args.required("key"));
    let get = async |cancel: CancellationToken| {
        let mut response = until_cancelled(Some(&cancel), storage.get(bucket, key)).await?;
        if let Some(path) = &path {
            let size = download(context, &mut response, path, &cancel).await?;
            return Ok(json!({ "key": key, "file": path.to_string_lossy(), "size": size }));
        }
        let limit = args.whole("max_bytes").unwrap_or(100_000);
        let text = text(&mut response, key, limit);
        let (size, content) = until_cancelled(Some(&cancel), text).await?;
        Ok(json!({ "key": key, "size": size, "content": content }))
    };
    context.within(TRANSFER, get).await
}

pub async fn remove(args: &Args, context: &Context) -> Answer {
    let (storage, bucket, key) = (storage(context), bucket(args)?, args.required("key"));
    quick(context, storage.delete(bucket, key)).await?;
    Ok(json!({ "key": key, "deleted": true }))
}

pub async fn presign(args: &Args, context: &Context) -> Answer {
    let (storage, bucket) = (storage(context), bucket(args)?);
    let request: Value = presign_request(
        args.required("key"),
        args.is_on("put"),
        args.whole("ttl_seconds"),
        args.whole("length"),
        args.is_on("inline"),
    );
    let path = format!("{BUCKETS}/{bucket}/presign");
    quick(context, storage.json(Method::POST, &path, Some(request))).await
}
