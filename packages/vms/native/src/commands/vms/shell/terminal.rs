use crate::core::output::{Result, note_prefix};
use std::io::{self, IsTerminal, stdin, stdout};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::time::Instant;
use tokio_util::bytes::Bytes;

/// the most columns and rows a server takes
const MAX_SIZE: u16 = 1000;
/// as many keys as one message takes up
const KEYS: usize = 32 * 1024;
/// small chunks are written together up to this: more, and the server waits for an ack with its window full
const WRITE: u64 = 32 * 1024;

pub fn is_terminal() -> bool {
    stdin().is_terminal() && stdout().is_terminal()
}

/// columns and rows, as much of them as a server takes
pub fn size() -> (u16, u16) {
    let (cols, rows) = crossterm::terminal::size().unwrap_or_default();
    let within = |given: u16, otherwise| if given == 0 { otherwise } else { given }.min(MAX_SIZE);
    (within(cols, 80), within(rows, 24))
}

/// a line of kyora's own, whatever mode the terminal is in
pub fn line(text: &str) -> String {
    format!("\r\n{} {text}\r\n", note_prefix())
}

pub enum Input {
    /// what was typed, and when it was read
    Keys(Vec<u8>, Instant),
    Resize,
    /// a signal from outside, as the exit code it asks for: in raw mode the keys send none
    Signal(i32),
}

/// This terminal in raw mode, with what is typed. Dropped, its modes are what they were, and a Ctrl-Z typed late takes
/// effect: whatever else is to be put back comes before.
pub struct Raw {
    /// dropped first: what is typed once the modes are back is the next program's
    #[cfg(unix)]
    _reading: std::os::unix::net::UnixStream,
    _modes: Modes,
    keys: UnboundedReceiver<Input>,
    signals: Signals,
}

impl Raw {
    pub fn enter(signals: Signals) -> Result<Self> {
        let (typed, keys) = unbounded_channel();
        #[cfg(unix)]
        let (_reading, stopped) = std::os::unix::net::UnixStream::pair()?;
        let raw = Self {
            keys,
            signals,
            _modes: Modes::raw()?,
            #[cfg(unix)]
            _reading,
        };
        std::thread::Builder::new().spawn(move || {
            read_keys(
                &typed,
                #[cfg(unix)]
                &stopped,
            );
        })?;
        Ok(raw)
    }

    pub async fn next(&mut self) -> Input {
        tokio::select! {
            input = self.signals.next() => input,
            Some(keys) = self.keys.recv() => keys,
        }
    }
}

/// reads until the other end of `stopped` is dropped: a read still waiting would take the next line typed
#[cfg(unix)]
fn read_keys(keys: &UnboundedSender<Input>, stopped: &std::os::unix::net::UnixStream) {
    use rustix::event::{PollFd, PollFlags, poll};
    use rustix::io::Errno;
    let stdin = stdin();
    let mut buffer = vec![0; KEYS];
    loop {
        let mut ready = [
            PollFd::new(&stdin, PollFlags::IN),
            PollFd::new(stopped, PollFlags::IN),
        ];
        match poll(&mut ready, None) {
            Err(Errno::INTR) => continue,
            Ok(_) if ready[1].revents().is_empty() => {}
            _ => return,
        }
        match rustix::io::read(&stdin, &mut buffer) {
            Err(Errno::INTR | Errno::AGAIN) => {}
            Ok(read)
                if read > 0
                    && keys
                        .send(Input::Keys(buffer[..read].to_vec(), Instant::now()))
                        .is_ok() => {}
            _ => return,
        }
    }
}

/// reads the console's own events: its text would lose a Ctrl-Z, and half of an emoji
#[cfg(windows)]
fn read_keys(keys: &UnboundedSender<Input>) {
    use crossterm_winapi::{Console, Handle, InputRecord};
    const ALT: u16 = 0x12;
    const SPACE: u16 = 0x20;
    let Ok(console) = Handle::current_in_handle().map(Console::from) else {
        return;
    };
    let mut units: Vec<u16> = Vec::new();
    while let Ok(event) = console.read_single_input_event() {
        if let InputRecord::KeyEvent(key) = event {
            // a key without a character has 0, and so has Ctrl-Space; a character typed by its number comes as Alt goes up
            let typed = match key.u_char {
                0 => key.key_down && matches!(key.virtual_key_code, 0 | SPACE),
                _ => key.key_down || key.virtual_key_code == ALT,
            };
            if typed {
                let times = key.repeat_count.max(1);
                units.extend(std::iter::repeat_n(key.u_char, times.into()));
            }
        }
        // a paste goes up in as few messages as it can
        let more = console.number_of_console_input_events().unwrap_or(0) > 0;
        if more && units.len() < KEYS {
            continue;
        }
        // half a character waits for its other half
        let half = units.pop_if(|unit| (0xd800..0xdc00).contains(unit));
        let text = String::from_utf16_lossy(&units);
        units.clear();
        units.extend(half);
        for part in text.as_bytes().chunks(KEYS) {
            if keys
                .send(Input::Keys(part.to_vec(), Instant::now()))
                .is_err()
            {
                return;
            }
        }
    }
}

