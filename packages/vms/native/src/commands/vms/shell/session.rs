use super::clipboard::ClipboardFilter;
use super::keys::Escapes;
use super::terminal::{Input, Raw, Screen, Signals, is_terminal, line, size};
use crate::commands::groups::Group;
use crate::core::client::{Api, ApiError, Kind, SHORT, api_error, sandbox_path};
use crate::core::net::Policy;
use crate::core::output::{Error, FAILED, Result, note};
use crate::core::units::{format_duration, now_ms};
use kyora::terminal::{
    TerminalControlKind, TerminalEvent, TerminalOptions, TerminalReceiver, TerminalSender,
};
use kyora::{CallOptions, Client, ClientOptions};
use reqwest::Method;
use serde_json::{Map, Value, json};
use std::pin::pin;
use std::time::Duration;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::time::{Instant, interval, interval_at, sleep, sleep_until, timeout};

/// nothing from the machine itself this long is a dead connection: its own keepalive comes every 15 s
const MACHINE_SILENT: Duration = Duration::from_secs(45);
const PING_EVERY: Duration = Duration::from_secs(20);
/// a connection whose session has not opened by then is a broken one
const OPEN_WITHIN: Duration = Duration::from_secs(30);
const MAX_WINDOW: Duration = Duration::from_secs(30 * 60);
/// acks go out after this much output (the server's window is 256 KiB), or shortly after the last of it
const ACK_BYTES: u64 = 32 * 1024;
const ACK_DELAY: Duration = Duration::from_millis(20);
/// how long letting go may wait for the last keys to leave and the last output to show
const LEAVE_WITHIN: Duration = Duration::from_secs(1);
/// what tmux may have left switched on in a terminal it did not get to put back: alternate screen, mouse, paste, focus, keypad, cursor
const RESET: &str = "\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1004l\x1b[?1l\x1b>\x1b[?25h\x1b[0m\r\n";
const HELP: &str = "escapes, after Enter: ~. detach (the session keeps running) · ~~ a ~ · ~? this";

/// a command that runs in a new window of the session
pub struct Window {
    pub cmd: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<Map<String, Value>>,
}

pub struct Options {
    pub sandbox_name: Option<String>,
    /// the sandbox was made for this session: a signal that comes before it is open still names it
    pub fresh: bool,
    pub session: String,
    /// keys reach the session; false watches it
    pub control: bool,
    pub window: Option<Window>,
    /// OSC 52 from the sandbox reaches the local terminal, which sets its clipboard
    pub clipboard: bool,
}

/// what opens the terminal, with connections of its own
fn client(api: &Api) -> Result<Client> {
    Client::new(ClientOptions {
        base_url: api.url.clone(),
        token: api.key.clone(),
        user_agent: concat!("kyora-vms/", env!("CARGO_PKG_VERSION")).into(),
        retry: None,
        ..ClientOptions::default()
    })
    .map_err(|error| Error::failed(error.to_string()))
}

/// A terminal in the sandbox: a tmux session that lives in the guest and outlives the connection. A dropped one is attached again, and
/// tmux redraws the screen. `~.` after Enter lets go of it, as in ssh, and so does a signal; the exit code is then 128 and its number.
pub async fn open(api: &Api, id: &str, options: &Options) -> Result<i32> {
    if !is_terminal() {
        eprint!(
            "{}",
            line(
                "shell needs a terminal: stdin and stdout aren't one (for a command, use kyora vm exec)",
            )
        );
        return Ok(FAILED);
    }
    let client = client(api)?;
    let mut signals = Signals::listen();
    let mut ready = pin!(prepare(api, id, options));
    loop {
        tokio::select! {
            input = signals.next() => if let Input::Signal(code) = input {
                if options.fresh {
                    note(back_in(options.sandbox_name.as_deref().unwrap_or(id)));
                }
                return Ok(code);
            },
            ready = &mut ready => break ready?,
        }
    }
    let mut shell = Shell {
        api,
        client,
        id,
        options,
        local: Raw::enter(signals)?,
        screen: Screen::new(),
        escapes: Escapes::default(),
        attached: false,
        left: None,
    };
    let code = shell.run().await;
    // a terminal that takes nothing does not get the last words
    let _ = timeout(LEAVE_WITHIN, shell.screen.flush()).await;
    Ok(code)
}

