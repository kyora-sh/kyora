//! The end of a process and its forks. It runs with a proxy in its environment that nobody answers,
//! which must not be used.

use kyora_bindings::*;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

const PROXY: &str = "http://127.0.0.1:1";
const LONG: Duration = Duration::from_secs(10);

/// no channel: on macOS a thread that waited in one cannot do so again in a fork's child
#[derive(Default)]
struct Inbox {
    messages: Mutex<VecDeque<Message>>,
    came: Condvar,
}

impl Host for Inbox {
    fn post(&self, message: Message) {
        self.messages.lock().unwrap().push_back(message);
        self.came.notify_one();
    }
}

impl Inbox {
    fn next(&self) -> Message {
        let messages = self.messages.lock().unwrap();
        let empty = |messages: &mut VecDeque<_>| messages.is_empty();
        let (mut messages, _) = self.came.wait_timeout_while(messages, LONG, empty).unwrap();
        messages.pop_front().unwrap()
    }
}

type Seen = Arc<Mutex<Vec<String>>>;

/// answers what these tests ask for, and leaves commands, their cancels, streams and the second
/// create open
fn serve(mut socket: TcpStream, seen: &Seen) {
    let mut reader = BufReader::new(socket.try_clone().unwrap());
    let (mut target, mut size) = (String::new(), 0);
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or_default() == 0 || line == "\r\n" {
            break;
        }
        if let Some(length) = line.to_lowercase().strip_prefix("content-length:") {
            size = length.trim().parse().unwrap();
        }
        if target.is_empty() {
            target = line.rsplit_once(' ').unwrap().0.into();
        }
    }
    reader.read_exact(&mut vec![0; size]).unwrap();
    let creates = {
        let mut seen = seen.lock().unwrap();
        seen.push(target.clone());
        let creates = seen.iter().filter(|t| *t == "POST /v1/sandboxes");
        creates.count()
    };
    let answer = |body: &str, length: usize| {
        format!("HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: {length}\r\n\r\n{body}")
    };
    let answer = match target.as_str() {
        "POST /v1/sandboxes" if creates > 1 => String::new(),
        "POST /v1/sandboxes" | "GET /v1/sandboxes/s" => {
            answer(r#"{"id":"s","status":"starting"}"#, 30)
        }
        "POST /v1/sandboxes/s/exec" => {
            let started = r#"{"type":"started","id":"e","resumable":true}"#;
            answer(
                &format!("{started}\n{}\n", r#"{"type":"stdout","data":"a"}"#),
                9999,
            )
        }
        "GET /v1/storage/buckets/b/o/k" => answer("part", 9999),
        "POST /v1/sandboxes/s/execs/e/cancel" => String::new(),
        _ => answer("{}", 2),
    };
    socket.write_all(answer.as_bytes()).unwrap();
    if answer.is_empty() || answer.contains("9999") {
        let _ = reader.read_to_end(&mut Vec::new());
    }
}

fn server() -> (String, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Seen::default();
    let all = seen.clone();
    std::thread::spawn(move || {
        for socket in listener.incoming() {
            let seen = all.clone();
            std::thread::spawn(move || serve(socket.unwrap(), &seen));
        }
    });
    (url, seen)
}

fn connect(url: &str, shared: bool) -> Result<Session, Problem> {
    let config = json!({"baseUrl": url, "userAgent": "test", "timeoutMs": 20000, "retry": false, "shared": shared});
    Session::new(config.to_string().as_bytes(), None)
}

fn session(url: &str) -> Session {
    connect(url, false).unwrap()
}

fn start(session: &Session, method: &str, args: Value) -> (Call, Arc<Inbox>) {
    let messages = Arc::new(Inbox::default());
    let args = args.to_string().into();
    let call = session.start(method, args, Given::Nothing, messages.clone());
    (call.unwrap(), messages)
}

fn ended(messages: &Inbox) -> Result<Output, Problem> {
    match messages.next() {
        Message::Ended(ended) => ended,
        other => panic!("{other:?}"),
    }
}

/// a command that runs, and the question of its output, which nobody has answered
fn command(session: &Session) -> (Call, Arc<Inbox>, Reply) {
    let run = json!({"key": "k", "body": {"cmd": ["true"], "key": "k", "resumable": true}});
    let args = json!({"sandbox": "s", "run": run, "output": "taken"});
    let (call, messages) = start(session, "exec", args);
    match messages.next() {
        Message::Ask { reply, .. } => (call, messages, reply),
        other => panic!("{other:?}"),
    }
}

/// the first one, while the process has no threads of the crate yet
#[cfg(target_os = "linux")]
#[allow(unsafe_code)]
fn a_session_that_gets_no_thread_is_an_error_and_a_later_one_works() {
    let (url, _seen) = server();
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    assert_eq!(
        unsafe { libc::getrlimit(libc::RLIMIT_NPROC, &mut limit) },
        0
    );
    let none = libc::rlimit {
        rlim_cur: 0,
        ..limit
    };
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NPROC, &none) }, 0);
    let files = || std::fs::read_dir("/proc/self/fd").unwrap().count();
    let before = files();
    let refused =
        (0..50).all(|_| connect(&url, false).is_err_and(|error| error.kind() == "internal"));
    let after = files();
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NPROC, &limit) }, 0);
    assert!(refused);
    assert_eq!(after, before);

    let session = session(&url);
    let (_call, messages) = start(&session, "request", json!({"operation": "getMe"}));
    assert!(ended(&messages).is_ok());
}

