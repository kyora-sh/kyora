use super::pack::{Listing, pack};
use super::sdk::{cancelled, client, is_cancelled, is_unreadable, lock, worded};
use super::tar::Kind as Type;
use crate::core::client::{Api, Kind};
use crate::core::net::{self, NetworkWait, Policy};
use crate::core::output::{Error, Result, note};
use crate::core::units::{format_bytes, json_number};
use futures::StreamExt;
use futures::future::BoxFuture;
use futures::stream::FuturesUnordered;
use kyora::transfers::{
    Archive, Attempt, Hooks, Item, PartProgress, PushOptions, Route, Sent, Started, Step,
    auto_shards, plan,
};
use kyora::zstd::{self, Compressor};
use serde_json::{Map, Value};
use std::io::{IsTerminal, Write, stderr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

/// how an upload is split and sent; unset is by size on kyora cloud, and one archive elsewhere
#[derive(Clone, Copy, Debug, Default)]
pub struct UploadOptions {
    pub shards: Option<usize>,
    /// kyora cloud: parts in flight, all shards together
    pub parts_in_flight: Option<usize>,
}

pub struct Pushed {
    /// The server's answer; over several shards their bytes and entries summed (each entry once), with the slowest unpack's
    /// durationMs.
    pub server: Map<String, Value>,
    pub entries: Option<u64>,
    /// compressed bytes on the wire
    pub sent: u64,
    pub duration: Duration,
    pub warnings: Vec<String>,
    /// the requests a kyora cloud upload took
    pub parts: Option<usize>,
    /// the archives it went up as, each unpacked on its own
    pub shards: usize,
}

impl Pushed {
    /// `parts` and `shards` for --json: kyora cloud's always, a kyora-vmd's shards only when split
    pub fn shape(&self) -> Map<String, Value> {
        let shards = (self.parts.is_some() || self.shards > 1).then_some(self.shards);
        [("parts", self.parts), ("shards", shards)]
            .into_iter()
            .filter_map(|(name, count)| Some((name.to_owned(), count?.into())))
            .collect()
    }
}

/// `[kyora]`, or the alias this runs as
fn note_prefix() -> &'static str {
    let program = std::env::args_os().next().unwrap_or_default();
    let alias = std::path::Path::new(&program).file_stem();
    match alias.is_some_and(|name| name == "kyora-vms") {
        true => "[kyora-vms]",
        false => "[kyora]",
    }
}

struct Shard {
    bytes: u64,
    cut: usize,
    sent: Option<Sent>,
}

/// a line per finished part on stderr (one line rewritten in a terminal), once there is more than one
struct Progress {
    started: Instant,
    shards: Mutex<(Vec<Shard>, bool)>,
}

impl Progress {
    fn new(shards: usize) -> Self {
        let shard = |_| Shard {
            bytes: 0,
            cut: 0,
            sent: None,
        };
        Self {
            started: Instant::now(),
            shards: Mutex::new(((0..shards).map(shard).collect(), false)),
        }
    }

    fn update(
        &self,
        shard: usize,
        change: impl FnOnce(&mut Shard),
        line: impl FnOnce(&[Shard]) -> Option<(u64, String)>,
    ) {
        let (shards, shown) = &mut *lock(&self.shards);
        change(&mut shards[shard]);
        let Some((bytes, line)) = line(shards) else {
            return;
        };
        let over = match shards.len() {
            1 => String::new(),
            count => format!(" over {count} shards"),
        };
        let seconds = self.started.elapsed().as_secs_f64().max(0.001);
        let rate = format_bytes((bytes as f64 / seconds).round() as u64);
        let line = line
            .replace("{over}", &over)
            .replace("{rate}", &format!("{rate}/s"));
        *shown = true;
        if stderr().is_terminal() {
            let _ = write!(stderr(), "\r\x1b[K{} {line}", note_prefix());
        } else {
            note(line);
        }
    }

