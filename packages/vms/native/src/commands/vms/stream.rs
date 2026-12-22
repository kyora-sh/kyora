use crate::core::client::{Api, ApiError, SHORT, detail, encode, sandbox_path};
use crate::core::net::{self, NetworkWait, Policy};
use crate::core::output::{Error, FAILED, Result, is_stdout_reserved, note, write_stderr};
use crate::core::units::{base64_decoded, env_ms, format_bytes, format_duration};
use kyora_switch::json;
use reqwest::{Method, Response};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::io::{self, IsTerminal, Write};
use std::pin::Pin;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio::time::sleep_until;
use tokio_util::sync::CancellationToken;

/// --timeout's exit code (GNU timeout's), whether the sandbox or kyora called it
const TIMED_OUT: i32 = 124;
/// the first line comes at once, so an answer that takes longer than this never comes
const START: Duration = Duration::from_secs(120);
/// a command the machine never got is sent again this often at most
const NOT_STARTED_TRIES: u32 = 5;
/// a command right after our own last one in the sandbox waits out a busy slot for this long at most
const BUSY_AFTER_EXIT: Duration = Duration::from_secs(5);
/// a break that lasts says so this often, so its last line never reads as a hang
const STILL_RECONNECTING: Duration = Duration::from_secs(30);
/// how long a guest whose sandbox is gone still has to deliver what it already sent
const GONE_GRACE: Duration = Duration::from_secs(2);

/// asks for keepalives that say who sent them
const HEARTBEATS: (&str, &str) = ("x-kyora-exec-heartbeats", "sources");
/// the server sends a line at least this often, so silence means a broken stream from the first byte on
const KEEPALIVE: &str = "x-kyora-keepalive-ms";
/// a resumable command's id, and the exec stream's own: either names the command in a failure
const COMMAND_ID: &str = "x-kyora-exec-id";
const RPC_ID: &str = "x-kyora-exec";
/// kyora cloud's id for the command's history row; a stream line is the machine's, which could name any row
const HISTORY_ID: &str = "x-kyora-exec-history";

/// the guest is Linux: its signals in the order of their numbers, from 1
const SIGNALS: [&str; 31] = [
    "HUP", "INT", "QUIT", "ILL", "TRAP", "ABRT", "BUS", "FPE", "KILL", "USR1", "SEGV", "USR2",
    "PIPE", "ALRM", "TERM", "STKFLT", "CHLD", "CONT", "STOP", "TSTP", "TTIN", "TTOU", "URG",
    "XCPU", "XFSZ", "VTALRM", "PROF", "WINCH", "IO", "PWR", "SYS",
];

/// a command as the API takes it
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub cmd: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stdin: Option<String>,
    /// asks for a command that outlives a broken connection; a server that can't ignores it
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub resumable: bool,
    /// the same key again answers with the command it started, never a second one
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

