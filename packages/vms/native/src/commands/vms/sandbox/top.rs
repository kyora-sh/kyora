mod view;

use crate::commands::vms::shell::terminal::{Input, Raw, Signals, is_terminal, size};
use crate::core::args::{Opt, flag, parse, text};
use crate::core::client::{Api, ApiError, SHORT};
use crate::core::config;
use crate::core::output::{Error, Result, print, print_json, println};
use crate::core::units::{js_number, now_ms};
use reqwest::Method;
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap};
use std::io::{self, IsTerminal, Write, stdout};
use std::time::Duration;
use tokio::time::{Instant, sleep, sleep_until, timeout_at};
use view::State;

const HELP: &str = include_str!("top.txt");
/// how long --once waits for every VM's next report, at most
const ONCE_WAIT: Duration = Duration::from_secs(20);
/// how long the rest of a key's escape sequence may take, as in Node
const ESCAPE_WAIT: Duration = Duration::from_millis(500);
const OPTIONS: &[Opt] = &[
    text("interval"),
    text("region"),
    flag("once"),
    flag("json"),
    flag("help").short('h'),
];

struct Stats {
    account: String,
    at: f64,
    vms: Vec<Map<String, Value>>,
}

/// the running VMs and what they use, again and again
pub async fn top(args: &[String]) -> Result<i32> {
    let parsed = parse(args, OPTIONS, true).map_err(Error::failed)?;
    let values = parsed.values;
    if values.has("help") {
        print(HELP);
        return Ok(0);
    }
    if !parsed.positionals.is_empty() {
        return Err(Error::failed("top takes no positional arguments"));
    }
    let interval = values.text("interval").map_or(2.0, js_number);
    if !(2.0..=3600.0).contains(&interval) {
        return Err(Error::failed("--interval takes seconds from 2 to 3600"));
    }
    let interval = Duration::from_secs_f64(interval);
    let as_json = values.has("json");
    let api = Api::new(&config::load()?);
    let mut state = State::new(values.text("region"), now_ms() as f64);
    let signals = Signals::listen();
    if is_terminal() && !values.has("once") && !as_json {
        watch(&api, &mut state, interval, signals).await
    } else {
        once(&api, &mut state, interval, signals, as_json).await
    }
}

async fn stats(api: &Api) -> Result<Stats> {
    let mut answer: Value = api
        .request("sandbox stats", Method::GET, "/v1/sandboxes?stats=1")
        .timeout(SHORT)
        .json()
        .await?;
    let vms = answer.get_mut("sandboxes").map(Value::take);
    let (Some(account), Some(Value::Array(vms))) = (answer["account"].as_str(), vms) else {
        let message =
            "sandbox stats: this server does not support top; use kyora cloud with stats enabled";
        return Err(ApiError::new(message, 0, None).into());
    };
    Ok(Stats {
        account: account.to_owned(),
        at: answer["at"].as_f64().unwrap_or(now_ms() as f64),
        vms: vms
            .into_iter()
            .filter_map(|vm| match vm {
                Value::Object(vm) => Some(vm),
                _ => None,
            })
            .collect(),
    })
}

impl State {
    fn take(&mut self, stats: Stats) {
        self.update(&stats.account, stats.at, stats.vms);
    }

    /// a terminal that is gone ends top as the end of its input does: with 0
    fn draw(&mut self) -> Result<(), i32> {
        self.select_a_shown_row();
        self.now = now_ms() as f64;
        let (width, height) = size();
        let color = std::env::var_os("NO_COLOR").is_none();
        let screen = self.render(width.into(), height.into(), true, color);
        show(&format!("\x1b[H\x1b[2J{screen}")).map_err(|_| 0)
    }