    fn part(&self, shard: usize, progress: PartProgress) {
        let change = |shard: &mut Shard| {
            shard.bytes = progress.bytes;
            shard.cut = progress.cut;
        };
        self.update(shard, change, |shards| {
            let bytes = shards.iter().map(|shard| shard.bytes).sum();
            let cut: usize = shards.iter().map(|shard| shard.cut).sum();
            let sent = format_bytes(bytes);
            (cut > 1).then(|| (bytes, format!("uploading: {sent} sent{{over}}, {{rate}}")))
        });
    }

    fn sent(&self, shard: usize, sent: Sent) {
        self.update(
            shard,
            |shard| shard.sent = Some(sent),
            |shards| {
                let sent: Vec<Sent> = shards
                    .iter()
                    .map(|shard| shard.sent)
                    .collect::<Option<_>>()?;
                let bytes = sent.iter().map(|sent| sent.bytes).sum();
                let parts: usize = sent.iter().map(|sent| sent.parts).sum();
                let size = format_bytes(bytes);
                let line = format!(
                    "uploaded {size} in {parts} parts{{over}}, {{rate}}; unpacking in the sandbox"
                );
                (parts > 1).then_some((bytes, line))
            },
        );
    }

    fn end(&self) {
        if lock(&self.shards).1 && stderr().is_terminal() {
            let _ = writeln!(stderr());
        }
    }
}

/// what the SDK's push asks of the CLI: the waits for the network, the words, the progress
struct Watch<'a> {
    api: &'a Api,
    id: &'a str,
    listing: &'a Listing,
    network: &'a NetworkWait<'a>,
    cancel: Option<&'a CancellationToken>,
    progress: Progress,
    shards: usize,
    /// the server's own answer to the last archive it unpacked
    reply: Mutex<Value>,
    /// what ended the push, when that was no request's failure
    stopped: Mutex<Option<Error>>,
    asks: mpsc::UnboundedSender<Ask>,
}

/// A request the SDK wants sent, for the loop beside the push that waits for the network: those waits are not `Send`, as what
/// the hooks return has to be.
struct Ask {
    step: Step,
    /// has the request sent once more, and gets the outcome
    tries: mpsc::UnboundedSender<oneshot::Sender<kyora::Result<Value>>>,
    done: oneshot::Sender<kyora::Result<Value>>,
}

impl Watch<'_> {
    fn action(&self, step: Step) -> String {
        match step {
            Step::Part(n) => format!("upload part {n} to {}", self.id),
            _ => format!("upload to {}", self.id),
        }
    }

    async fn serve(&self, mut asks: mpsc::UnboundedReceiver<Ask>) {
        let mut running = FuturesUnordered::new();
        loop {
            tokio::select! {
                Some(ask) = asks.recv() => running.push(self.send(ask)),
                Some(()) = running.next() => {}
                else => return,
            }
        }
    }

    async fn send(&self, ask: Ask) {
        let step = ask.step;
        let mut last = None;
        let options = net::Options {
            // a second complete of an upload that got the first one is refused
            never_sent_only: step == Step::Complete,
            probe: true,
            ..net::Options::default()
        };
        let send = async |_| {
            let (answer, came) = oneshot::channel();
            let _ = ask.tries.send(answer);
            let mut error = match came.await {
                Ok(Ok(reply)) => {
                    self.api.mark_answered();
                    return Ok(reply);
                }
                Ok(Err(error)) => error,
                Err(_) => return Err(Error::Interrupted),
            };
            let words = worded(self.api, &self.action(step), &error).await;
            if let Some(reply) = read_as_missing(step, &mut error) {
                return Ok(reply);
            }
            error.message = match step {
                Step::Part(_) if error.code == "bad_response" => {
                    format!("{}: {}", self.action(step), error.detail())
                }
                _ => words.to_string(),
            };
            last = Some(error);
            Err(words)
        };
        let result = match self.network.retry(self.cancel, options, send).await {
            Ok(reply) => {
                if matches!(step, Step::Complete | Step::Direct) {
                    lock(&self.reply).clone_from(&reply);
                }
                Ok(reply)
            }
            Err(error) => Err(match last.filter(|_| error.api().is_some()) {
                Some(last) => last,
                None => {
                    let words = error.to_string();
                    lock(&self.stopped).get_or_insert(error);
                    kyora::Error::other(words)
                }
            }),
        };
        let _ = ask.done.send(result);
    }

    /// what a failed push failed on; `send` has worded the requests' errors
    async fn failure(&self, error: kyora::Error) -> Error {
        if is_cancelled(self.cancel) {
            return Error::Interrupted;
        }
        if let Some(stopped) = lock(&self.stopped).take_if(|_| error.code == "caller_error") {
            return stopped;
        }
        let words = self.words(&error);
        match worded(self.api, &self.action(Step::Start), &error).await {
            Error::Api(mut error) => {
                error.message = words;
                Error::Api(error)
            }
            error => error,
        }
    }

    fn words(&self, error: &kyora::Error) -> String {
        match error.detail() {
            words if words == error.message => words.to_owned(),
            detail => format!("{}: {detail}", self.action(Step::Start)),
        }
    }
}