/// root's threads have no limit
#[cfg(target_os = "linux")]
#[allow(unsafe_code)]
fn has_a_thread_limit() -> bool {
    unsafe { libc::getuid() != 0 }
}

fn an_exit_sends_nothing_for_calls_that_run() {
    let (url, seen) = server();
    let session = session(&url);
    let running = command(&session);
    let begun = Instant::now();
    exit(LONG);
    assert!(begun.elapsed() < LONG / 2);
    assert_eq!(*seen.lock().unwrap(), ["POST /v1/sandboxes/s/exec"]);

    // what an ended call has left behind is waited for
    let (_call, messages) = start(&session, "create", json!({"body": {}}));
    let sandbox = ended(&messages).unwrap();
    // also when it is dropped in a runtime of the package, which stands still meanwhile
    let runtime = tokio::runtime::Builder::new_current_thread().build();
    runtime.unwrap().block_on(async {
        drop(sandbox);
        exit(LONG);
    });
    let last = "DELETE /v1/sandboxes/s";
    assert_eq!(seen.lock().unwrap().last().unwrap(), last);
    drop(running);
}

fn an_exit_waits_for_a_call_that_was_stopped() {
    let stops: [fn(&Session, &Call); 3] = [
        |_, call| call.cancel(),
        |_, call| call.release(),
        |session, _| session.close(Arc::new(Inbox::default())),
    ];
    for stop in stops {
        let (url, seen) = server();
        let session = session(&url);
        let args = json!({"body": {}, "intervalMs": 5});
        let (call, messages) = start(&session, "restore", args);
        let begun = Instant::now();
        while seen.lock().unwrap().len() < 2 {
            assert!(begun.elapsed() < LONG);
            std::thread::sleep(Duration::from_millis(5));
        }
        stop(&session, &call);
        exit(LONG);
        let delete = "DELETE /v1/sandboxes/s".to_string();
        assert!(seen.lock().unwrap().contains(&delete));
        assert_eq!(messages.messages.lock().unwrap().len(), 1);
    }
}

/// holds up the thread that posts, until it is opened
#[derive(Default)]
struct Gate {
    state: Mutex<(usize, bool)>,
    changed: Condvar,
}

impl Gate {
    fn wait(&self, done: impl Fn(&(usize, bool)) -> bool) {
        let state = self.state.lock().unwrap();
        let wait = self.changed.wait_timeout_while(state, LONG, |s| !done(s));
        assert!(!wait.unwrap().1.timed_out());
    }
}

impl Host for Gate {
    fn post(&self, _: Message) {
        self.state.lock().unwrap().0 += 1;
        self.changed.notify_all();
        self.wait(|(_, open)| *open);
    }
}

fn an_exit_keeps_its_limit_whatever_the_host_does() {
    let (url, seen) = server();
    let session = session(&url);
    let (_call, messages) = start(&session, "create", json!({"body": {}}));
    let placed = ended(&messages).unwrap();

    // both threads of the runtime are held up
    let gate = Arc::new(Gate::default());
    let calls = [(); 2].map(|()| {
        let args = json!({"sandbox": "s"}).to_string().into();
        session.start("upload", args, Given::Source(1), gate.clone())
    });
    gate.wait(|(held, _)| *held == 2);
    drop(placed);
    let (limit, begun) = (Duration::from_millis(200), Instant::now());
    exit(limit);
    assert!((limit..LONG / 2).contains(&begun.elapsed()));
    assert_eq!(*seen.lock().unwrap(), ["POST /v1/sandboxes"]);

    gate.state.lock().unwrap().1 = true;
    gate.changed.notify_all();
    // in a runtime of the package too
    let runtime = tokio::runtime::Builder::new_current_thread().build();
    runtime.unwrap().block_on(async { exit(LONG) });
    let last = "DELETE /v1/sandboxes/s";
    assert_eq!(seen.lock().unwrap().last().unwrap(), last);
    drop(calls);
}

