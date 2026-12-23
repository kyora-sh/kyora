use super::extract::{Check, Extracted, Failure, extract};
use super::fs::parent;
use super::sdk::{cancelled, client, detail, is_cancelled, is_transient, lock, worded};
use super::tar::TarError;
use crate::core::client::{Api, ApiError, Kind, RESET_MAX_WAIT, pause};
use crate::core::net::{NetworkWait, Options, Policy};
use crate::core::output::{Error, Result, note};
use crate::core::units::format_duration;
use futures::StreamExt;
use kyora::ByteStream;
use kyora::transfers::{DownloadOptions, Reader, UseRanges};
use kyora::zstd::Decompressor;
use reqwest::Response;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// tries a download gets without a policy
const ATTEMPTS: u32 = 3;
/// a download that keeps failing says so this often
const STILL_FAILING: Duration = Duration::from_secs(30);
/// what is read after an archive's end at most: its padding, 10 KiB from most tars, up to the end of the body
const PADDING_MAX: u64 = 1024 * 1024;
/// and how long that may take: every file is there by then
const PADDING_WAIT: Duration = Duration::from_secs(5);
/// a download answered `do_reset` is asked again this often and for this long
const RESET_TRIES: u32 = 4;
const RESET_DEADLINE: Duration = Duration::from_secs(15);

#[derive(Default)]
pub struct PullOptions<'a> {
    pub cancel: Option<&'a CancellationToken>,
    /// how long a download that breaks off is fetched again, and the wait for the network it shares; 3 tries when unset
    pub retry: Option<(Policy, &'a NetworkWait<'a>)>,
    pub check: Option<Check>,
}

#[derive(Debug)]
pub struct Pulled {
    pub path: String,
    /// bytes on the wire
    pub received: u64,
    pub entries: u64,
    pub written: Vec<String>,
    /// entries that tried to leave the destination, with the reason
    pub refused: Vec<String>,
    /// entries that could not be written, with the error
    pub failed: Vec<String>,
    /// kinds never created locally
    pub skipped: Vec<String>,
    pub duration: Duration,
    /// fetched as parallel byte ranges
    pub ranged: bool,
}

/// a response body that broke off mid-way: the connection, not what it carried
fn broken(message: impl Into<String>) -> Error {
    let error = ApiError::new(message, 0, None);
    ApiError {
        partial: true,
        ..error
    }
    .into()
}

/// Download entries are named relative to /work, or to / for /tmp paths, so they unpack laid out as in the sandbox. A guest that
/// names them from / (`work/target/...`) or by basename (`app`) is mapped onto the same layout, judged by the first entry.
fn layout(path: &str) -> impl FnMut(&str) -> String + Send + use<> {
    enum Names {
        AsTheyAre,
        FromRoot,
        InParent(String),
    }
    fn bare(name: &str) -> &str {
        let mut name = name;
        while let Some(rest) = name.strip_prefix("./") {
            name = rest;
        }
        name
    }
    let expected = match path.strip_prefix("/work") {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => rest.trim_start_matches('/'),
        _ => path.trim_start_matches('/'),
    }
    .to_owned();
    let mut names = None;
    move |raw| {
        let under = |prefix: &str| {
            let rest = bare(raw).strip_prefix(prefix);
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        };
        let names = names.get_or_insert_with(|| {
            let base = expected.rsplit('/').next().unwrap_or_default();
            if expected.is_empty() || under(&expected) {
                Names::AsTheyAre
            } else if under(&format!("work/{expected}")) {
                Names::FromRoot
            } else if expected.contains('/') && under(base) {
                Names::InParent(parent(&expected).to_owned())
            } else {
                Names::AsTheyAre
            }
        });
        match names {
            Names::FromRoot => bare(raw).strip_prefix("work/").unwrap_or(raw).to_owned(),
            // an absolute name stays absolute, so the extractor still refuses it
            Names::InParent(parent) if !raw.starts_with('/') => format!("{parent}/{}", bare(raw)),
            _ => raw.to_owned(),
        }
    }
}

/// a body read on a blocking thread, counted, and what it broke on
struct Body {
    reader: Reader,
    received: Arc<AtomicU64>,
    failure: Arc<Mutex<Option<kyora::Error>>>,
}

impl Read for Body {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        match self.reader.read(out) {
            Ok(read) => {
                self.received.fetch_add(read as u64, Ordering::Relaxed);
                Ok(read)
            }
            Err(error) => {
                let failure = error.downcast::<kyora::Error>()?;
                let words = failure.message.clone();
                *lock(&self.failure) = Some(failure);
                Err(io::Error::other(words))
            }
        }
    }
}