/// `error` as the TypeScript CLI takes an answer it could not read: one without what it needed
fn read_as_missing(step: Step, error: &mut kyora::Error) -> Option<Value> {
    if !is_unreadable(error) {
        return None;
    }
    match step {
        // the SDK finds no uploadId in it
        Step::Start => return Some(Value::Null),
        Step::Part(_) => {
            error.code = "bad_response".into();
            error.status = 502;
            error.message = "uploadPart: the reply carried no etag".into();
        }
        // it may have been unpacked or not, so the archive goes up again
        _ => {
            error.code = "network_error".into();
            error.status = 0;
        }
    }
    None
}

impl Hooks for Watch<'_> {
    fn attempt<'a>(&'a self, step: Step, send: Attempt<'a>) -> BoxFuture<'a, kyora::Result<Value>> {
        Box::pin(async move {
            let (tries, mut asked) = mpsc::unbounded_channel::<oneshot::Sender<_>>();
            let (done, mut result) = oneshot::channel();
            let _ = self.asks.send(Ask { step, tries, done });
            loop {
                tokio::select! {
                    Some(answer) = asked.recv() => {
                        let _ = answer.send(send().await);
                    }
                    result = &mut result => {
                        return result.unwrap_or_else(|_| Err(kyora::Error::other("given up")));
                    }
                }
            }
        })
    }

    fn started(&self, upload: &Started) -> kyora::Result<()> {
        // over all shards: the Windows agent checks each archive on its own, and two names that are one on Windows, in two of
        // them, would pass it
        let windows = upload.os.as_deref() == Some("windows");
        match windows.then(|| self.listing.windows_fault()).flatten() {
            Some(fault) => Err(kyora::Error::other(fault)),
            None => Ok(()),
        }
    }

    fn part(&self, shard: usize, progress: PartProgress) {
        self.progress.part(shard, progress);
    }

    fn sent(&self, shard: usize, sent: Sent) {
        self.progress.sent(shard, sent);
    }

    fn restart(&self, shard: Option<usize>, error: &kyora::Error) {
        let what = match shard {
            Some(shard) if self.shards > 1 => format!("shard {}", shard + 1),
            _ => "it".to_owned(),
        };
        note(format_args!(
            "upload to {} broke off ({}); sending {what} again",
            self.id,
            self.words(error)
        ));
    }
}

