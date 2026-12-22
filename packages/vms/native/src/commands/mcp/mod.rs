//! `kyora mcp`: the CLI as a Model Context Protocol server on stdio

mod account;
mod deploys;
mod domains;
mod files;
mod machines;
mod pages;
mod schema;
mod server;
mod storage;
mod tail;
mod tools;

use crate::core::output::{self, Error, Result, note, print};
use crate::core::update::VERSION;
use futures::StreamExt;
use futures::stream::FuturesUnordered;
use server::{Answer, GONE, Server};
use std::io::{Write, stdout};
use std::sync::mpsc::{Sender, channel};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader, stdin};
use tokio::sync::oneshot;
use tokio::time::{Instant, timeout, timeout_at};

const HELP: &str = include_str!("help.txt");

/// the most a shutdown waits for calls to clean up after themselves, such as destroying their VMs
const SHUTDOWN: Duration = Duration::from_secs(30);
/// the same while a create is unanswered: longer than its own timeout, so that the VM it makes is destroyed
const SHUTDOWN_CREATING: Duration = Duration::from_secs(150);
/// how long the last answers may take to be read
const LAST_ANSWERS: Duration = Duration::from_secs(5);

pub async fn main(args: &[String]) -> Result<i32> {
    match args.first().map(String::as_str) {
        None => serve().await,
        Some("--help" | "-h") => {
            print(HELP);
            Ok(0)
        }
        Some(_) => Err(Error::usage("kyora", "kyora mcp takes no arguments")),
    }
}

/// The only writer of stdout. It has a thread of its own, so that a client that is slow to read holds up no call; the receiver hears when
/// everything is written.
fn writer() -> (Sender<String>, oneshot::Receiver<()>) {
    let (frames, waiting) = channel::<String>();
    let (done, written) = oneshot::channel();
    std::thread::spawn(move || {
        for frame in waiting {
            let mut stdout = stdout().lock();
            let _ = stdout
                .write_all(format!("{frame}\n").as_bytes())
                .and_then(|()| stdout.flush());
        }
        let _ = done.send(());
    });
    (frames, written)
}

#[cfg(unix)]
async fn signalled() {
    use tokio::signal::unix::{SignalKind, signal};
    let wait = |kind| async move {
        match signal(kind) {
            Ok(mut signal) => signal.recv().await,
            Err(_) => std::future::pending().await,
        }
    };
    tokio::select! {
        _ = wait(SignalKind::terminate()) => {}
        _ = wait(SignalKind::interrupt()) => {}
    }
}

#[cfg(windows)]
async fn signalled() {
    if tokio::signal::ctrl_c().await.is_err() {
        std::future::pending().await
    }
}

/// serves until the client closes stdin, or SIGTERM or SIGINT; then cancels the calls still running and lets them clean up
async fn serve() -> Result<i32> {
    output::reserve_stdout();
    let (frames, written) = writer();
    let send = |frame: Option<String>| {
        if let Some(frame) = frame {
            let _ = frames.send(frame);
        }
    };
    let server = Server::default();
    let mut calls = FuturesUnordered::new();
    let mut signalled = std::pin::pin!(signalled());
    let mut input = BufReader::new(stdin());
    let mut line = Vec::new();
    note(format_args!("kyora {VERSION}: MCP server on stdio"));
    let mut is_first = true;
    let mut is_open = true;
    while is_open {
        tokio::select! {
            // what the client already sent comes first: it may cancel a call before that call does anything
            biased;
            () = &mut signalled => break,
            read = input.read_until(b'\n', &mut line) => {
                if read.is_err() {
                    break;
                }
                is_open = line.ends_with(b"\n");
                let mut text = String::from_utf8_lossy(&line);
                if is_first && let Some(rest) = text.strip_prefix('\u{feff}') {
                    text = rest.to_owned().into();
                }
                match server.line(&text) {
                    Answer::Now(frame) => send(frame),
                    Answer::Later(call) => calls.push(call),
                }
                is_first = false;
                line.clear();
            }
            Some(frame) = calls.next() => send(frame),
        }
    }
    let is_creating = machines::creates_in_flight() > 0;
    let wait = if is_creating {
        SHUTDOWN_CREATING
    } else {
        SHUTDOWN
    };
    let deadline = Instant::now() + wait;
    server.cancel_all(GONE);
    while let Ok(Some(frame)) = timeout_at(deadline, calls.next()).await {
        send(frame);
    }
    drop(frames);
    let _ = timeout(LAST_ANSWERS, written).await;
    output::flush_stderr();
    Ok(0)
}
