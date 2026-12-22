use super::chunks::{CHUNK_SIZE, Chunk, Cut};
use super::refs::Image;
use crate::core::client::{Api, ApiError, LONG, encode};
use crate::core::output::{Error, Result, note};
use crate::core::units::format_bytes;
use futures::{StreamExt, TryStreamExt, stream};
use reqwest::Method;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

/// stored chunks kept from the first read, so that sending them needn't read and compress the file again
const KEEP_BYTES: usize = 256 * 1024 * 1024;
const PARALLEL: usize = 4;
const RETRIES: u32 = 4;

pub fn image_path(id: &str) -> String {
    format!("/v1/images/{}", encode(id))
}

#[derive(Clone, Copy, Default)]
pub struct PushOptions<'a> {
    pub name: &'a str,
    pub region: Option<&'a str>,
    /// a build's content key, by which a build of the same inputs finds this version
    pub spec_key: Option<&'a str>,
    /// what it was built on
    pub base: Option<&'a str>,
    pub quiet: bool,
}

pub struct Pushed {
    pub image: Image,
    pub uploaded: usize,
    pub uploaded_bytes: usize,
}

/// one chunk of the list a push starts with: its index, plain sha256, key and stored bytes
type Entry = (u64, String, String, usize);

struct Push<'a> {
    api: &'a Api,
    id: String,
    missing: HashSet<String>,
    uploaded: usize,
    uploaded_bytes: usize,
}

impl Push<'_> {
    /// sends those of `chunks` that the account lacks, once each; a failure stops the rest
    async fn send(&mut self, chunks: Vec<Chunk>) -> Result<()> {
        let due: Vec<Chunk> = chunks
            .into_iter()
            .filter(|chunk| self.missing.remove(&chunk.key))
            .collect();
        self.uploaded += due.len();
        self.uploaded_bytes += due.iter().map(|chunk| chunk.stored.len()).sum::<usize>();
        let (api, id) = (self.api, self.id.as_str());
        stream::iter(due)
            .map(Ok)
            .try_for_each_concurrent(PARALLEL, |chunk| put(api, id, chunk))
            .await
    }
}

/// the network, a server's failure or a limit, but never what the server called final
fn is_retryable(error: &ApiError) -> bool {
    !error.is_final() && (matches!(error.status, 0 | 408 | 429) || error.status >= 500)
}

async fn put(api: &Api, id: &str, chunk: Chunk) -> Result<()> {
    let path = format!("{}/chunks/{}", image_path(id), chunk.key);
    for attempt in 0.. {
        let sent = api
            .request("upload image chunk", Method::PUT, path.as_str())
            .body(chunk.stored.clone(), "application/zstd")
            .timeout(LONG)
            .send()
            .await;
        match sent {
            Err(Error::Api(error)) if attempt < RETRIES && is_retryable(&error) => {
                tokio::time::sleep(Duration::from_millis(500 << attempt)).await;
            }
            sent => return sent.map(drop),
        }
    }
    unreachable!("the last attempt returns")
}

