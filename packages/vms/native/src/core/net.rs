#![expect(dead_code, reason = "the waits exec and the transfers go through")]

use super::client::{Api, ApiError, pause};
use super::output::{Error, Result, note};
use super::units::{env_ms, format_duration};
use reqwest::Url;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

const MINUTE: Duration = Duration::from_secs(60);
/// the most KYORA_VMS_REATTACH_WINDOW_MS can ask for
const MAX_WINDOW: Duration = Duration::from_secs(60 * 60);

/// a request that failed with one of these never reached the server
fn never_sent(code: &str) -> bool {
    matches!(code, "ENOTFOUND" | "ECONNREFUSED")
}

fn worth_waiting(code: &str) -> bool {
    never_sent(code) || matches!(code, "ENETUNREACH" | "EHOSTUNREACH" | "ENETDOWN")
}

/// how long and how often a broken stream or an unreachable network is tried again
#[derive(Clone, Copy, Debug)]
pub struct Policy {
    pub window: Duration,
    /// the same while this computer has no network
    pub local_window: Duration,
    pub base_delay: Duration,
    pub max_delay: Duration,
    /// a stream silent for this long is taken for broken
    pub idle: Duration,
}

impl Policy {
    pub fn from_env(cap: Option<Duration>) -> Self {
        let base_delay = env_ms("KYORA_VMS_REATTACH_BASE_MS").unwrap_or(Duration::from_millis(250));
        let window = env_ms("KYORA_VMS_REATTACH_WINDOW_MS")
            .map(|window| window.min(cap.unwrap_or(MAX_WINDOW)));
        Self {
            window: window.unwrap_or(10 * MINUTE),
            local_window: window.unwrap_or(35 * MINUTE),
            base_delay,
            max_delay: base_delay.max((base_delay * 40).min(Duration::from_secs(10))),
            idle: env_ms("KYORA_VMS_STREAM_IDLE_MS").unwrap_or(MINUTE),
        }
    }
}

struct Outage {
    host: String,
    since: Instant,
    until: Instant,
    next_note: Instant,
}

#[derive(Default)]
pub struct Options<'a> {
    pub until: Option<Instant>,
    /// only failures that surely never reached the server: what is sent must not be sent twice
    pub never_sent_only: bool,
    /// asks for the server's health before a large request goes out again
    pub probe: bool,
    /// a deadline that time without a network does not count towards
    pub budget: Option<&'a Mutex<Instant>>,
}

/// one clock per run, shared by parallel requests and successive phases
pub struct NetworkWait<'a> {
    api: &'a Api,
    policy: Policy,
    pub limit: Option<Instant>,
    outage: Mutex<Option<Outage>>,
}

fn earliest(times: impl IntoIterator<Item = Option<Instant>>) -> Option<Instant> {
    times.into_iter().flatten().min()
}

impl<'a> NetworkWait<'a> {
    pub fn new(api: &'a Api, policy: Policy) -> Self {
        Self {
            api,
            policy,
            limit: None,
            outage: Mutex::new(None),
        }
    }

    fn outage(&self) -> std::sync::MutexGuard<'_, Option<Outage>> {
        self.outage
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn is_offline(&self) -> bool {
        self.outage().is_some()
    }

    /// an answer to a request sent before the outage says nothing about it
    fn answered(&self, sent: Instant) {
        let mut outage = self.outage();
        if let Some(ended) = outage.take_if(|outage| sent >= outage.since) {
            note(format_args!("{} is reachable again", ended.host));
        }
    }

    async fn probe(&self, end: Option<Instant>, cancel: Option<&CancellationToken>) -> Result<()> {
        let left = end
            .map_or(Duration::MAX, |end| {
                end.saturating_duration_since(Instant::now())
            })
            .min(Duration::from_secs(5));
        if left.is_zero() {
            return Ok(());
        }
        // over the whole probe: a restarting server's answer is retried within it
        let probed = tokio::time::timeout(
            left,
            self.api.health_with(|request| {
                let request = request.fresh();
                match cancel {
                    Some(cancel) => request.cancel(cancel),
                    None => request,
                }
            }),
        )
        .await;
        match probed {
            Ok(Err(Error::Interrupted)) => Err(Error::Interrupted),
            Ok(Err(Error::Api(error)))
                if error.status == 0 && error.transport.is_some_and(worth_waiting) =>
            {
                Err(Error::Api(error))
            }
            _ => Ok(()),
        }
    }