impl Command {
    /// shortens the timeout to what is left until `start_by`; false when nothing is
    fn fit(&mut self, start_by: Option<Instant>) -> bool {
        let Some(start_by) = start_by else {
            return true;
        };
        let left = start_by.saturating_duration_since(Instant::now());
        self.timeout_seconds = Some(left.as_secs_f64().ceil() as u64);
        !left.is_zero()
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Stream {
    Stdout,
    Stderr,
}

impl Stream {
    const BOTH: [Self; 2] = [Self::Stdout, Self::Stderr];

    fn is_terminal(self) -> bool {
        match self {
            Self::Stdout => io::stdout().is_terminal(),
            Self::Stderr => io::stderr().is_terminal(),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Stdout => "stdout",
            Self::Stderr => "stderr",
        }
    }

    fn parse(name: &str) -> Option<Self> {
        Self::BOTH.into_iter().find(|stream| stream.name() == name)
    }
}

/// the bytes of each stream already written out: where a reattach carries on
#[derive(Clone, Copy, Debug, Default)]
pub struct Offsets {
    pub stdout: u64,
    pub stderr: u64,
}

impl Offsets {
    fn of(&mut self, stream: Stream) -> &mut u64 {
        match stream {
            Stream::Stdout => &mut self.stdout,
            Stream::Stderr => &mut self.stderr,
        }
    }
}

/// a command's `exit` event
#[derive(Debug)]
pub struct Exit(pub Value);

impl Exit {
    pub fn timed_out(&self) -> bool {
        self.0["timedOut"] == true
    }

    pub fn was_killed(&self) -> bool {
        self.0["code"].as_f64().is_none_or(|code| code < 0.0)
    }

    /// the exit code a shell would give: 124 for a timeout, 128+n for death by signal n. A negative code is Python's way of saying the
    /// latter.
    pub fn code(&self) -> i32 {
        if self.timed_out() {
            return TIMED_OUT;
        }
        if let Some(code) = self.0["code"].as_f64() {
            return if code < 0.0 {
                128 + (-code).min(127.0) as i32
            } else {
                code.min(255.0) as i32
            };
        }
        let signal = match &self.0["signal"] {
            Value::String(name) => {
                let name = name.to_ascii_uppercase();
                let name = name.strip_prefix("SIG").unwrap_or(&name);
                SIGNALS
                    .iter()
                    .position(|signal| *signal == name)
                    .map(|at| at as i32 + 1)
            }
            number => number
                .as_i64()
                .filter(|number| *number > 0)
                .map(|number| number as i32),
        };
        signal.map_or(FAILED, |signal| 128 + signal)
    }

    /// a resumable command's exit says how much each stream held: anything short of that never arrived
    fn check_totals(&self, mut written: Offsets) {
        for stream in Stream::BOTH {
            let total = self.0["bytes"][stream.name()].as_u64().unwrap_or(0);
            let missing = total.saturating_sub(*written.of(stream));
            if missing > 0 {
                note(format_args!(
                    "{} of the command's {} never arrived",
                    format_bytes(missing),
                    stream.name()
                ));
            }
        }
    }
}

/// how kyora's part in a command ended
#[derive(Debug)]
pub enum End {
    Exited(Exit),
    /// the server reported an error
    Failed,
    /// given up on at its deadline
    Expired,
    /// the request never reached the server
    NeverRan,
    /// the stream broke and was not reattached: the command may still be running
    Lost,
    /// the sandbox has ended, in the words of [`Api::ended`]
    Gone(String),
}

#[derive(Debug)]
pub struct Outcome {
    pub code: i32,
    /// what went wrong on the way; the caller prints it
    pub error: Option<String>,
    pub end: End,
}

/// when kyora stops waiting for a command, whatever its stream is doing
#[derive(Clone, Copy, Debug)]
pub struct Deadline {
    timeout: Duration,
    grace: Duration,
    /// the command has to have started by then
    pub start_by: Instant,
    pub at: Instant,
}

impl Deadline {
    /// a command's own: its --timeout from now, and the grace; None without --timeout
    pub fn of(command: &Command) -> Option<Self> {
        let timeout = Duration::from_secs(command.timeout_seconds?);
        let grace = timeout_grace();
        let start_by = Instant::now().checked_add(timeout)?;
        Some(Self {
            timeout,
            grace,
            start_by,
            at: start_by.checked_add(grace)?,
        })
    }
}

/// how long after --timeout kyora waits for the command's exit before it gives up on it
pub fn timeout_grace() -> Duration {
    env_ms("KYORA_VMS_TIMEOUT_GRACE_MS").unwrap_or(Duration::from_secs(60))
}

/// when each sandbox's last command of ours ended: its slot may not be free yet
static ENDED: Mutex<BTreeMap<String, Instant>> = Mutex::new(BTreeMap::new());

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// starts a resumable command and returns its event stream; dropping that leaves the command running. Without a key of its own a retry may
/// start it twice. `start_by` shortens the timeout of each further try.
pub async fn start(
    api: &Api,
    id: &str,
    command: &mut Command,
    start_by: Option<Instant>,
) -> Result<Response> {
    command.resumable = true;
    send(api, id, command, start_by).await
}

async fn send(
    api: &Api,
    id: &str,
    command: &mut Command,
    start_by: Option<Instant>,
) -> Result<Response> {
    // and the time a slow link (16 KB/s) takes to send the stdin first
    let stdin = command.stdin.as_ref().map_or(0, String::len) as u64;
    let limit = START + Duration::from_millis(stdin.div_ceil(16));
    for attempt in 0.. {
        let sent = api
            .request(
                format!("exec in {id}"),
                Method::POST,
                format!("{}/exec", sandbox_path(id)),
            )
            .body_json(serde_json::to_value(&*command).unwrap_or_default())
            .headers_timeout(limit)
            .header(HEARTBEATS.0, HEARTBEATS.1)
            .send()
            .await;
        let error = match sent {
            Err(Error::Api(error)) if !error.is_final() => error,
            answer => return answer,
        };
        // the machine reconnected before it got the command: it never ran, so sending it again is safe
        let not_started =
            error.status > 0 && error.is("exec_not_started") && attempt + 1 < NOT_STARTED_TRIES;
        let still_busy = error.status == 409
            && error.is("exec_busy")
            && lock(&ENDED)
                .get(id)
                .is_some_and(|ended| ended.elapsed() < BUSY_AFTER_EXIT);
        let wait = if not_started {
            (250 << attempt).min(2_000)
        } else if still_busy {
            (100 << attempt.min(4)).min(1_000)
        } else {
            return Err(Error::Api(error));
        };
        tokio::time::sleep(Duration::from_millis(wait)).await;
        if !command.fit(start_by) {
            return Err(Error::Api(error));
        }
    }
    unreachable!("the last attempt returns")
}

/// the rest of a resumable command's event stream; dropping it never touches the command
pub async fn attach(api: &Api, id: &str, exec: &str, from: Offsets) -> Result<Response> {
    let path = format!(
        "{}/execs/{}/stream?from={},{}",
        sandbox_path(id),
        encode(exec),
        from.stdout,
        from.stderr
    );
    api.request(
        format!("reattach to the command in {id}"),
        Method::GET,
        path,
    )
    .headers_timeout(SHORT)
    .header(HEARTBEATS.0, HEARTBEATS.1)
    .send()
    .await
}

/// kills a resumable command
pub async fn cancel(api: &Api, id: &str, exec: &str) -> Result<()> {
    let path = format!("{}/execs/{}/cancel", sandbox_path(id), encode(exec));
    api.request(format!("cancel the command in {id}"), Method::POST, path)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map(drop)
}

/// worth another reattach: the network, a server or machine that is restarting, a sandbox that is busy or starting
pub fn reattachable(error: &ApiError) -> bool {
    !error.is_final()
        && (["vmd_unavailable", "node_offline", "node_disconnected"]
            .iter()
            .any(|code| error.is(code))
            || matches!(error.status, 0 | 408 | 409 | 429)
            || (error.status >= 500 && error.status != 501))
}

/// a response's bytes, cut into lines
#[derive(Default)]
pub struct Lines {
    bytes: Vec<u8>,
    start: usize,
    searched: usize,
}

impl Lines {
    pub fn push(&mut self, chunk: &[u8]) {
        self.bytes.drain(..self.start);
        self.searched -= self.start;
        self.start = 0;
        self.bytes.extend_from_slice(chunk);
    }

    /// the next whole line, without its newline
    pub fn next(&mut self) -> Option<&[u8]> {
        let newline = self.bytes[self.searched..]
            .iter()
            .position(|byte| *byte == b'\n');
        let Some(end) = newline.map(|at| self.searched + at) else {
            self.searched = self.bytes.len();
            return None;
        };
        let line = &self.bytes[self.start..end];
        self.start = end + 1;
        self.searched = self.start;
        Some(line)
    }

    /// what came after the last newline
    pub fn rest(&self) -> &[u8] {
        &self.bytes[self.start..]
    }
}

fn parse_event(line: &str) -> Option<Value> {
    json::parse(line)
}

fn payload(event: &mut Value) -> Vec<u8> {
    if let Some(encoded) = event["b64"].as_str() {
        return base64_decoded(encoded);
    }
    match event["data"].take() {
        Value::String(data) => json::lossy(&data).into_owned().into_bytes(),
        _ => Vec::new(),
    }
}

fn no_exit() -> String {
    "the exec stream ended without an exit status (connection lost?)".into()
}

/// what a command that kyora runs for itself printed
#[derive(Debug)]
pub struct Collected {
    pub code: i32,
    /// false when the stream ended without the command's exit
    #[expect(dead_code, reason = "for callers that tell a lost stream from an exit")]
    pub exited: bool,
    pub error: Option<String>,
    pub stdout: String,
    pub stderr: String,
}

/// runs a plain command for kyora itself and keeps its output instead of showing it. It may be dropped at any await, for a limit or a
/// Ctrl-C of the caller's: that kills the command.
pub async fn collect(api: &Api, id: &str, mut command: Command) -> Result<Collected> {
    let mut response = send(api, id, &mut command, None).await?;
    let mut lines = Lines::default();
    let mut output = [Vec::new(), Vec::new()];
    let mut end = None;
    while end.is_none() {
        let chunk = response
            .chunk()
            .await
            .map_err(|error| Error::failed(detail(&error)))?;
        // a last line may come without its newline
        lines.push(chunk.as_deref().unwrap_or(b"\n"));
        while end.is_none()
            && let Some(line) = lines.next()
        {
            let Some(mut event) = parse_event(&String::from_utf8_lossy(line)) else {
                continue;
            };
            match event["type"].as_str() {
                Some("stdout") => output[0].extend(payload(&mut event)),
                Some("stderr") => output[1].extend(payload(&mut event)),
                Some("exit") => end = Some(Ok(Exit(event))),
                Some("error") => {
                    let message = event["message"].as_str().unwrap_or("unknown");
                    end = Some(Err(format!("remote error: {message}")));
                }
                _ => {}
            }
        }
        if chunk.is_none() {
            break;
        }
    }
    let end = end.unwrap_or_else(|| Err(no_exit()));
    if end.is_ok() {
        lock(&ENDED).insert(id.to_owned(), Instant::now());
    }
    let [stdout, stderr] = output.map(|bytes| {
        let text = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        String::from_utf8_lossy(text).into_owned()
    });
    Ok(Collected {
        code: end.as_ref().map_or(FAILED, Exit::code),
        exited: end.is_ok(),
        error: end.err(),
        stdout,
        stderr,
    })
}

/// `io` again while a signal interrupts it, or while a pipe that someone made non-blocking is not ready
pub fn retried<T>(mut io: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    loop {
        match io() {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(1));
            }
            done => return done,
        }
    }
}