    fn press(&mut self, key: Key) {
        if self.editing {
            match key {
                Key::Enter => self.editing = false,
                Key::Escape => {
                    self.editing = false;
                    self.filter.clear();
                }
                Key::Backspace => {
                    self.filter.pop();
                    self.selected = None;
                }
                Key::Char(typed) => {
                    if self.filter.len() < 64 {
                        self.filter.push(typed);
                    }
                    self.selected = None;
                }
                _ => {}
            }
            return;
        }
        match key {
            Key::Up | Key::Down | Key::Enter => {
                let rows = self.visible();
                let at = rows.iter().position(|row| self.is_selected(row));
                let at = at.unwrap_or_default();
                let to = match key {
                    Key::Up => at.saturating_sub(1),
                    Key::Down => (at + 1).min(rows.len().saturating_sub(1)),
                    _ => at,
                };
                self.selected = rows.get(to).map(|row| row.id().to_owned());
                self.detail ^= key == Key::Enter;
            }
            Key::Char('/') => self.editing = true,
            Key::Char('s') => self.sort = self.sort.next(),
            Key::Char('r') => {
                let regions: BTreeSet<&str> = self
                    .rows
                    .iter()
                    .map(view::Row::region)
                    .filter(|region| !region.is_empty())
                    .collect();
                // every region comes first, and again after the last one
                let regions: Vec<Option<&str>> = [None]
                    .into_iter()
                    .chain(regions.into_iter().map(Some))
                    .collect();
                let at = regions
                    .iter()
                    .position(|region| *region == self.region.as_deref());
                let next = at.map_or(0, |at| (at + 1) % regions.len());
                self.region = regions[next].map(str::to_owned);
                self.selected = None;
            }
            _ => {}
        }
    }
}

fn show(text: &str) -> io::Result<()> {
    let mut out = stdout().lock();
    out.write_all(text.as_bytes())?;
    out.flush()
}

/// macOS leaves a mark on the terminal's modes when raw mode ends, until someone asks whether input is waiting
#[cfg(unix)]
fn ask_for_input() {
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    let stdin = io::stdin();
    let at_once = Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let _ = poll(&mut [PollFd::new(&stdin, PollFlags::IN)], Some(&at_once));
}

/// the terminal's other screen, without a cursor, until this is dropped
struct Screen;

impl Screen {
    fn enter() -> Self {
        let _ = show("\x1b[?1049h\x1b[?25l");
        Self
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = show("\x1b[0m\x1b[?25h\x1b[?1049l");
        // last: a Ctrl-Z typed meanwhile takes effect here
        #[cfg(unix)]
        ask_for_input();
    }
}

async fn watch(api: &Api, state: &mut State, interval: Duration, signals: Signals) -> Result<i32> {
    // dropped after the raw mode: the last thing written is the way back to the first screen
    let _screen = Screen::enter();
    let mut keyboard = Keyboard {
        raw: Raw::enter(signals)?,
        keys: Keys::default(),
    };
    let mut left = state.draw();
    while left.is_ok() {
        match keyboard.during(stats(api), state).await {
            Ok(answer) => state.take(answer?),
            Err(code) => return Ok(code),
        }
        left = state.draw();
        if left.is_ok() {
            left = keyboard.during(sleep(interval), state).await;
        }
    }
    Ok(left.err().unwrap_or_default())
}

struct Keyboard {
    raw: Raw,
    keys: Keys,
}

impl Keyboard {
    /// what `work` comes to, with keys answered meanwhile, or the exit code when it is time to leave
    async fn during<T>(
        &mut self,
        work: impl Future<Output = T>,
        state: &mut State,
    ) -> Result<T, i32> {
        let mut work = std::pin::pin!(work);
        loop {
            let late = self.keys.late;
            let waited = async {
                match late {
                    Some(late) => sleep_until(late).await,
                    None => std::future::pending().await,
                }
            };
            let pressed = tokio::select! {
                done = &mut work => return Ok(done),
                input = self.raw.next() => match input {
                    Input::Keys(typed, _) => self.keys.read(&typed),
                    Input::Resize => Vec::new(),
                    Input::Signal(code) => return Err(left_by(code)),
                },
                () = waited => self.keys.give_up(),
            };
            for key in pressed {
                if key == Key::Interrupt || key == Key::Char('q') && !state.editing {
                    return Err(0);
                }
                state.press(key);
            }
            state.draw()?;
        }
    }
}

/// SIGINT and SIGTERM are ways to leave top like any other
fn left_by(code: i32) -> i32 {
    if matches!(code, 130 | 143) { 0 } else { code }
}