#[cfg(unix)]
struct Modes;

#[cfg(unix)]
impl Modes {
    fn raw() -> io::Result<Self> {
        crossterm::terminal::enable_raw_mode()?;
        Ok(Self)
    }
}

#[cfg(unix)]
impl Drop for Modes {
    fn drop(&mut self) {
        use rustix::event::{PollFd, PollFlags, Timespec, poll};
        let _ = crossterm::terminal::disable_raw_mode();
        // macOS leaves a mark on the modes here, until someone asks whether input is waiting
        let at_once = Timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let _ = poll(&mut [PollFd::new(&stdin(), PollFlags::IN)], Some(&at_once));
    }
}

/// each console handle with the mode it had
#[cfg(windows)]
struct Modes(Vec<(crossterm_winapi::ConsoleMode, u32)>);

#[cfg(windows)]
impl Modes {
    /// no line editing, echo or signals from keys, and escape sequences both ways
    fn raw() -> io::Result<Self> {
        use crossterm_winapi::{ConsoleMode, Handle};
        const PROCESSED_LINE_ECHO: u32 = 0x1 | 0x2 | 0x4;
        const VIRTUAL_TERMINAL_INPUT: u32 = 0x200;
        const PROCESSED_TERMINAL_OUTPUT: u32 = 0x1 | 0x4;
        const NO_AUTO_RETURN: u32 = 0x8;
        let mut modes = Self(Vec::new());
        for (handle, off, on) in [
            (
                Handle::current_in_handle()?,
                PROCESSED_LINE_ECHO,
                VIRTUAL_TERMINAL_INPUT,
            ),
            (
                Handle::current_out_handle()?,
                0,
                PROCESSED_TERMINAL_OUTPUT | NO_AUTO_RETURN,
            ),
        ] {
            let console = ConsoleMode::from(handle);
            let before = console.mode()?;
            console.set_mode(before & !off | on)?;
            modes.0.push((console, before));
        }
        Ok(modes)
    }
}

#[cfg(windows)]
impl Drop for Modes {
    fn drop(&mut self) {
        for (console, before) in &self.0 {
            let _ = console.set_mode(*before);
        }
    }
}

/// what comes from outside: the signals that let go of a session, and a new size
#[cfg(unix)]
pub struct Signals(Vec<(tokio::signal::unix::Signal, i32)>);

#[cfg(unix)]
impl Signals {
    pub fn listen() -> Self {
        use tokio::signal::unix::{SignalKind, signal};
        let kinds = [
            SignalKind::window_change(),
            SignalKind::interrupt(),
            SignalKind::terminate(),
            SignalKind::quit(),
            SignalKind::hangup(),
        ];
        Self(
            kinds
                .into_iter()
                .filter(|kind| {
                    *kind != SignalKind::hangup() || !crate::core::interrupt::hangup_ignored()
                })
                .filter_map(|kind| Some((signal(kind).ok()?, kind.as_raw_value())))
                .collect(),
        )
    }

    pub async fn next(&mut self) -> Input {
        std::future::poll_fn(|context| {
            for (signal, number) in &mut self.0 {
                if signal.poll_recv(context).is_ready() {
                    return std::task::Poll::Ready(if *number == libc::SIGWINCH {
                        Input::Resize
                    } else {
                        Input::Signal(128 + *number)
                    });
                }
            }
            std::task::Poll::Pending
        })
        .await
    }
}

/// a console says nothing of its size, so that is looked at now and then
#[cfg(windows)]
pub struct Signals {
    interrupt: Option<tokio::signal::windows::CtrlC>,
    ctrl_break: Option<tokio::signal::windows::CtrlBreak>,
    close: Option<tokio::signal::windows::CtrlClose>,
    look: tokio::time::Interval,
    size: (u16, u16),
}