/// how an unpacked body ended
struct Unpacked {
    gave_up: bool,
    received: u64,
    failure: Option<kyora::Error>,
    result: Result<Extracted, Failure>,
}

/// Unpacks a body on a blocking thread and reads it to its end, past the padding of its archive, so that all of it is counted
/// and its connection can serve again. When `give_up` resolves, `stop` ends the body, and this waits for the thread, so that
/// nothing is still being written afterwards.
async fn unpack(
    body: ByteStream,
    to: &Path,
    mut rename: impl FnMut(&str) -> String + Send + 'static,
    check: Option<Check>,
    stop: &kyora::CancellationToken,
    give_up: impl Future<Output = ()>,
) -> Result<Unpacked> {
    let (received, failure) = (Arc::<AtomicU64>::default(), Arc::<Mutex<_>>::default());
    let body = Body {
        reader: Reader::new(body),
        received: received.clone(),
        failure: failure.clone(),
    };
    let to = to.to_owned();
    let _dropped = EndOnDrop(stop.clone());
    let mut gave_up = false;
    let (ended, enough, broke) = (stop.clone(), stop.clone(), failure.clone());
    let mut work = tokio::task::spawn_blocking(move || {
        let archive =
            Decompressor::new(body).map_err(|error| Failure::Archive(TarError::Read(error)))?;
        let mut archive = Stoppable(archive, ended);
        let extracted = extract(&mut archive, &to, &mut rename, check.as_ref())?;
        let late = tokio::spawn(async move {
            tokio::time::sleep(PADDING_WAIT).await;
            enough.cancel();
        });
        // every file is there by now, so a body that breaks off in its padding is a whole one
        let _ = io::copy(&mut archive.take(PADDING_MAX), &mut io::sink());
        late.abort();
        lock(&broke).take();
        Ok(extracted)
    });
    let result = tokio::select! {
        biased;
        result = &mut work => result,
        () = give_up => {
            gave_up = true;
            stop.cancel();
            work.await
        }
    };
    let result = result.map_err(|error| Error::failed(error.to_string()))?;
    let failure = lock(&failure).take();
    Ok(Unpacked {
        gave_up,
        received: received.load(Ordering::Relaxed),
        failure,
        result,
    })
}

/// an archive that fails as soon as nobody waits for it, whatever of it has already arrived
struct Stoppable<R>(R, kyora::CancellationToken);

impl<R: Read> Read for Stoppable<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.1.is_cancelled() {
            return Err(io::Error::other("given up"));
        }
        self.0.read(buffer)
    }
}

/// ends a body when what unpacks it is dropped, and with it the thread that reads it
struct EndOnDrop(kyora::CancellationToken);

impl Drop for EndOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

struct Pull<'a> {
    api: &'a Api,
    client: kyora::Client,
    id: &'a str,
    path: &'a str,
    to: &'a Path,
    options: &'a PullOptions<'a>,
}