/// what is refused is refused before the terminal goes raw, and a command's window opens once: a reattach does not run it again
async fn prepare(api: &Api, id: &str, options: &Options) -> Result<()> {
    if let Err(error) = api.tty_sessions(id, false).await {
        // attaching waits for a sandbox that wakes up; a command would not
        let waking = error
            .api()
            .is_some_and(|error| error.status == 503 && error.is("waking"));
        if options.window.is_some() || !waking {
            return Err(error);
        }
    }
    let Some(window) = &options.window else {
        return Ok(());
    };
    let mut body = Map::new();
    body.insert("name".into(), options.session.as_str().into());
    body.insert("cmd".into(), json!(window.cmd));
    if let Some(cwd) = &window.cwd {
        body.insert("cwd".into(), cwd.as_str().into());
    }
    if let Some(env) = &window.env {
        body.insert("env".into(), env.clone().into());
    }
    let (cols, rows) = size();
    body.insert("cols".into(), cols.into());
    body.insert("rows".into(), rows.into());
    let opened = api
        .request(
            format!("open a terminal session in {id}"),
            Method::POST,
            format!("{}/tty/sessions", sandbox_path(id)),
        )
        .body_json(body.into())
        .timeout(SHORT)
        .json::<Value>()
        .await;
    api.terminals(opened).await.map(drop)
}

/// how an attach ended
enum Outcome {
    /// the session's own end, or tmux letting this client go
    Exit(String),
    /// `~.` or a signal
    Left,
    Broken(Break),
}

#[derive(Default)]
struct Break {
    why: String,
    /// the session opened on this connection
    opened: bool,
    /// the server's words, when attaching again won't change its answer
    refusal: Option<String>,
}

impl Break {
    fn unopened(why: &str) -> Self {
        Self {
            why: why.into(),
            ..Self::default()
        }
    }
}

/// what goes up a terminal's connection
enum Up {
    Keys(Vec<u8>),
    Resize,
    Ack(u64),
    Ping,
}

/// sends in turn, beside the reading: a server that stopped taking keys must not hide that its machine went silent
async fn send(mut sender: TerminalSender, mut queue: UnboundedReceiver<Up>) {
    while let Some(up) = queue.recv().await {
        let sent = match up {
            Up::Keys(keys) => sender.data(&keys).await,
            Up::Resize => {
                let (cols, rows) = size();
                sender.resize(cols, rows).await
            }
            Up::Ack(bytes) => sender.ack(bytes).await,
            Up::Ping => sender.ping().await,
        };
        if sent.is_err() {
            return;
        }
    }
    let _ = sender.close("detached").await;
}

/// a refusal attaching again won't change: the request, the key, the sandbox, a machine without terminals
fn is_final(error: &ApiError) -> bool {
    let away = ["vmd_unavailable", "node_offline", "node_disconnected"]
        .iter()
        .any(|code| error.is(code));
    error.is_final() || (matches!(error.status, 400 | 401 | 403 | 404 | 501) && !away)
}

/// a final refusal, in the words every other request's has
async fn refusal(id: &str, error: &kyora::Error) -> Option<String> {
    if error.status == 0 {
        return None;
    }
    let body = match error.body() {
        Some(body) => body.to_string(),
        // the SDK's own words for an answer that has none
        None if error.detail() == format!("HTTP {}", error.status) => String::new(),
        None => error.detail().to_owned(),
    };
    let response = http::Response::builder()
        .status(error.status)
        .body(body)
        .ok()?;
    let action = format!("attach to {id}");
    let error = api_error(&action, response.into(), Kind::Vmd, false, None).await;
    is_final(&error).then(|| format!("{} ({})", error.message, error.status))
}

struct Shell<'a> {
    api: &'a Api,
    client: Client,
    id: &'a str,
    options: &'a Options,
    local: Raw,
    screen: Screen,
    escapes: Escapes,
    /// a session was attached at least once in this run
    attached: bool,
    /// the exit code, once the session is let go of
    left: Option<i32>,
}