#[cfg(windows)]
impl Signals {
    pub fn listen() -> Self {
        use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close};
        Self {
            interrupt: ctrl_c().ok(),
            ctrl_break: ctrl_break().ok(),
            close: ctrl_close().ok(),
            look: tokio::time::interval(std::time::Duration::from_millis(500)),
            size: size(),
        }
    }

    pub async fn next(&mut self) -> Input {
        loop {
            tokio::select! {
                Some(()) = async { self.interrupt.as_mut()?.recv().await } => return Input::Signal(130),
                // SIGBREAK, which is 21 on Windows
                Some(()) = async { self.ctrl_break.as_mut()?.recv().await } => return Input::Signal(149),
                Some(()) = async { self.close.as_mut()?.recv().await } => return Input::Signal(129),
                _ = self.look.tick() => {
                    let before = std::mem::replace(&mut self.size, size());
                    if self.size != before {
                        return Input::Resize;
                    }
                }
            }
        }
    }
}

/// A Windows console takes only UTF-8: other bytes are shown as a �, and a character cut in two waits in `cut` for the rest of it.
#[cfg(any(windows, test))]
fn console_text(bytes: &[u8], cut: &mut Vec<u8>) -> String {
    cut.extend_from_slice(bytes);
    let bytes = std::mem::take(cut);
    let mut text = String::with_capacity(bytes.len());
    let mut chunks = bytes.utf8_chunks().peekable();
    while let Some(chunk) = chunks.next() {
        text.push_str(chunk.valid());
        let other = chunk.invalid();
        let unfinished = chunks.peek().is_none()
            && std::str::from_utf8(other).is_err_and(|error| error.error_len().is_none());
        if unfinished {
            cut.extend_from_slice(other);
        } else if !other.is_empty() {
            text.push(char::REPLACEMENT_CHARACTER);
        }
    }
    text
}

/// Everything on its way to the terminal, in order and beside all else: one that takes it slowly, or not at all, holds up no key.
pub struct Screen {
    waiting: UnboundedSender<Chunk>,
    written: UnboundedReceiver<(usize, u64)>,
    queued: usize,
}

struct Chunk {
    bytes: Bytes,
    /// what [`Screen::written`] says once this is out
    counted: u64,
    /// a line of kyora's own, on stderr
    own: bool,
}

impl Screen {
    pub fn new() -> Self {
        let (waiting, mut chunks) = unbounded_channel::<Chunk>();
        let (done, written) = unbounded_channel();
        tokio::spawn(async move {
            let (mut stdout, mut stderr) = (tokio::io::stdout(), tokio::io::stderr());
            let mut batch = Vec::new();
            #[cfg(windows)]
            let mut cut = Vec::new();
            while let Some(mut chunk) = chunks.recv().await {
                let (mut merged, mut counted, mut own) = (1, 0, None);
                batch.clear();
                loop {
                    if chunk.own {
                        own = Some(chunk.bytes);
                        break;
                    }
                    batch.extend_from_slice(&chunk.bytes);
                    counted += chunk.counted;
                    if counted >= WRITE {
                        break;
                    }
                    let Ok(next) = chunks.try_recv() else {
                        break;
                    };
                    chunk = next;
                    merged += 1;
                }
                #[cfg(windows)]
                let batch = console_text(&batch, &mut cut);
                // a terminal that is gone takes nothing, and the session goes on
                let _ = stdout.write_all(batch.as_ref()).await;
                let _ = stdout.flush().await;
                if let Some(line) = own {
                    let _ = stderr.write_all(&line).await;
                    let _ = stderr.flush().await;
                }
                if done.send((merged, counted)).is_err() {
                    return;
                }
            }
        });
        Self {
            waiting,
            written,
            queued: 0,
        }
    }

    fn queue(&mut self, bytes: Bytes, counted: u64, own: bool) {
        let chunk = Chunk {
            bytes,
            counted,
            own,
        };
        if self.waiting.send(chunk).is_ok() {
            self.queued += 1;
        }
    }

    pub fn show(&mut self, bytes: impl Into<Bytes>, counted: u64) {
        self.queue(bytes.into(), counted, false);
    }

    pub fn say(&mut self, text: &str) {
        self.queue(line(text).into(), 0, true);
    }

    pub async fn written(&mut self) -> u64 {
        match self.written.recv().await {
            Some((chunks, counted)) => {
                self.queued -= chunks;
                counted
            }
            None => std::future::pending().await,
        }
    }

    pub fn is_behind(&self) -> bool {
        self.queued > 0
    }

    pub async fn flush(&mut self) {
        while self.is_behind() {
            self.written().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_console_gets_whole_characters() {
        let mut cut = Vec::new();
        for (bytes, text) in [
            (&b"plain"[..], "plain"),
            (b"a\xf0\x9f", "a"),
            (b"\x98", ""),
            (b"\x80b", "\u{1f600}b"),
            (b"\xffhello\n", "\u{fffd}hello\n"),
            (b"\xe2\x94", ""),
            (b"x", "\u{fffd}x"),
        ] {
            assert_eq!(console_text(bytes, &mut cut), text, "{bytes:?}");
        }
        assert!(cut.is_empty());
    }
}