/// hands `data` to our own stdout or stderr. A closed pipe drops it: that must not keep a sandbox from being destroyed.
pub fn write_out(stream: Stream, mut data: &[u8]) {
    if is_stdout_reserved() {
        return write_stderr(&String::from_utf8_lossy(data));
    }
    let mut out: Box<dyn Write> = match stream {
        Stream::Stdout => Box::new(io::stdout().lock()),
        Stream::Stderr => Box::new(io::stderr().lock()),
    };
    while !data.is_empty() {
        match retried(|| out.write(data)) {
            Ok(0) | Err(_) => return,
            Ok(written) => data = &data[written..],
        }
    }
    let _ = retried(|| out.flush());
}

/// one line of --json's events
pub fn write_event(event: &impl Serialize) {
    let line = json::compact(event);
    write_out(Stream::Stdout, format!("{line}\n").as_bytes());
}

/// `data` for a Windows console, which takes nothing but UTF-8: a character that is cut off at the end waits in `cut` for its rest
fn console_text(cut: &mut Vec<u8>, data: &[u8]) -> String {
    cut.extend_from_slice(data);
    let is_cut = |from: usize| {
        std::str::from_utf8(&cut[from..])
            .is_err_and(|error| error.valid_up_to() == 0 && error.error_len().is_none())
    };
    let end = (cut.len().saturating_sub(3)..cut.len())
        .find(|from| is_cut(*from))
        .unwrap_or(cut.len());
    let rest = cut.split_off(end);
    String::from_utf8_lossy(&std::mem::replace(cut, rest)).into_owned()
}

