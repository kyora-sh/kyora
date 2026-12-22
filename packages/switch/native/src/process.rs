use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub struct Output {
    /// -1 when the program could not start, or ran past its time
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

fn collect(stream: Option<impl Read + Send + 'static>) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut stream) = stream {
            let _ = stream.read_to_end(&mut bytes);
        }
        String::from_utf8_lossy(&bytes).into_owned()
    })
}

/// runs a program found on PATH to its end
pub fn run(command: &[&str], stdin: Option<&str>, timeout: Option<Duration>) -> Output {
    let failed = |stdout: String, stderr: String| Output {
        code: -1,
        stdout,
        stderr,
    };
    let spawned = Command::new(command[0])
        .args(&command[1..])
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => return failed(String::new(), error.to_string()),
    };
    let stdout = collect(child.stdout.take());
    let stderr = collect(child.stderr.take());
    // on its own thread, so a program that never reads can't hold this one past the timeout
    let fed = child.stdin.take().zip(stdin).map(|(mut pipe, text)| {
        let text = text.to_owned();
        thread::spawn(move || pipe.write_all(text.as_bytes()))
    });
    let status = match timeout {
        None => child.wait().ok(),
        Some(timeout) => {
            let end = Instant::now() + timeout;
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => break Some(status),
                    Ok(None) if Instant::now() < end => thread::sleep(Duration::from_millis(10)),
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                }
            }
        }
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    let fed = fed.map_or(Ok(()), |fed| fed.join().unwrap_or(Ok(())));
    match (status.and_then(|status| status.code()), fed) {
        (Some(0), Err(error)) if stderr.is_empty() => failed(stdout, error.to_string()),
        (Some(0), Err(_)) => failed(stdout, stderr),
        (Some(code), _) => Output {
            code,
            stdout,
            stderr,
        },
        (None, _) => failed(stdout, stderr),
    }
}

/// whether a process may still run; one this user may not signal does
#[cfg(unix)]
pub fn alive(pid: i32) -> bool {
    let signal = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None);
    signal != Err(nix::errno::Errno::ESRCH)
}

#[cfg(windows)]
pub fn alive(pid: i32) -> bool {
    let filter = format!("PID eq {pid}");
    let listed = run(&["tasklist", "/NH", "/FI", &filter], None, None);
    listed.code != 0 || listed.stdout.contains(&pid.to_string())
}