impl Pull<'_> {
    /// One try, given up on at `until`; it sets `expired` then.
    async fn once(&self, until: Option<Instant>, expired: &AtomicBool) -> Result<Pulled> {
        let started = Instant::now();
        let stop = kyora::CancellationToken::new();
        let give_up = async || {
            tokio::select! {
                () = cancelled(self.options.cancel) => {}
                () = async {
                    match until {
                        Some(until) => tokio::time::sleep_until(until.into()).await,
                        None => std::future::pending().await,
                    }
                } => expired.store(true, Ordering::Relaxed),
            }
        };
        let download = tokio::select! {
            biased;
            () = give_up() => return Err(Error::Interrupted),
            download = self.download(&stop) => download?,
        };
        let layout = layout(self.path);
        let check = self.options.check.clone();
        let done = unpack(download.body, self.to, layout, check, &stop, give_up()).await?;
        // what was whole by then is a finished pull
        if done.gave_up && (done.result.is_err() || done.failure.is_some()) {
            return Err(Error::Interrupted);
        }
        // whatever the extractor (or zstd) made of a body that broke off, the break is what happened
        if let Some(failure) = done.failure {
            return Err(self.broke_off(&failure).await);
        }
        let extracted = done.result.map_err(|failure| match failure {
            Failure::Other(error) => error,
            Failure::Archive(TarError::Truncated(why)) => {
                broken(format!("the download broke off ({why})"))
            }
            Failure::Archive(TarError::Broken(why)) => Error::failed(why),
            Failure::Archive(TarError::Read(error)) => error.into(),
        })?;
        Ok(Pulled {
            path: self.path.to_owned(),
            received: done.received,
            entries: extracted.entries,
            written: extracted.written,
            refused: extracted.refused,
            failed: extracted.failed,
            skipped: extracted.skipped,
            duration: started.elapsed(),
            ranged: download.ranged,
        })
    }

    /// the archive's response; one from a server that restarted while it answered is asked for again
    async fn download(
        &self,
        stop: &kyora::CancellationToken,
    ) -> Result<kyora::transfers::Download> {
        let action = format!("download {}", self.path);
        let unknown = Mutex::new(None);
        // asked last, so a download that offers no ranges costs no request to find out what answers
        let platform = || -> futures::future::BoxFuture<'_, kyora::Result<bool>> {
            Box::pin(async {
                match self.api.kind().await {
                    Ok(kind) => Ok(kind == Kind::Platform),
                    Err(error) => {
                        let words = error.to_string();
                        *lock(&unknown) = Some(error);
                        Err(kyora::Error::other(words))
                    }
                }
            })
        };
        let use_ranges: UseRanges<'_> = Arc::new(platform);
        let paths = [self.path.to_owned()];
        let transfers = self.client.transfers();
        let mut deadline: Option<Instant> = None;
        for attempt in 1.. {
            let options = DownloadOptions {
                zstd: true,
                use_ranges: Some(use_ranges.clone()),
                call: kyora::CallOptions {
                    cancel: stop.clone(),
                    ..kyora::CallOptions::default()
                },
            };
            let answer = transfers.download(self.id, &paths, options);
            let answer = match deadline {
                Some(deadline) => tokio::time::timeout_at(deadline.into(), answer)
                    .await
                    .map_err(|_| {
                        let message = format!("{action}: reset retry deadline exceeded");
                        ApiError::new(message, 0, None)
                    })?,
                None => answer.await,
            };
            let error = match answer {
                Ok(download) => {
                    self.api.mark_answered();
                    return Ok(download);
                }
                Err(error) => error,
            };
            if let Some(error) = lock(&unknown).take() {
                return Err(error);
            }
            let error = worded(self.api, &action, &error).await;
            let reset = error.api().filter(|error| error.is_reset());
            let Some(reset) = reset.filter(|_| attempt < RESET_TRIES) else {
                return Err(error);
            };
            let wait = Duration::from_millis(reset.retry_after_ms.unwrap_or(2_000).max(200));
            let deadline = *deadline.get_or_insert_with(|| Instant::now() + RESET_DEADLINE);
            if wait > RESET_MAX_WAIT || Instant::now() + wait >= deadline {
                return Err(error);
            }
            pause(wait, None).await?;
        }
        unreachable!("the last attempt returns")
    }

    /// a body's failure: what the server refused for good, else a download worth fetching again
    async fn broke_off(&self, failure: &kyora::Error) -> Error {
        let detail = detail(failure);
        let range = failure
            .detail()
            .split_once(": ")
            .map_or("", |(range, _)| range);
        let words = if range.starts_with("bytes ")
            && failure.code != "bad_response"
            && failure.status > 0
        {
            let error = worded(self.api, &format!("download {range}"), failure).await;
            if error.api().is_some_and(ApiError::is_final) {
                return error;
            }
            error.to_string()
        } else if failure.detail().starts_with("bytes ") {
            format!("download {}", failure.detail())
        } else {
            detail.to_owned()
        };
        broken(format!("the download broke off: {words}"))
    }
}

/// a download that keeps breaking off
struct Failing {
    since: Instant,
    /// time without a network does not count, so the wait for it moves this
    deadline: Mutex<Instant>,
    delay: Duration,
    noted: Option<Instant>,
    last: Error,
}

impl Failing {
    fn give_up(self, policy: &Policy) -> Error {
        let message = format!(
            "{}; still failing after {} of retries",
            self.last,
            format_duration(policy.window)
        );
        match self.last {
            Error::Api(error) if !error.partial => {
                ApiError::new(message, error.status, error.code.as_deref()).into()
            }
            _ => broken(message),
        }
    }
}