/// where a command's output goes instead of this process's stdout and stderr
pub type Output<'a> = &'a mut (dyn FnMut(Stream, &[u8]) + Send);

#[derive(Default)]
pub struct Options<'a> {
    /// writes every event line out as it came, instead of the command's own output
    pub json: bool,
    pub cancel: Option<&'a CancellationToken>,
    pub deadline: Option<Deadline>,
    pub network: Option<&'a NetworkWait<'a>>,
    pub output: Option<Output<'a>>,
}

/// runs a command and writes its output out as it comes. The command is resumable: when the stream breaks it keeps running in the sandbox,
/// and this reattaches from the bytes written so far, backing off, until the window runs out. A server that can't resume breaks at once.
/// A cancel kills the command and is `Err(Error::Interrupted)`; at the deadline it is given up on and killed.
pub async fn run<'a>(
    api: &'a Api,
    id: &'a str,
    mut command: Command,
    options: Options<'a>,
) -> Result<Outcome> {
    let policy = Policy::from_env(None);
    let own;
    let network = match options.network {
        Some(network) => network,
        None => {
            own = NetworkWait::new(api, policy);
            &own
        }
    };
    let Options {
        deadline, cancel, ..
    } = options;
    command
        .key
        .get_or_insert_with(|| format!("kyora-vms:{}", uuid::Uuid::new_v4()));
    let breaks = Breaks::default();
    let mut relay = Relay {
        api,
        id,
        json: options.json,
        idle: policy.idle,
        output: options.output,
        written: Offsets::default(),
        cut: Default::default(),
        exec: None,
        label: None,
        history: None,
        saw_line: false,
        confirmed: false,
        gone: None,
    };

    let stopped = async {
        let cancelled = async {
            match cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            () = cancelled => {}
            () = until(deadline.map(|deadline| deadline.at)) => {}
        }
    };
    // whatever is in flight is dropped at a cancel or the deadline: a request, a read, a wait
    let error = tokio::select! {
        biased;
        () = stopped => Error::Interrupted,
        followed = follow(&mut relay, command, deadline, policy, network, &breaks) => match followed {
            Ok(outcome) => return Ok(outcome),
            Err(error) => error,
        },
        () = breaks.remind(id, network) => Error::Interrupted,
    };

    if cancel.is_some_and(CancellationToken::is_cancelled) {
        if let Some(exec) = &relay.exec
            && let Err(error) = self::cancel(api, id, exec).await
        {
            note(format_args!(
                "could not cancel the command in {id} ({error}); it runs until it ends or times out"
            ));
        }
        return Err(Error::Interrupted);
    }
    let unreachable = matches!(error, Error::Unreachable(_));
    let past = |time: fn(Deadline) -> Instant| {
        deadline.is_some_and(|deadline| Instant::now() >= time(deadline))
    };
    if unreachable && relay.exec.is_none() {
        return Ok(Outcome {
            code: if past(|deadline| deadline.start_by) {
                TIMED_OUT
            } else {
                FAILED
            },
            error: Some(relay.named(format!("{error}. The command never ran"))),
            end: End::NeverRan,
        });
    }
    if let Some(deadline) = deadline.filter(|_| past(|deadline| deadline.at)) {
        return Ok(give_up(&relay, deadline).await);
    }
    if unreachable {
        return Ok(relay.failed(
            format!("{error}. The command's result is unknown in {id}"),
            End::Lost,
        ));
    }
    Err(error)
}

/// the deadline passed and the stream is dropped: a command with an id is killed by it, a plain one dies with its stream
async fn give_up(relay: &Relay<'_>, deadline: Deadline) -> Outcome {
    let what = match &relay.exec {
        None => "dropped its stream".into(),
        Some(exec) => match cancel(relay.api, relay.id, exec).await {
            Ok(()) => "cancelled it".into(),
            Err(error) => format!("could not cancel it ({error})"),
        },
    };
    let error = format!(
        "gave up on the command in {}: its --timeout of {} passed {} ago and no exit status came; {what}",
        relay.id,
        format_duration(deadline.timeout),
        format_duration(deadline.grace)
    );
    Outcome {
        code: TIMED_OUT,
        ..relay.failed(error, End::Expired)
    }
}

pub async fn until(time: Option<Instant>) {
    match time {
        Some(time) => sleep_until(time.into()).await,
        None => std::future::pending().await,
    }
}

/// half to all of a delay, so that many clients do not come back together
fn jittered(delay: Duration) -> Duration {
    delay.mul_f64(0.5 + f64::from(uuid::Uuid::new_v4().as_bytes()[0]) / 512.0)
}