#[cfg(unix)]
#[allow(unsafe_code)]
fn a_forks_child_leaves_what_it_inherits_alone(shared: bool) {
    let (url, seen) = server();
    let session = connect(&url, shared).unwrap();
    let (created, messages) = start(&session, "create", json!({"body": {}}));
    let Ok(Output::Sandbox(placed)) = ended(&messages) else {
        panic!("no sandbox")
    };
    let object = json!({"operation": "getObject", "path": {"name": "b", "objectKey": "k"}});
    let (opened, messages) = start(&session, "open", object);
    let Ok(Output::Stream { body, .. }) = ended(&messages) else {
        panic!("no stream")
    };
    let (running, output, reply) = command(&session);
    let (creating, _ticket) = start(&session, "create", json!({"body": {}}));
    let begun = Instant::now();
    while seen.lock().unwrap().len() < 4 {
        assert!(begun.elapsed() < LONG);
        std::thread::sleep(Duration::from_millis(5));
    }

    // the child has only this thread
    let child = unsafe { libc::fork() };
    if child == 0 {
        let begun = Instant::now();
        let messages = Arc::new(Inbox::default());
        body.next(messages.clone());
        assert_eq!(ended(&messages).err().unwrap().kind(), "internal");
        body.close();
        running.cancel();
        running.release();
        reply.answer(Answer::Failed);
        drop((created, placed, opened, body, running, creating));
        exit(LONG);
        let (_call, messages) = start(&session, "request", json!({"operation": "getMe"}));
        assert!(matches!(
            ended(&messages),
            Ok(Output::Answer { status: 200, .. })
        ));
        drop(session);
        exit(LONG);
        assert!(begun.elapsed() < LONG / 2);
        std::process::exit(0);
    }
    let (mut status, begun) = (-1, Instant::now());
    while unsafe { libc::waitpid(child, &mut status, libc::WNOHANG) } == 0 {
        if begun.elapsed() > 2 * LONG {
            unsafe { libc::kill(child, libc::SIGKILL) };
            panic!("the child never ended");
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(status, 0);
    let mut targets = seen.lock().unwrap().clone();
    targets.sort();
    let expected = [
        "GET /v1/me",
        "GET /v1/storage/buckets/b/o/k",
        "POST /v1/sandboxes",
        "POST /v1/sandboxes",
        "POST /v1/sandboxes/s/exec",
    ];
    assert_eq!(targets, expected);

    // all of it still works here
    assert_eq!(placed.body().unwrap().len(), 30);
    let messages = Arc::new(Inbox::default());
    body.next(messages.clone());
    assert!(matches!(ended(&messages), Ok(Output::Chunk(Some(data))) if data == "part"));
    reply.answer(Answer::Failed);
    assert_eq!(ended(&output).err().unwrap().kind(), "failed");
    drop(placed);
    exit(LONG);
    let last = "DELETE /v1/sandboxes/s";
    assert_eq!(seen.lock().unwrap().last().unwrap(), last);
}

/// the last one, because the cancel that nobody answers still runs when it ends
fn a_stopped_command_holds_an_exit_only_as_long_as_it_may() {
    let (url, seen) = server();
    let session = session(&url);
    let stop = |how: fn(&Call), limit| {
        let (call, messages, reply) = command(&session);
        how(&call);
        assert!(matches!(messages.next(), Message::Withdrawn(_)));
        drop(reply);
        let begun = Instant::now();
        exit(limit);
        (messages, begun.elapsed())
    };
    let (messages, waited) = stop(Call::release, LONG);
    assert!(waited < LONG / 2);
    assert_eq!(ended(&messages).err().unwrap().kind(), "released");
    assert_eq!(*seen.lock().unwrap(), ["POST /v1/sandboxes/s/exec"]);

    let limit = Duration::from_millis(200);
    let (_messages, waited) = stop(Call::cancel, limit);
    assert!((limit..LONG / 2).contains(&waited));
}

fn main() {
    if std::env::var("HTTP_PROXY").as_deref() != Ok(PROXY) {
        let mut again = std::process::Command::new(std::env::current_exe().unwrap());
        for name in ["HTTP_PROXY", "http_proxy", "ALL_PROXY"] {
            again.env(name, PROXY);
        }
        let status = again.env_remove("NO_PROXY").env_remove("no_proxy").status();
        std::process::exit(status.unwrap().code().unwrap_or(1));
    }
    let mut passed = 0;
    let mut run = |test: fn()| {
        test();
        passed += 1;
    };
    #[cfg(target_os = "linux")]
    if has_a_thread_limit() {
        run(a_session_that_gets_no_thread_is_an_error_and_a_later_one_works);
    }
    run(an_exit_sends_nothing_for_calls_that_run);
    run(an_exit_waits_for_a_call_that_was_stopped);
    run(an_exit_keeps_its_limit_whatever_the_host_does);
    #[cfg(unix)]
    run(|| a_forks_child_leaves_what_it_inherits_alone(false));
    #[cfg(unix)]
    run(|| a_forks_child_leaves_what_it_inherits_alone(true));
    run(a_stopped_command_holds_an_exit_only_as_long_as_it_may);
    println!("{passed} passed");
}