/// Downloads a path and unpacks it into `to`, laid out as in the sandbox. A download only reads, and the extractor replaces what
/// is there, so one that was cut off is fetched and unpacked again from the start: 3 times, or with `options.retry` for as long as
/// its policy's window lasts. An entry that is unsafe or cannot be written is reported in the result, not an error.
pub async fn pull(
    api: &Api,
    id: &str,
    path: &str,
    to: &Path,
    options: &PullOptions<'_>,
) -> Result<Pulled> {
    let started = Instant::now();
    let pull = Pull {
        api,
        client: client(api, &format!("download {path}")).await?,
        id,
        path,
        to,
        options,
    };
    let cancel = options.cancel;
    let mut failing: Option<Failing> = None;
    for attempt in 1.. {
        let expired = AtomicBool::new(false);
        let done = match options.retry {
            Some((_, network)) => {
                let deadline = failing.as_ref().map(|failing| &failing.deadline);
                let waits = Options {
                    budget: deadline,
                    probe: true,
                    ..Options::default()
                };
                let fetch = async |last: bool| {
                    let until = deadline.filter(|_| !last).map(|deadline| *lock(deadline));
                    pull.once(until, &expired).await
                };
                network.retry(cancel, waits, fetch).await
            }
            None => pull.once(None, &expired).await,
        };
        let error = match done {
            Ok(pulled) => {
                return Ok(Pulled {
                    duration: started.elapsed(),
                    ..pulled
                });
            }
            Err(_) if is_cancelled(cancel) => return Err(Error::Interrupted),
            Err(error) => error,
        };
        let policy = options.retry.map(|(policy, _)| policy);
        if expired.into_inner()
            && let (Some(state), Some(policy)) = (failing.take(), &policy)
        {
            return Err(state.give_up(policy));
        }
        if !is_transient(&error) {
            return Err(error);
        }
        let Some(policy) = policy else {
            if attempt >= ATTEMPTS {
                return Err(error);
            }
            note(format_args!(
                "download of {path} broke off ({error}); fetching it again"
            ));
            pause(Duration::from_secs(1 << (attempt - 1)), cancel).await?;
            continue;
        };
        let now = Instant::now();
        let mut state = failing.take().unwrap_or_else(|| Failing {
            since: now,
            deadline: Mutex::new(now + policy.window),
            delay: policy.base_delay,
            noted: None,
            last: Error::Interrupted,
        });
        state.last = error;
        let left = lock(&state.deadline).saturating_duration_since(now);
        if left.is_zero() {
            return Err(state.give_up(&policy));
        }
        if state.noted.is_none_or(|noted| now - noted >= STILL_FAILING) {
            let so_far = state
                .noted
                .map(|_| format!(", {} so far", format_duration(now - state.since)));
            note(format_args!(
                "download of {path} broke off ({}{}); fetching it again",
                state.last,
                so_far.unwrap_or_default()
            ));
            state.noted = Some(now);
        }
        let jitter = 0.5 + f64::from(uuid::Uuid::new_v4().as_bytes()[0]) / 512.0;
        pause(state.delay.mul_f64(jitter).min(left), cancel).await?;
        state.delay = policy.max_delay.min(state.delay * 2);
        failing = Some(state);
    }
    unreachable!("the last attempt returns")
}