/// starts the command and stays with it, over every break, to its end
async fn follow(
    relay: &mut Relay<'_>,
    mut command: Command,
    deadline: Option<Deadline>,
    policy: Policy,
    network: &NetworkWait<'_>,
    breaks: &Breaks,
) -> Result<Outcome> {
    let (api, id) = (relay.api, relay.id);
    let start_by = deadline.map(|deadline| deadline.start_by);
    let options = net::Options {
        until: start_by,
        never_sent_only: true,
        ..net::Options::default()
    };
    let response = network
        .retry(None, options, async |_| {
            if !command.fit(start_by) {
                return Err(Error::Unreachable("--timeout passed".into()));
            }
            start(api, id, &mut command, start_by).await
        })
        .await?;
    let mut ending = relay.read(response, breaks).await;
    // a break and the reattaches after it, until one gets somewhere: when to give up, and the next wait
    let mut episode: Option<(Mutex<Instant>, Duration)> = None;
    loop {
        let (reason, progressed, silent) = match ending {
            Ending::Exit(exit) => {
                lock(&ENDED).insert(id.to_owned(), Instant::now());
                exit.check_totals(relay.written);
                return Ok(Outcome {
                    code: exit.code(),
                    error: None,
                    end: End::Exited(exit),
                });
            }
            Ending::Error(message) => return Ok(relay.failed(message, End::Failed)),
            Ending::Gone(words) => {
                let error = format!(
                    "{words}; its stream stayed open with nothing from the sandbox for {}",
                    format_duration(policy.idle)
                );
                return Ok(relay.failed(error, End::Gone(words)));
            }
            Ending::Break {
                reason,
                progressed,
                silent,
            } => (reason, progressed, silent),
        };
        api.use_only_new_connections();
        let Some(exec) = relay.exec.clone() else {
            // nothing to reattach to: a plain command, or one whose first line never came
            if !silent {
                return Ok(relay.failed(no_exit(), End::Lost));
            }
            return Ok(Outcome {
                code: FAILED,
                error: Some(format!(
                    "the exec stream went silent ({reason}) and can't be reattached, the server never named the command; it may still be running in {id}"
                )),
                end: End::Lost,
            });
        };
        let (give_up_at, delay) = match &mut episode {
            Some(episode) if !progressed => episode,
            episode => episode.insert((
                Mutex::new(Instant::now() + policy.window),
                policy.base_delay,
            )),
        };
        breaks.open(&reason);
        let mut last = reason;
        let response = loop {
            let left = lock(give_up_at).saturating_duration_since(Instant::now());
            if left.is_zero() {
                let error = format!(
                    "lost the command's stream ({last}) and could not reattach within {}; it may still be running in {id}",
                    format_duration(policy.window)
                );
                return Ok(relay.failed(error, End::Lost));
            }
            tokio::time::sleep(jittered(*delay).min(left)).await;
            if Instant::now() >= *lock(give_up_at) {
                continue;
            }
            *delay = policy.max_delay.min(*delay * 2);
            let options = net::Options {
                until: deadline.map(|deadline| deadline.at),
                budget: Some(give_up_at),
                ..net::Options::default()
            };
            let written = relay.written;
            let mut cut_off = false;
            let attached = network
                .retry(None, options, async |last| {
                    let attempt = attach(api, id, &exec, written);
                    if last {
                        return attempt.await;
                    }
                    let end = *lock(give_up_at);
                    let answer = tokio::time::timeout_at(end.into(), attempt).await;
                    answer.unwrap_or_else(|_| {
                        cut_off = true;
                        Err(Error::Interrupted)
                    })
                })
                .await;
            let error = match attached {
                Ok(response) => break response,
                Err(_) if cut_off => continue,
                Err(Error::Api(error)) => error,
                Err(error) => return Err(error),
            };
            if !reattachable(&error) {
                let forgotten = error.status == 404 && error.is("exec_not_found");
                let why = if forgotten && !relay.confirmed {
                    "Kyora can't tell whether the command ran"
                } else {
                    "it can't be reattached"
                };
                let result = if forgotten {
                    ". The command's result is unknown"
                } else {
                    ""
                };
                let error = format!(
                    "lost the command's stream ({last}), and {why}: {}{result}",
                    error.message
                );
                return Ok(relay.failed(error, End::Lost));
            }
            last = error.message;
            breaks.explain(&last);
        };
        ending = relay.read(response, breaks).await;
    }
}

struct Break {
    since: Instant,
    next_note: Instant,
    why: String,
}

/// the current break, if any. A reader takes the last note for the command's state: "reconnecting…" stands only while it is true, and
/// "reattached" follows once a reattach gets somewhere.
#[derive(Default)]
struct Breaks {
    current: Mutex<Option<Break>>,
    opened: Notify,
}

impl Breaks {
    fn open(&self, why: &str) {
        let mut current = lock(&self.current);
        match &mut *current {
            Some(current) => why.clone_into(&mut current.why),
            None => {
                note("reconnecting…");
                let since = Instant::now();
                *current = Some(Break {
                    since,
                    next_note: since + STILL_RECONNECTING,
                    why: why.to_owned(),
                });
                self.opened.notify_one();
            }
        }
    }