/// Uploads the listing and unpacks it into `dest`, and resolves once the sandbox has it. kyora cloud takes no large request, so
/// there it goes up in parts, a large one as several archives side by side; a kyora-vmd takes each archive as one request. What
/// the network cut off is sent again. Without a `network` it waits for one of its own.
pub async fn push(
    api: &Api,
    id: &str,
    listing: &Listing,
    dest: &str,
    options: &UploadOptions,
    cancel: Option<&CancellationToken>,
    network: Option<&NetworkWait<'_>>,
) -> Result<Pushed> {
    let started = Instant::now();
    let client = client(api, &format!("upload to {id}")).await?;
    let own = NetworkWait::new(api, Policy::from_env(None));
    let network = network.unwrap_or(&own);
    let platform = api.kind().await? == Kind::Platform;
    let by_size = || {
        if platform {
            auto_shards(listing.bytes)
        } else {
            1
        }
    };
    let items: Vec<Item<'_>> = (listing.entries.iter())
        .map(|entry| Item {
            path: &entry.rel,
            dir: entry.kind == Type::Dir,
            size: entry.size,
        })
        .collect();
    let shards = plan(&items, options.shards.unwrap_or_else(by_size));
    // a directory that went up with several shards was unpacked, and counted, by each
    let packed: usize = shards.iter().map(|shard| shard.entries.len()).sum();
    let carried = packed.saturating_sub(listing.len());
    let warnings = Arc::new(Mutex::new(Vec::new()));
    let archives: Vec<Archive> = shards
        .into_iter()
        .map(|shard| {
            let (entries, warnings) = (listing.entries.clone(), warnings.clone());
            Archive::new(zstd::CONTENT_TYPE, move |feed| {
                // a retry packs the same files again: its warnings are the ones already seen
                let warn = |warning| {
                    let mut warnings = lock(&warnings);
                    if !warnings.contains(&warning) {
                        warnings.push(warning);
                    }
                };
                let mut out = Compressor::new(feed)?;
                let entries = shard.entries.iter().map(|index| &entries[*index]);
                pack(entries, &mut out, &warn)?;
                out.finish()?;
                Ok(())
            })
        })
        .collect();
    let (asks, asked) = mpsc::unbounded_channel();
    let watch = Arc::new(Watch {
        api,
        id,
        listing,
        network,
        cancel,
        progress: Progress::new(archives.len()),
        shards: archives.len(),
        reply: Mutex::default(),
        stopped: Mutex::default(),
        asks,
    });
    let stop = kyora::CancellationToken::new();
    let options = PushOptions {
        route: if platform {
            Route::Parts
        } else {
            Route::Direct
        },
        parts_in_flight: options.parts_in_flight,
        hooks: watch.clone(),
        call: kyora::CallOptions {
            cancel: stop.clone(),
            ..kyora::CallOptions::default()
        },
        ..PushOptions::default()
    };
    let transfers = client.transfers();
    let mut push = std::pin::pin!(transfers.push(id, dest, &archives, options));
    let serve = async {
        watch.serve(asked).await;
        std::future::pending().await
    };
    let pushed = tokio::select! {
        biased;
        pushed = &mut push => pushed,
        () = serve => unreachable!("it goes on until the push is done"),
        () = cancelled(cancel) => {
            stop.cancel();
            push.await
        }
    };
    watch.progress.end();
    let pushed = match pushed {
        Ok(pushed) => pushed,
        Err(error) => return Err(watch.failure(error).await),
    };
    let reply = std::mem::take(&mut *lock(&watch.reply));
    let mut server = match reply {
        Value::Object(reply) if archives.len() == 1 => reply,
        _ => Map::from_iter([
            ("bytes".to_owned(), pushed.reply.bytes.into()),
            ("entries".to_owned(), pushed.reply.entries.into()),
            (
                "durationMs".to_owned(),
                json_number(pushed.reply.duration_ms),
            ),
        ]),
    };
    let mut entries = server.get("entries").and_then(Value::as_u64);
    if carried > 0 {
        entries = Some(entries.unwrap_or(0).saturating_sub(carried as u64));
        server.insert("entries".to_owned(), entries.into());
    }
    let warnings = std::mem::take(&mut *lock(&warnings));
    Ok(Pushed {
        server,
        entries,
        sent: pushed.sent,
        duration: started.elapsed(),
        warnings,
        parts: pushed.parts,
        shards: archives.len(),
    })
}
