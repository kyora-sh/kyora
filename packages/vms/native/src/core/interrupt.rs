use super::output::note;
use std::sync::Arc;
use std::sync::atomic::{AtomicI32, Ordering};
use tokio_util::sync::CancellationToken;

/// The first Ctrl-C (or SIGTERM, or SIGHUP) cancels what is in flight and lets the caller clean up; a second one exits on the spot.
pub struct Interrupt {
    token: CancellationToken,
    code: Arc<AtomicI32>,
    listener: tokio::task::JoinHandle<()>,
}

impl Interrupt {
    pub fn new() -> Self {
        Self::doing("stopping the remote command and cleaning up")
    }

    pub fn doing(doing: &'static str) -> Self {
        let token = CancellationToken::new();
        let code = Arc::new(AtomicI32::new(0));
        let mut signals = Signals::listen();
        let listener = tokio::spawn({
            let (token, code) = (token.clone(), code.clone());
            async move {
                loop {
                    let (name, number) = signals.next().await;
                    let earlier = code.load(Ordering::Relaxed);
                    if earlier != 0 {
                        note(format_args!("{name} again: exiting without cleanup"));
                        super::exit::exit(earlier);
                    }
                    code.store(128 + number, Ordering::Relaxed);
                    note(format_args!("{name}: {doing} (send it again to exit now)"));
                    token.cancel();
                }
            }
        });
        Self {
            token,
            code,
            listener,
        }
    }

    /// As long as the result is kept, a signal that no `Interrupt` answers does nothing. It never does on Unix once there was one;
    /// on Windows it would end the process.
    pub fn hold() -> impl Sized {
        Signals::listen()
    }

    pub fn token(&self) -> &CancellationToken {
        &self.token
    }

    /// the exit code of a call that was interrupted: 128 and the signal
    pub fn code(&self) -> Option<i32> {
        Some(self.code.load(Ordering::Relaxed)).filter(|code| *code != 0)
    }
}

impl Drop for Interrupt {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

#[cfg(unix)]
struct Signals {
    interrupt: Option<tokio::signal::unix::Signal>,
    terminate: Option<tokio::signal::unix::Signal>,
    hangup: Option<tokio::signal::unix::Signal>,
}

#[cfg(unix)]
impl Signals {
    fn listen() -> Self {
        use tokio::signal::unix::{SignalKind, signal};
        Self {
            interrupt: signal(SignalKind::interrupt()).ok(),
            terminate: signal(SignalKind::terminate()).ok(),
            hangup: (!hangup_ignored())
                .then(|| signal(SignalKind::hangup()).ok())
                .flatten(),
        }
    }

    async fn next(&mut self) -> (&'static str, i32) {
        async fn wait(signal: &mut Option<tokio::signal::unix::Signal>) {
            let Some(signal) = signal else {
                return std::future::pending().await;
            };
            if signal.recv().await.is_none() {
                std::future::pending().await
            }
        }
        tokio::select! {
            () = wait(&mut self.interrupt) => ("SIGINT", 2),
            () = wait(&mut self.terminate) => ("SIGTERM", 15),
            () = wait(&mut self.hangup) => ("SIGHUP", 1),
        }
    }
}

/// whether `nohup` started us: asked once, before a listener of ours replaces the disposition it left
#[cfg(unix)]
#[allow(unsafe_code)]
pub fn hangup_ignored() -> bool {
    static IGNORED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *IGNORED.get_or_init(|| {
        let mut action = std::mem::MaybeUninit::<libc::sigaction>::zeroed();
        // SAFETY: a null new action only reads the current one into `action`
        unsafe {
            libc::sigaction(libc::SIGHUP, std::ptr::null(), action.as_mut_ptr()) == 0
                && action.assume_init().sa_sigaction == libc::SIG_IGN
        }
    })
}

#[cfg(windows)]
struct Signals(Option<tokio::signal::windows::CtrlC>);

#[cfg(windows)]
impl Signals {
    fn listen() -> Self {
        Self(tokio::signal::windows::ctrl_c().ok())
    }

    async fn next(&mut self) -> (&'static str, i32) {
        if let Some(signal) = &mut self.0
            && signal.recv().await.is_some()
        {
            return ("SIGINT", 2);
        }
        std::future::pending().await
    }
}