    fn explain(&self, why: &str) {
        if let Some(current) = &mut *lock(&self.current) {
            why.clone_into(&mut current.why);
        }
    }

    fn close(&self) {
        if lock(&self.current).take().is_some() {
            note("reattached");
        }
    }

    /// says every so often that a break still goes on, for as long as it is polled
    async fn remind(&self, id: &str, network: &NetworkWait<'_>) {
        loop {
            let next = lock(&self.current)
                .as_ref()
                .map(|current| current.next_note);
            let Some(next) = next else {
                self.opened.notified().await;
                continue;
            };
            sleep_until(next.into()).await;
            let mut current = lock(&self.current);
            let Some(current) = current.as_mut().filter(|now| now.next_note == next) else {
                continue;
            };
            current.next_note = Instant::now() + STILL_RECONNECTING;
            if !network.is_offline() {
                note(format_args!(
                    "still reconnecting to the command in {id} ({} so far: {})",
                    format_duration(current.since.elapsed()),
                    current.why
                ));
            }
        }
    }
}

/// what one response has said so far
struct Seen {
    exit: Option<Exit>,
    failed: Option<String>,
    detached: Option<String>,
    started: bool,
    /// the machine got somewhere: its own keepalive, a gap, any event of the command's. Not another's keepalive, nor a relay's opening or
    /// its `detached`, which kyora cloud also sends when the machine has gone silent.
    moved: bool,
    /// the server has shown that it sends keepalives; before that, silence proves nothing
    armed: bool,
    /// the last bytes of any kind
    heard: Instant,
    /// the machine's last line
    machine: Instant,
    /// the guest's last line: as `machine`, but the keepalive kyora-node fills in is the host's
    guest: Instant,
    /// kyora cloud marks its own keepalives on this response
    cloud_marks: bool,
    /// the machine marks its own: from then on a plain keepalive is nobody's (a relay keeping a dead stream alive), and only a marked one
    /// with a newer sequence is the machine's.
    machine_marks: bool,
    /// the highest sequence of the machine's keepalives, and of kyora-node's own
    sequence: f64,
    node_sequence: f64,
}

impl Seen {
    /// the last line that matters came: nothing after it is read, since the connection may well stay open, and nothing that happens later
    /// may undo it.
    fn is_over(&self) -> bool {
        self.exit.is_some() || self.failed.is_some() || self.detached.is_some()
    }

    fn tells_machine(&self) -> bool {
        self.cloud_marks || self.machine_marks
    }

    /// whether a line is the machine's own
    fn is_from_machine(&mut self, event: &Value) -> bool {
        let from = event["from"].as_str();
        match (event["type"].as_str(), from) {
            (Some("ping"), Some("cloud")) => {
                self.cloud_marks = true;
                false
            }
            (Some("ping"), Some("machine")) => {
                self.machine_marks = true;
                let highest = if event["source"] == "node" {
                    &mut self.node_sequence
                } else {
                    &mut self.sequence
                };
                let newer = event["seq"]
                    .as_f64()
                    .filter(|sequence| *sequence > *highest);
                *highest = newer.unwrap_or(*highest);
                newer.is_some()
            }
            (Some("ping"), _) => !self.machine_marks,
            (Some("started" | "attached"), Some("machine")) => {
                self.machine_marks = true;
                true
            }
            _ => true,
        }
    }
}

/// how one response of the stream ended
enum Ending {
    Exit(Exit),
    Error(String),
    Gone(String),
    Break {
        reason: String,
        /// the machine got somewhere on this response
        progressed: bool,
        /// nothing was heard for too long
        silent: bool,
    },
}

/// writes a command's events out as they arrive, over all its responses
struct Relay<'a> {
    api: &'a Api,
    id: &'a str,
    json: bool,
    idle: Duration,
    output: Option<Output<'a>>,
    written: Offsets,
    /// the start of a character of each stream that a console waits for
    cut: [Vec<u8>; 2],
    /// the id to reattach by
    exec: Option<String>,
    /// what names the command in a failure, unless `history` does
    label: Option<String>,
    history: Option<String>,
    saw_line: bool,
    /// a line only a command that ran has
    confirmed: bool,
    /// why the sandbox ended, and when that was learned; a sandbox does not come back
    gone: Option<(String, Instant)>,
}