impl Shell<'_> {
    /// what of the input goes up to a session, which takes no key from before it was open
    fn take(&mut self, input: Input, opened: Option<Instant>) -> Option<Up> {
        match input {
            Input::Resize => opened.map(|_| Up::Resize),
            Input::Signal(code) => {
                self.left = Some(code);
                None
            }
            Input::Keys(keys, read) => {
                let typed = self.escapes.push(&keys);
                if typed.help {
                    self.screen.say(HELP);
                }
                if typed.detach {
                    self.left = Some(0);
                }
                let goes = self.options.control && opened.is_some_and(|opened| read > opened);
                (goes && !typed.send.is_empty()).then_some(Up::Keys(typed.send))
            }
        }
    }

    /// Waits for `work` with no session open: keys are dropped, as over ssh. None once the session is let go of.
    async fn unless_left<T>(&mut self, work: impl Future<Output = T>) -> Option<T> {
        let mut work = pin!(work);
        while self.left.is_none() {
            tokio::select! {
                input = self.local.next() => drop(self.take(input, None)),
                done = &mut work => return Some(done),
            }
        }
        None
    }

    async fn run(&mut self) -> i32 {
        let policy = Policy::from_env(Some(MAX_WINDOW));
        let window = policy.window.as_millis() as i64;
        let mut delay = policy.base_delay;
        // when this break began: an attach that opened ends it
        let mut since: Option<i64> = None;
        if !self.options.control {
            self.screen
                .say("view only: keys go nowhere; ~. after Enter leaves");
        }
        loop {
            let Break {
                why,
                opened,
                refusal,
            } = match self.attach(since.map(|since| since + window)).await {
                Outcome::Exit(reason) => {
                    if reason == "detached" {
                        self.detach_hint();
                    }
                    return 0;
                }
                Outcome::Left => return self.leave(),
                Outcome::Broken(broken) => broken,
            };
            // any other connection may have gone silent in the same break, and would take a request's whole timeout to show it
            self.api.use_only_new_connections();
            if let Ok(client) = client(self.api) {
                self.client = client;
            }
            if let Some(refusal) = refusal {
                return self.refused(&refusal);
            }
            if opened {
                since = None;
                delay = policy.base_delay;
            }
            let since = *since.get_or_insert_with(|| {
                self.screen.say("reconnecting…");
                now_ms()
            });
            let remaining = || Duration::from_millis((since + window - now_ms()).max(0) as u64);
            self.unless_left(sleep(delay.min(remaining()))).await;
            delay = delay.saturating_mul(2).min(policy.max_delay);
            if !remaining().is_zero() {
                let (api, id) = (self.api, self.id);
                let listing = timeout(remaining(), api.tty_sessions(id, false));
                if let Some(Ok(listed)) = self.unless_left(listing).await
                    && let Some(code) = self.gone(listed)
                {
                    return code;
                }
            }
            if self.left.is_some() {
                return self.leave();
            }
            if remaining().is_zero() {
                let again = self.again();
                self.screen.show(RESET, 0);
                self.screen.say(&format!(
                    "gave up reattaching after {} ({why}); the session keeps running: {}",
                    format_duration(policy.window),
                    again
                ));
                return FAILED;
            }
        }
    }

    /// whether what there is to attach to went away in the meantime: the code to end with
    fn gone(&mut self, listed: Result<Vec<Value>>) -> Option<i32> {
        match listed {
            Ok(sessions) => {
                let name = &self.options.session;
                if !self.attached || sessions.iter().any(|session| session["name"] == **name) {
                    return None;
                }
                self.screen.say(&format!(
                    "the session {name} ended while this was disconnected"
                ));
                self.screen.show(RESET, 0);
                Some(0)
            }
            Err(Error::Api(error)) if is_final(&error) => Some(self.refused(&error.message)),
            Err(_) => None,
        }
    }

    /// one attach, from its connection's first moment to its end
    async fn attach(&mut self, deadline: Option<i64>) -> Outcome {
        let within = deadline.map_or(OPEN_WITHIN, |deadline| {
            OPEN_WITHIN.min(Duration::from_millis((deadline - now_ms()).max(1) as u64))
        });
        let opens_by = now_ms() + within.as_millis() as i64;
        let (cols, rows) = size();
        let options = TerminalOptions {
            name: self.options.session.clone(),
            cols,
            rows,
            control: self.options.control,
            term: std::env::var("TERM")
                .ok()
                .filter(|term| !term.is_empty())
                .unwrap_or_else(|| "xterm-256color".into()),
            call: CallOptions {
                timeout: Some(within),
                ..CallOptions::default()
            },
        };
        let (client, id) = (self.client.clone(), self.id);
        let terminals = client.terminals();
        let terminal = match self.unless_left(terminals.open(id, options)).await {
            None => return Outcome::Left,
            Some(Ok(terminal)) => terminal,
            Some(Err(error)) if error.status == 0 && error.code == "timeout" => {
                return Outcome::Broken(Break::unopened("the terminal did not open"));
            }
            Some(Err(error)) => {
                return Outcome::Broken(Break {
                    refusal: refusal(id, &error).await,
                    ..Break::unopened("the terminal's connection failed")
                });
            }
        };

        let (up, queue) = unbounded_channel();
        let mut sending = tokio::spawn(send(terminal.sender, queue));
        let mut receiver = terminal.receiver;
        // the first word: the stream starts when the client is there, at its size
        let _ = up.send(Up::Resize);
        let outcome = self.relay(&up, &mut receiver, (cols, rows), opens_by).await;
        if self.left.is_none() {
            sending.abort();
            // a terminal that takes no more output can still be let go of
            while self.left.is_none() && self.screen.is_behind() {
                tokio::select! {
                    input = self.local.next() => drop(self.take(input, None)),
                    _ = self.screen.written() => {}
                }
            }
            return match outcome {
                Outcome::Broken(_) if self.left.is_some() => Outcome::Left,
                outcome => outcome,
            };
        }
        // the last keys go up before the close, and the answer to it says they were read
        drop(up);
        let closed = timeout(LEAVE_WITHIN, async {
            let _ = (&mut sending).await;
            while let Ok(Some(_)) = receiver.next().await {}
        });
        if closed.await.is_err() {
            sending.abort();
        }
        outcome
    }

    /// passes keys up and output down until the connection ends or is let go of
    async fn relay(
        &mut self,
        up: &UnboundedSender<Up>,
        receiver: &mut TerminalReceiver,
        asked: (u16, u16),
        opens_by: i64,
    ) -> Outcome {
        let mut clipboard = (!self.options.clipboard).then(ClipboardFilter::default);
        let mut opened: Option<Instant> = None;
        let mut exit = None;
        let (mut received, mut acked) = (0, 0);
        let mut ack_at: Option<Instant> = None;
        // on the wall clock: it goes on while this computer sleeps
        let mut heard = now_ms();
        let mut last_seq = 0;
        let mut look = interval(Duration::from_secs(1));
        let mut ping = interval_at(Instant::now() + PING_EVERY, PING_EVERY);
        let why = loop {
            if self.left.is_some() {
                return exit.map_or(Outcome::Left, Outcome::Exit);
            }
            // what is due is seen to here, and a timer only wakes this up: one set anew in every round may never fire
            if opened.is_none() && now_ms() >= opens_by {
                break "the terminal did not open".into();
            }
            if received - acked >= ACK_BYTES || ack_at.is_some_and(|at| Instant::now() >= at) {
                ack_at = None;
                acked = received;
                let _ = up.send(Up::Ack(received));
            }
            tokio::select! {
                input = self.local.next() => if let Some(input) = self.take(input, opened) {
                    let _ = up.send(input);
                },
                written = self.screen.written() => {
                    received += written;
                    if received > acked {
                        ack_at.get_or_insert_with(|| Instant::now() + ACK_DELAY);
                    }
                }
                () = sleep_until(ack_at.unwrap_or_else(Instant::now)), if ack_at.is_some() => {}
                _ = ping.tick() => {
                    let _ = up.send(Up::Ping);
                }
                () = sleep(Duration::from_millis((opens_by - now_ms()).max(0) as u64)), if opened.is_none() => {}
                _ = look.tick() => {
                    if opened.is_some() && now_ms() - heard > MACHINE_SILENT.as_millis() as i64 {
                        break format!("nothing from the sandbox's machine for {}", format_duration(MACHINE_SILENT));
                    }
                }
                event = receiver.next() => match event {
                    Ok(Some(TerminalEvent::Data(data))) => {
                        heard = now_ms();
                        // acked as received: what was taken out was taken in
                        let counted = data.len() as u64;
                        let shown = match &mut clipboard {
                            Some(filter) => filter.push(data),
                            None => data,
                        };
                        self.screen.show(shown, counted);
                    }
                    // only the machine's own lines say it is there: a relay sends pings too
                    Ok(Some(TerminalEvent::Control(control))) if control.from_machine => match control.kind {
                        TerminalControlKind::Ping { seq } => if let Some(seq) = seq.filter(|seq| *seq > last_seq) {
                            last_seq = seq;
                            heard = now_ms();
                        },
                        kind => {
                            heard = now_ms();
                            match kind {
                                // too late is not at all
                                TerminalControlKind::Opened if now_ms() < opens_by => {
                                    opened = Some(Instant::now());
                                    self.attached = true;
                                    if size() != asked {
                                        let _ = up.send(Up::Resize);
                                    }
                                }
                                TerminalControlKind::Exit { reason } => exit = Some(reason.unwrap_or_else(|| "ended".into())),
                                _ => {}
                            }
                        }
                    },
                    Ok(Some(TerminalEvent::Closed { code, reason })) => break if reason.is_empty() {
                        format!("the connection closed ({})", code.unwrap_or(1005))
                    } else {
                        reason
                    },
                    Ok(Some(_)) => {}
                    Err(error) if error.status != 0 => break "the server sent text on a terminal".into(),
                    Ok(None) | Err(_) => break "the connection closed (1006)".into(),
                },
            }
        };
        match exit {
            Some(reason) => Outcome::Exit(reason),
            None => Outcome::Broken(Break {
                why,
                opened: opened.is_some(),
                refusal: None,
            }),
        }
    }

    fn refused(&mut self, why: &str) -> i32 {
        self.screen.say(why);
        self.screen.show(RESET, 0);
        FAILED
    }

    /// tmux did not get to put the terminal back: its client was let go of
    fn leave(&mut self) -> i32 {
        self.screen.show(RESET, 0);
        self.detach_hint();
        self.left.unwrap_or(0)
    }

    /// the sandbox's name, when its main session is what `attach` goes back to
    fn main_of(&self) -> Option<&str> {
        let name = self
            .options
            .sandbox_name
            .as_deref()
            .filter(|name| !name.is_empty());
        name.filter(|_| self.options.session == "main")
    }

    fn again(&self) -> String {
        let label = self.options.sandbox_name.as_deref().unwrap_or(self.id);
        let session = match self.options.session.as_str() {
            "main" => String::new(),
            name => format!(" --name {name}"),
        };
        let target = if label.starts_with('-') {
            format!("{session} {}", sandbox_argument(label))
        } else {
            format!(" {label}{session}")
        };
        let verb = if self.main_of().is_some() {
            "attach"
        } else {
            "shell"
        };
        format!("{} {verb}{target}", Group::Vms.command())
    }

    fn detach_hint(&mut self) {
        let hint = match self.main_of() {
            Some(name) => back_in(name),
            None => format!(
                "detached from {}; it keeps running: {}",
                self.options.session,
                self.again()
            ),
        };
        self.screen.say(&hint);
    }
}

/// a name that reads as an option goes after `--`
fn sandbox_argument(name: &str) -> String {
    if name.starts_with('-') {
        format!("-- {name}")
    } else {
        name.to_owned()
    }
}

/// how to come back to a sandbox, and how to end it
pub fn back_in(name: &str) -> String {
    let (vms, name) = (Group::Vms.command(), sandbox_argument(name));
    format!("back in: {vms} attach {name} · gone: {vms} rm {name}")
}
