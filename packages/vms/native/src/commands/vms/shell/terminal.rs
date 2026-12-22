use crate::core::output::{Result, note};
use std::io::{self, IsTerminal, Write, stdin, stdout};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio_util::bytes::Bytes;

/// the most columns and rows a server takes
const MAX_SIZE: u16 = 1000;
/// as many keys as one message takes up
const KEYS: usize = 32 * 1024;
/// small chunks are written together up to this: more, and the server waits for an ack with its window full
const WRITE: usize = 32 * 1024;

pub fn is_terminal() -> bool {
    stdin().is_terminal() && stdout().is_terminal()
}

/// columns and rows, as much of them as a server takes
pub fn size() -> (u16, u16) {
    let (cols, rows) = crossterm::terminal::size().unwrap_or_default();
    let within = |given: u16, otherwise| if given == 0 { otherwise } else { given }.min(MAX_SIZE);
    (within(cols, 80), within(rows, 24))
}

/// a line of kyora's own on stderr, whatever mode the terminal is in
pub fn status(text: &str) {
    let _ = write!(io::stderr(), "\r\n");
    note(format_args!("{text}\r"));
}

pub enum Input {
    Keys(Vec<u8>),
    Resize,
    /// a signal from outside, as the exit code it asks for: in raw mode the keys send none
    Signal(i32),
}

/// This terminal in raw mode, with what is typed. Dropped, its modes are what they were.
pub struct Raw {
    keys: UnboundedReceiver<Vec<u8>>,
    signals: Signals,
    _modes: Modes,
    #[cfg(unix)]
    _reading: std::os::unix::net::UnixStream,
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
            Some(keys) = self.keys.recv() => Input::Keys(keys),
        }
    }
}

/// reads until the other end of `stopped` is dropped: a read still waiting would take the next line typed
#[cfg(unix)]
fn read_keys(keys: &UnboundedSender<Vec<u8>>, stopped: &std::os::unix::net::UnixStream) {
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
            Ok(read) if read > 0 && keys.send(buffer[..read].to_vec()).is_ok() => {}
            _ => return,
        }
    }
}

#[cfg(windows)]
fn read_keys(keys: &UnboundedSender<Vec<u8>>) {
    use std::io::Read;
    let mut buffer = vec![0; KEYS];
    loop {
        let typed = match stdin().read(&mut buffer) {
            // a console has no end of input: the standard library takes Ctrl-Z for one
            Ok(0) => vec![0x1a],
            Ok(read) => buffer[..read].to_vec(),
            Err(_) => return,
        };
        if keys.send(typed).is_err() {
            return;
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
        let _ = crossterm::terminal::disable_raw_mode();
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
        const VIRTUAL_TERMINAL_OUTPUT: u32 = 0x4;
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
                VIRTUAL_TERMINAL_OUTPUT | NO_AUTO_RETURN,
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

/// Output on its way to the terminal, written beside everything else: a terminal that takes it slowly holds up no key.
pub struct Screen {
    waiting: UnboundedSender<(Bytes, u64)>,
    written: UnboundedReceiver<(usize, u64)>,
    queued: usize,
}

impl Screen {
    pub fn new() -> Self {
        let (waiting, mut chunks) = unbounded_channel::<(Bytes, u64)>();
        let (done, written) = unbounded_channel();
        tokio::spawn(async move {
            let mut stdout = tokio::io::stdout();
            let mut batch = Vec::new();
            while let Some((bytes, mut counted)) = chunks.recv().await {
                let mut merged = 1;
                batch.clear();
                batch.extend_from_slice(&bytes);
                while batch.len() < WRITE
                    && let Ok((bytes, more)) = chunks.try_recv()
                {
                    batch.extend_from_slice(&bytes);
                    counted += more;
                    merged += 1;
                }
                // a terminal that is gone takes nothing, and the session goes on
                let _ = stdout.write_all(&batch).await;
                let _ = stdout.flush().await;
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

    /// `counted` is what [`Screen::written`] says once this is out
    pub fn show(&mut self, bytes: impl Into<Bytes>, counted: u64) {
        if self.waiting.send((bytes.into(), counted)).is_ok() {
            self.queued += 1;
        }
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