impl Relay<'_> {
    fn named(&self, error: String) -> String {
        match self.history.as_ref().or(self.label.as_ref()) {
            Some(name) => format!("exec {name}: {error}"),
            None => error,
        }
    }

    fn failed(&self, error: String, end: End) -> Outcome {
        Outcome {
            code: FAILED,
            error: Some(self.named(error)),
            end,
        }
    }

    /// reads one response to its end, or to a break
    async fn read(&mut self, mut response: Response, breaks: &Breaks) -> Ending {
        let header = |name: &str| {
            let value = response.headers().get(name)?;
            value.to_str().ok().map(str::to_owned)
        };
        let command = header(COMMAND_ID).filter(|id| is_exec_id(id));
        self.label = self
            .label
            .take()
            .or_else(|| command.clone())
            .or_else(|| header(RPC_ID).filter(|id| is_exec_id(id)));
        self.history = self
            .history
            .take()
            .or_else(|| header(HISTORY_ID).filter(|id| is_history_id(id)));
        let now = Instant::now();
        let mut seen = Seen {
            exit: None,
            failed: None,
            detached: None,
            started: false,
            moved: false,
            // a command with an id comes from a server that sends keepalives
            armed: response.headers().contains_key(KEEPALIVE) || self.exec.is_some(),
            heard: now,
            machine: now,
            guest: now,
            cloud_marks: false,
            machine_marks: false,
            sequence: 0.0,
            node_sequence: 0.0,
        };
        let mut lines = Lines::default();
        let mut broke = None;
        let mut silent = false;
        let mut asked = now;
        let mut look: Option<Look<'_>> = None;
        let (api, id) = (self.api, self.id);

        while !seen.is_over() {
            let watchdog = self.watchdog(&seen);
            // kyora-node keeps a stream open whatever became of the guest: once that has been quiet for a while, the sandbox is looked at
            let next_look =
                (look.is_none() && self.gone.is_none()).then(|| seen.guest.max(asked) + self.idle);
            tokio::select! {
                biased;
                chunk = response.chunk() => match chunk {
                    Ok(Some(chunk)) => {
                        seen.heard = Instant::now();
                        lines.push(&chunk);
                        while !seen.is_over() && let Some(line) = lines.next() {
                            self.handle(&String::from_utf8_lossy(line), &mut seen, breaks);
                        }
                        // a flood of output must not hold up a Ctrl-C or the deadline, nor either undo an exit that came
                        if !seen.is_over() {
                            tokio::task::yield_now().await;
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        broke = Some(detail(&error));
                        break;
                    }
                },
                words = answered(&mut look) => {
                    look = None;
                    self.gone = words.map(|words| (words, Instant::now()));
                }
                () = until([watchdog, next_look].into_iter().flatten().min()) => {
                    let now = Instant::now();
                    if next_look.is_some() && watchdog.is_none_or(|watchdog| now < watchdog) {
                        asked = now;
                        look = Some(Box::pin(api.ended(id, None)));
                        continue;
                    }
                    if self.gone.is_some() {
                        break;
                    }
                    silent = true;
                    let orphaned = seen.tells_machine() && now >= seen.machine + self.idle;
                    let idle = format_duration(self.idle);
                    broke = Some(if orphaned {
                        format!("only keepalives that aren't the machine's, nothing from the machine itself, for {idle}")
                    } else {
                        format!("nothing heard for {idle}")
                    });
                    break;
                }
            }
        }

        // a last line without its newline counts only if it is whole
        let rest = String::from_utf8_lossy(lines.rest());
        if broke.is_none() && !seen.is_over() && parse_event(&rest).is_some() {
            self.handle(&rest, &mut seen, breaks);
        }
        if let Some(exit) = seen.exit {
            return Ending::Exit(exit);
        }
        if let Some(message) = seen.failed {
            return Ending::Error(message);
        }
        if let Some((words, _)) = &self.gone {
            return Ending::Gone(words.clone());
        }
        if !self.saw_line || (seen.detached.is_some() && !seen.started) {
            self.exec = self.exec.take().or(command);
        }
        Ending::Break {
            reason: seen
                .detached
                .or(broke)
                .unwrap_or_else(|| "the stream ended without an exit status".into()),
            progressed: seen.moved,
            silent,
        }
    }

    /// when the stream is given up on: a while after its last bytes, once the server has shown that it sends keepalives, and after the
    /// machine's last line, once that can be told from anyone else's. Once the sandbox is known to be gone, that alone decides.
    fn watchdog(&self, seen: &Seen) -> Option<Instant> {
        if let Some((_, at)) = &self.gone {
            return Some(seen.guest.max(*at) + GONE_GRACE.min(self.idle));
        }
        let heard = seen.armed.then_some(seen.heard);
        let machine = seen.tells_machine().then_some(seen.machine);
        Some([heard, machine].into_iter().flatten().min()? + self.idle)
    }

    fn handle(&mut self, line: &str, seen: &mut Seen, breaks: &Breaks) {
        self.saw_line = true;
        if line.trim().is_empty() {
            return;
        }
        let mut event = parse_event(line).unwrap_or_default();
        let kind = event["type"].as_str().unwrap_or_default().to_owned();
        if !event.is_null() {
            if seen.is_from_machine(&event) {
                seen.machine = Instant::now();
                if kind != "ping" || event["source"] != "node" {
                    seen.guest = seen.machine;
                }
                seen.moved |= !matches!(kind.as_str(), "started" | "attached" | "detached");
            }
            seen.armed |= matches!(kind.as_str(), "ping" | "started" | "attached");
            self.confirmed |= matches!(
                kind.as_str(),
                "started" | "attached" | "stdout" | "stderr" | "gap" | "exit"
            );
            // before the line is written out: a slow reader of the output does not hold the note back
            if seen.moved {
                breaks.close();
            }
        }
        if self.json {
            let renamed = (kind == "started")
                .then(|| self.with_history(&event))
                .flatten();
            let line = renamed.as_deref().unwrap_or(line);
            write_out(Stream::Stdout, format!("{line}\n").as_bytes());
        }
        let text = |name: &str| event[name].as_str().filter(|text| !text.is_empty());
        match kind.as_str() {
            "started" => {
                seen.started = true;
                if let Some(id) = text("id").filter(|id| is_exec_id(id)) {
                    self.label = Some(id.to_owned());
                    if event["resumable"] == true {
                        self.exec = Some(id.to_owned());
                    }
                }
            }
            "gap" => self.skip(&event),
            "detached" => {
                seen.detached = Some(
                    text("reason")
                        .unwrap_or("the server let go of the stream")
                        .to_owned(),
                );
            }
            "exit" => seen.exit = Some(Exit(event)),
            "error" => {
                let message = event["message"].as_str().unwrap_or("unknown");
                let reference = text("ref")
                    .filter(|id| is_reference(id))
                    .map(|id| format!(" (ref {id})"))
                    .filter(|reference| !message.contains(reference.trim_start()))
                    .unwrap_or_default();
                seen.failed = Some(format!("remote error: {message}{reference}"));
            }
            kind => {
                let Some(stream) = Stream::parse(kind) else {
                    return;
                };
                let data = payload(&mut event);
                match &mut self.output {
                    Some(output) => output(stream, &data),
                    None if self.json => {}
                    None if cfg!(windows) && stream.is_terminal() => {
                        let text = console_text(&mut self.cut[stream as usize], &data);
                        write_out(stream, text.as_bytes());
                    }
                    None => write_out(stream, &data),
                }
                *self.written.of(stream) += data.len() as u64;
            }
        }
    }

    /// a `started` line with the header's history id in place of whatever it carried itself; None when it stays as it is
    fn with_history(&self, event: &Value) -> Option<String> {
        let mut event = event.as_object()?.clone();
        if event.shift_remove("historyId").is_none() && self.history.is_none() {
            return None;
        }
        if let Some(history) = &self.history {
            event.insert("historyId".into(), history.as_str().into());
        }
        Some(json::compact(&event))
    }

    /// output the sandbox no longer holds: said, and skipped
    fn skip(&mut self, event: &Value) {
        let to = event["to"].as_f64().filter(|to| to.fract() == 0.0);
        let (Some(stream), Some(to)) = (event["stream"].as_str().and_then(Stream::parse), to)
        else {
            return;
        };
        let written = self.written.of(stream);
        let to = to as u64;
        if to <= *written {
            return;
        }
        note(format_args!(
            "{} of the command's {} were dropped while nobody was attached (the sandbox keeps the latest 8 MiB of each stream)",
            format_bytes(to - *written),
            stream.name()
        ));
        *written = to;
        self.cut[stream as usize].clear();
    }
}