    /// `send`, again for as long as this computer cannot reach the server; it is told when a try is the last
    pub async fn retry<T>(
        &self,
        cancel: Option<&CancellationToken>,
        options: Options<'_>,
        mut send: impl AsyncFnMut(bool) -> Result<T>,
    ) -> Result<T> {
        let until = earliest([options.until, self.limit]);
        let separate = self.policy.local_window != self.policy.window;
        let deadline = || {
            options.budget.map(|budget| {
                *budget
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            })
        };
        let end = earliest([until, if separate { None } else { deadline() }]);
        let past = |time: Option<Instant>| time.is_some_and(|time| Instant::now() >= time);
        let mut delay = self.policy.base_delay;
        let mut waiting_since: Option<Instant> = None;
        loop {
            let sent = Instant::now();
            let answer = async {
                if let Some(since) = waiting_since {
                    let outage_end = self.outage().as_ref().map(|outage| outage.until);
                    if options.probe && outage_end.is_some() {
                        self.probe(earliest([end, outage_end]), cancel).await?;
                        if past(until) {
                            return Err(Error::Unreachable(
                                "the sandbox expired while waiting for the network".into(),
                            ));
                        }
                    }
                    if let Some(budget) = options.budget.filter(|_| separate) {
                        *budget
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner) += since.elapsed();
                        waiting_since = Some(Instant::now());
                    }
                }
                send(waiting_since.is_some() && past(end)).await
            }
            .await;
            let error = match answer {
                Ok(answer) => {
                    self.answered(sent);
                    return Ok(answer);
                }
                Err(Error::Api(error)) => error,
                Err(error) => return Err(error),
            };
            if error.status > 0 || error.partial {
                self.answered(sent);
                return Err(Error::Api(error));
            }
            let code = error.transport.unwrap_or_default();
            let covered = if options.never_sent_only {
                never_sent(code)
            } else {
                worth_waiting(code)
            };
            if error.is_final()
                || !covered
                || !self.api.has_answered()
                || cancel.is_some_and(CancellationToken::is_cancelled)
            {
                return Err(Error::Api(error));
            }
            waiting_since.get_or_insert_with(Instant::now);
            let left = self.wait_left(&error, code, end)?;
            // half to all of the delay, so parallel requests do not come back together
            let jitter = 0.5 + f64::from(uuid::Uuid::new_v4().as_bytes()[0]) / 512.0;
            pause(delay.mul_f64(jitter).min(left), cancel).await?;
            if past(until) {
                return Err(self.unavailable(&error));
            }
            delay = self.policy.max_delay.min(delay * 2);
        }
    }

    fn unavailable(&self, error: &ApiError) -> Error {
        let offline = self
            .outage()
            .as_ref()
            .map_or(Duration::ZERO, |outage| outage.since.elapsed());
        Error::Unreachable(format!(
            "{}, still unreachable after {}",
            error.message,
            format_duration(offline)
        ))
    }

    /// opens or continues the outage, says so, and returns how much of it may still be waited out
    fn wait_left(&self, error: &ApiError, code: &str, end: Option<Instant>) -> Result<Duration> {
        let now = Instant::now();
        let left = {
            let mut current = self.outage();
            let outage = current.get_or_insert_with(|| {
                let host = Url::parse(&self.api.url)
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_owned))
                    .unwrap_or_default();
                let until =
                    earliest([Some(now + self.policy.local_window), self.limit]).unwrap_or(now);
                let left = earliest([Some(until), end])
                    .unwrap_or(until)
                    .saturating_duration_since(now);
                if !left.is_zero() {
                    let verb = if code == "ENOTFOUND" {
                        "resolve"
                    } else {
                        "reach"
                    };
                    note(format_args!(
                        "this computer can't {verb} {host}. Waiting up to {} for the network",
                        format_duration(left)
                    ));
                }
                Outage {
                    host,
                    since: now,
                    until,
                    next_note: now + MINUTE,
                }
            });
            let left = earliest([Some(outage.until), end])
                .unwrap_or(now)
                .saturating_duration_since(now);
            if !left.is_zero() && now >= outage.next_note {
                note(format_args!(
                    "still waiting for the network to reach {} ({} so far)",
                    outage.host,
                    format_duration(now - outage.since)
                ));
                outage.next_note += MINUTE;
            }
            left
        };
        if left.is_zero() {
            Err(self.unavailable(error))
        } else {
            Ok(left)
        }
    }
}