/// two reports of every VM, or what there is when the time is up
async fn once(
    api: &Api,
    state: &mut State,
    interval: Duration,
    mut signals: Signals,
    as_json: bool,
) -> Result<i32> {
    let sampled = async {
        state.take(stats(api).await?);
        let first: HashMap<String, f64> = state
            .rows
            .iter()
            .filter_map(|row| Some((row.id().to_owned(), row.sampled_at()?)))
            .collect();
        let deadline = Instant::now() + interval.max(ONCE_WAIT);
        while Instant::now() < deadline {
            sleep_until(deadline.min(Instant::now() + interval)).await;
            // a request still open at the deadline is dropped: what came before it is shown
            let Ok(answer) = timeout_at(deadline, stats(api)).await else {
                break;
            };
            state.take(answer?);
            let is_old = |row: &view::Row| {
                let before = first.get(row.id());
                row.sampled_at()
                    .zip(before)
                    .is_some_and(|(at, before)| at <= *before)
            };
            if !state.rows.iter().any(is_old) {
                break;
            }
        }
        Ok::<_, Error>(())
    };
    let stopped = async {
        loop {
            if let Input::Signal(code) = signals.next().await {
                return left_by(code);
            }
        }
    };
    tokio::select! {
        done = sampled => done?,
        code = stopped => return Ok(code),
    }
    if as_json {
        let rows: Vec<Value> = state.visible().into_iter().map(view::Row::json).collect();
        print_json(&rows);
    } else {
        let width = Some(stdout())
            .filter(IsTerminal::is_terminal)
            .and_then(|_| crossterm::terminal::size().ok())
            .map(|(columns, _)| columns)
            .filter(|columns| *columns > 0)
            .unwrap_or(160);
        println(state.render(width.into(), state.rows.len() + 3, false, false));
    }
    Ok(0)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Key {
    Up,
    Down,
    Enter,
    Escape,
    Backspace,
    Interrupt,
    Char(char),
}

/// typed bytes as keys, as Node's readline reads them
#[derive(Default)]
struct Keys {
    held: Vec<u8>,
    /// when what is held counts as all there is
    late: Option<Instant>,
}

impl Keys {
    fn read(&mut self, typed: &[u8]) -> Vec<Key> {
        self.held.extend(typed);
        let mut keys = Vec::new();
        while let Some((key, length)) = first_key(&self.held) {
            self.held.drain(..length);
            keys.extend(key);
        }
        self.late = (!self.held.is_empty()).then(|| Instant::now() + ESCAPE_WAIT);
        keys
    }

    fn give_up(&mut self) -> Vec<Key> {
        self.late = None;
        let held = std::mem::take(&mut self.held);
        let only_escape = held.iter().all(|byte| *byte == 0x1b);
        only_escape.then_some(Key::Escape).into_iter().collect()
    }
}

/// the key `typed` starts with, if top knows it, and its length; None while the rest of it may still come
fn first_key(typed: &[u8]) -> Option<(Option<Key>, usize)> {
    let escapes = typed
        .iter()
        .take(2)
        .take_while(|byte| **byte == 0x1b)
        .count();
    let first = *typed.get(escapes)?;
    if escapes == 0 || !matches!(first, b'[' | b'O') {
        let key = match first {
            b'\r' => Some(Key::Enter),
            0x08 | 0x7f => Some(Key::Backspace),
            0x03 => Some(Key::Interrupt),
            0x1b => Some(Key::Escape),
            0x20..=0x7e if escapes == 0 => Some(Key::Char(first.into())),
            _ => None,
        };
        return Some((key, escapes + 1));
    }
    let rest = &typed[escapes + 1..];
    let double = usize::from(first == b'[' && rest.first() == Some(&b'['));
    let numbers = rest[double..]
        .iter()
        .take_while(|byte| matches!(byte, b'0'..=b'9' | b';'))
        .count();
    let key = match rest.get(double + numbers)? {
        b'A' | b'a' if double == 0 => Some(Key::Up),
        b'B' | b'b' if double == 0 => Some(Key::Down),
        _ => None,
    };
    Some((key, escapes + 1 + double + numbers + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_read_as_node_reads_them() {
        let mut keys = Keys::default();
        assert_eq!(
            keys.read(b"a\r\x7f"),
            [Key::Char('a'), Key::Enter, Key::Backspace]
        );
        assert_eq!(
            keys.read(b"\x1b[A\x1bOB\x1b[1;5A"),
            [Key::Up, Key::Down, Key::Up]
        );
        assert_eq!(keys.read(b"\x1bq\x1b[3~\x1b[[A\n\xc3\xa9"), []);
        assert_eq!(keys.read(b"\x1b["), []);
        assert!(keys.late.is_some());
        assert_eq!(keys.read(b"B"), [Key::Down]);
        assert!(keys.late.is_none());
        assert_eq!(keys.read(b"\x1b"), []);
        assert_eq!(keys.give_up(), [Key::Escape]);
        assert_eq!(keys.read(b"\x1b[1"), []);
        assert_eq!(keys.give_up(), []);
        assert_eq!(keys.read(b"\x03"), [Key::Interrupt]);
    }
}