/// a look at the sandbox that is on its way
type Look<'a> = Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>>;

async fn answered(look: &mut Option<Look<'_>>) -> Option<String> {
    match look {
        Some(look) => look.await,
        None => std::future::pending().await,
    }
}

/// the ids the agent hands out: 128 random bits
fn is_exec_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_word(text: &str) -> bool {
    text.bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// kyora cloud's id for a history row: 12 random bytes in base64url
fn is_history_id(id: &str) -> bool {
    id.strip_prefix("r_")
        .is_some_and(|id| id.len() == 16 && is_word(id))
}

/// the server's reference for an error: a plain token that names something
fn is_reference(id: &str) -> bool {
    let empty = ["none", "null", "undefined"]
        .iter()
        .any(|word| id.eq_ignore_ascii_case(word));
    (1..=64).contains(&id.len()) && is_word(id) && !empty && !id.bytes().all(|byte| byte == b'0')
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exits_read_as_a_shell_reads_them() {
        for (exit, code) in [
            (json!({ "code": 7 }), 7),
            (json!({ "code": 300 }), 255),
            (json!({ "code": -9 }), 137),
            (json!({ "code": -1000 }), 255),
            (json!({ "code": null, "signal": "SIGKILL" }), 137),
            (json!({ "code": null, "signal": "usr1" }), 138),
            (json!({ "code": null, "signal": 15 }), 143),
            (json!({ "code": null, "signal": "SIGNOPE" }), 125),
            (json!({ "code": null, "signal": null }), 125),
            (json!({ "code": 0, "timedOut": true }), 124),
        ] {
            assert_eq!(Exit(exit.clone()).code(), code, "{exit}");
        }
    }

    #[test]
    fn a_console_gets_whole_characters() {
        let mut cut = Vec::new();
        let text: Vec<String> = [
            &b"a\xe2"[..],
            b"\x82",
            b"\xacb\xff",
            b"\xf0\x9f",
            b"c",
            b"d",
        ]
        .into_iter()
        .map(|data| console_text(&mut cut, data))
        .collect();
        assert_eq!(text, ["a", "", "\u{20ac}b\u{fffd}", "", "\u{fffd}c", "d"]);
    }

    #[test]
    fn lines_come_whole_however_they_are_cut() {
        let mut lines = Lines::default();
        let mut seen = Vec::new();
        for chunk in ["a", "b\nc", "\n\nde", "f"] {
            lines.push(chunk.as_bytes());
            while let Some(line) = lines.next() {
                seen.push(String::from_utf8_lossy(line).into_owned());
            }
        }
        assert_eq!(seen, ["ab", "c", ""]);
        assert_eq!(lines.rest(), b"def");
    }
}