/// Stores an ext4 file as the next version of its name. The server hears of every chunk first, and only those the account doesn't hold
/// yet go up.
pub async fn push(api: &Api, path: &str, options: PushOptions<'_>) -> Result<Pushed> {
    let log = |line: String| {
        if !options.quiet {
            note(line);
        }
    };
    let file = Path::new(path);
    let info = file.metadata().ok().filter(|info| info.is_file());
    let size = info.ok_or_else(|| Error::failed(format!("{path} is not a file")))?;
    let size = size.len();
    if size == 0 || size % CHUNK_SIZE as u64 != 0 {
        return Err(Error::failed(format!(
            "{path} is {size} bytes; an image is a whole number of 4 MiB chunks (pad it with zeros to the next multiple of 4194304, e.g. truncate -s)"
        )));
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut kept = Some(Vec::new());
    let mut distinct: HashMap<String, usize> = HashMap::new();
    let mut stored = 0;
    let mut cut = Cut::of(file);
    while let Some(chunks) = cut.chunks.recv().await {
        for chunk in chunks {
            let bytes = chunk.stored.len();
            entries.push((chunk.index, chunk.sha256.clone(), chunk.key.clone(), bytes));
            if distinct.insert(chunk.key.clone(), bytes).is_some() {
                continue;
            }
            stored += bytes;
            if stored > KEEP_BYTES {
                kept = None;
            }
            if let Some(kept) = &mut kept {
                kept.push(chunk);
            }
        }
    }
    let whole = cut.whole().await?;
    log(format!(
        "{path}: {}, {} non-zero chunks, {} compressed",
        format_bytes(whole.bytes),
        entries.len(),
        format_bytes(stored as u64)
    ));

    let mut start = Map::from_iter([
        ("name".to_owned(), options.name.into()),
        ("bytes".to_owned(), whole.bytes.into()),
        ("sha256".to_owned(), whole.sha256.as_str().into()),
        ("chunkSize".to_owned(), CHUNK_SIZE.into()),
        ("chunks".to_owned(), json!(entries)),
    ]);
    for (field, value) in [
        ("region", options.region),
        ("specKey", options.spec_key),
        ("base", options.base),
    ] {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            start.insert(field.into(), value.into());
        }
    }
    let begun: Value = api
        .request("start image push", Method::POST, "/v1/images")
        .body_json(start.into())
        .timeout(LONG)
        .json()
        .await?;
    let missing = begun["missing"].as_array().into_iter().flatten();
    let mut push = Push {
        api,
        id: begun["id"].as_str().unwrap_or_default().to_owned(),
        missing: missing
            .filter_map(|key| key.as_str().map(str::to_owned))
            .collect(),
        uploaded: 0,
        uploaded_bytes: 0,
    };
    log(format!(
        "{}: {} of {} chunks to upload",
        push.id,
        push.missing.len(),
        distinct.len()
    ));
    if !push.missing.is_empty() {
        match kept {
            Some(kept) => push.send(kept).await?,
            None => send_again(&mut push, path, &entries, &whole.sha256).await?,
        }
    }
    if !push.missing.is_empty() {
        return Err(Error::failed(format!(
            "{} chunk(s) the server asked for are not in {path}",
            push.missing.len()
        )));
    }
    let commit = format!("{}/commit", image_path(&push.id));
    let image: Value = api
        .request("commit image", Method::POST, commit)
        .body_json(json!({}))
        .timeout(LONG)
        .json()
        .await?;
    let image = Image(image);
    log(format!(
        "{} ({}): {}, {} chunks uploaded ({})",
        image.text("ref").unwrap_or(image.id()),
        image.id(),
        image.text("status").unwrap_or_default(),
        push.uploaded,
        format_bytes(push.uploaded_bytes as u64)
    ));
    Ok(Pushed {
        image,
        uploaded: push.uploaded,
        uploaded_bytes: push.uploaded_bytes,
    })
}

/// reads a file too big to keep once more and sends what the server asked for, until it has all of it
async fn send_again(
    push: &mut Push<'_>,
    path: &str,
    entries: &[Entry],
    sha256: &str,
) -> Result<()> {
    let changed = || {
        Error::failed(format!(
            "{path} changed while it was pushed; not committing"
        ))
    };
    let mut expected = entries.iter();
    let mut cut = Cut::of(Path::new(path));
    while let Some(chunks) = cut.chunks.recv().await {
        for chunk in &chunks {
            let known = expected.next();
            if !known.is_some_and(|(index, _, key, _)| *index == chunk.index && *key == chunk.key) {
                return Err(changed());
            }
        }
        push.send(chunks).await?;
        if push.missing.is_empty() {
            return Ok(());
        }
    }
    if cut.whole().await?.sha256 != sha256 {
        return Err(changed());
    }
    Ok(())
}