/// Unpacks a response that is a tar (or a zstd one) into `to`, with the rules `pull` has for what is unsafe.
pub async fn extract_tar(
    response: Response,
    to: &Path,
    cancel: Option<&CancellationToken>,
) -> Result<Extracted> {
    let stop = kyora::CancellationToken::new();
    let ended = stop.clone();
    let body = response.bytes_stream().map(|chunk| {
        chunk.map_err(|error| kyora::Error::other(crate::core::client::detail(&error)))
    });
    let body = body.take_until(async move { ended.cancelled().await });
    let give_up = cancelled(cancel);
    let done = unpack(
        Box::pin(body),
        to,
        |name| name.to_owned(),
        None,
        &stop,
        give_up,
    )
    .await?;
    if is_cancelled(cancel) {
        return Err(Error::Interrupted);
    }
    if let Some(failure) = done.failure {
        return Err(broken(failure.message));
    }
    done.result.map_err(|failure| match failure {
        Failure::Other(error) => error,
        Failure::Archive(TarError::Truncated(why)) => broken(why),
        Failure::Archive(TarError::Broken(why)) => Error::failed(why),
        Failure::Archive(TarError::Read(error)) => error.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::super::tar;
    use super::*;

    #[tokio::test]
    async fn a_dropped_pull_writes_nothing_more() {
        let mut archive = Vec::new();
        for name in ["a", "b"] {
            let header = tar::Header {
                name,
                kind: tar::Kind::File,
                link: "",
                mode: 0o644,
                size: 0,
                mtime: 0,
            };
            tar::write_header(&mut archive, &header).unwrap();
        }
        tar::write_end(&mut archive).unwrap();
        let (dropped, wait) = std::sync::mpsc::channel::<()>();
        let (wait, alive) = (Mutex::new(wait), Arc::new(()));
        let held = alive.clone();
        let check: Check = Arc::new(move || {
            let _ = (&held, lock(&wait).recv());
            Ok(())
        });
        let body = Box::pin(futures::stream::iter([Ok(archive.into())]));
        let dir = tempfile::tempdir().unwrap();
        let stop = kyora::CancellationToken::new();
        let name = |name: &str| name.to_owned();
        let never = std::future::pending();
        let pull = unpack(body, dir.path(), name, Some(check), &stop, never);
        let short = Duration::from_millis(50);
        assert!(tokio::time::timeout(short, pull).await.is_err());
        drop(dropped);
        while Arc::strong_count(&alive) > 1 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn a_body_is_read_past_the_end_of_its_archive() {
        let mut archive = Vec::new();
        let header = tar::Header {
            name: "a",
            kind: tar::Kind::File,
            link: "",
            mode: 0o644,
            size: 0,
            mtime: 0,
        };
        tar::write_header(&mut archive, &header).unwrap();
        tar::write_end(&mut archive).unwrap();
        let whole = archive.len() as u64;
        let padding = archive.split_off(archive.len() - 512);
        let zeros = || Ok(vec![0; 4096].into());
        let broken = || Err(kyora::Error::other("reset"));
        let unpacked = async |rest: ByteStream| {
            let first = futures::stream::iter([Ok(archive.clone().into())]);
            let dir = tempfile::tempdir().unwrap();
            let stop = kyora::CancellationToken::new();
            let name = |name: &str| name.to_owned();
            let never = std::future::pending();
            let ended = stop.clone();
            let body = first.chain(rest);
            let body = Box::pin(body.take_until(async move { ended.cancelled().await }));
            let done = unpack(body, dir.path(), name, None, &stop, never);
            let done = done.await.unwrap();
            assert_eq!(done.result.ok().unwrap().written, ["a"]);
            assert!(done.failure.is_none());
            done.received
        };
        let late = futures::stream::iter([Ok(padding.into())]);
        assert_eq!(unpacked(Box::pin(late)).await, whole);
        let cut = futures::stream::iter([broken()]);
        assert_eq!(unpacked(Box::pin(cut)).await, whole - 512);
        let endless = futures::stream::repeat_with(zeros);
        let most = whole + PADDING_MAX + 256 * 1024;
        assert!(unpacked(Box::pin(endless)).await <= most);
        let silent = futures::stream::pending();
        let done = tokio::time::timeout(PADDING_WAIT * 4, unpacked(Box::pin(silent)));
        assert_eq!(done.await.unwrap(), whole - 512);
    }

    #[test]
    fn entries_land_as_under_work_whichever_way_the_guest_names_them() {
        let names = |path: &str, entries: &[&str]| -> Vec<String> {
            let mut layout = layout(path);
            entries.iter().map(|name| layout(name)).collect()
        };
        for (path, given, laid_out) in [
            (
                "/work/target/release/app",
                &["target/release/app"][..],
                &["target/release/app"][..],
            ),
            (
                "/work/target/release",
                &["work/target/release", "work/target/release/app"],
                &["target/release", "target/release/app"],
            ),
            (
                "/work/target/release",
                &["release/", "release/app"],
                &["target/release/", "target/release/app"],
            ),
            ("/work/app", &["app"], &["app"]),
            (
                "/work",
                &["./src/main.rs", "Cargo.toml"],
                &["./src/main.rs", "Cargo.toml"],
            ),
            ("/tmp/log.txt", &["tmp/log.txt"], &["tmp/log.txt"]),
            // a name the extractor refuses stays as it is
            (
                "/work/target/app",
                &["../escape", "target/app"],
                &["../escape", "target/app"],
            ),
            (
                "/work/target/release",
                &["release", "/etc/passwd"],
                &["target/release", "/etc/passwd"],
            ),
        ] {
            assert_eq!(names(path, given), laid_out, "{path}");
        }
    }
}
