#![cfg(feature = "terminal")]

use futures::{SinkExt, StreamExt};
use kyora::{terminal::*, wire::CreateTerminalSessionRequest, *};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async,
    tungstenite::{
        Message,
        handshake::server::{ErrorResponse, Request, Response},
        protocol::{CloseFrame, frame::coding::CloseCode},
    },
};

struct Server {
    listener: TcpListener,
    client: Client,
}

impl Server {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client::new(ClientOptions {
            base_url: format!("http://{}", listener.local_addr().unwrap()),
            token: Some("test-credential".into()),
            retry: None,
            ..Default::default()
        });
        Self {
            listener,
            client: client.unwrap(),
        }
    }

    async fn attach(&self) -> (Terminal, WebSocketStream<TcpStream>) {
        let terminals = self.client.terminals();
        let (terminal, socket) = tokio::join!(terminals.open("s/b", options()), async {
            let (socket, _) = self.listener.accept().await.unwrap();
            accept_hdr_async(socket, check).await.unwrap()
        });
        (terminal.unwrap(), socket)
    }

    /// answers one plain request and returns what was asked
    async fn answer(&self, status: u16, headers: &str, body: Value) -> String {
        let (mut socket, _) = self.listener.accept().await.unwrap();
        let mut request = vec![0; 8192];
        let mut length = 0;
        while !request[..length].windows(4).any(|w| w == b"\r\n\r\n") {
            length += socket.read(&mut request[length..]).await.unwrap();
        }
        let body = body.to_string();
        let answer = format!(
            "HTTP/1.1 {status} Test\r\n{headers}content-length: {}\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(answer.as_bytes()).await.unwrap();
        String::from_utf8(request[..length].to_vec()).unwrap()
    }
}

#[expect(clippy::result_large_err, reason = "the callback's type")]
fn check(request: &Request, response: Response) -> std::result::Result<Response, ErrorResponse> {
    assert_eq!(
        request.uri(),
        "/v1/sandboxes/s%2Fb/tty?cols=80&control=1&name=main&rows=24&term=xterm-256color"
    );
    assert_eq!(request.headers()["authorization"], "Bearer test-credential");
    Ok(response)
}

fn options() -> TerminalOptions {
    TerminalOptions {
        name: "main".into(),
        cols: 80,
        rows: 24,
        control: true,
        term: "xterm-256color".into(),
        call: CallOptions::default(),
    }
}

fn line(value: Value) -> Message {
    Message::Binary([b"\x01", value.to_string().as_bytes()].concat().into())
}

async fn frame(socket: &mut WebSocketStream<TcpStream>) -> (u8, Vec<u8>) {
    let data = socket.next().await.unwrap().unwrap().into_data();
    (data[0], data[1..].to_vec())
}

#[tokio::test]
async fn frames_go_both_ways() {
    let server = Server::new().await;
    let (terminal, mut socket) = server.attach().await;
    let (mut sender, mut receiver) = (terminal.sender, terminal.receiver);

    sender.resize(100, 30).await.unwrap();
    sender.ack(32768).await.unwrap();
    sender.ping().await.unwrap();
    for expected in [
        json!({"type": "resize", "cols": 100, "rows": 30}),
        json!({"type": "ack", "bytes": 32768}),
        json!({"type": "ping"}),
    ] {
        let (kind, payload) = frame(&mut socket).await;
        assert_eq!(kind, 1);
        assert_eq!(serde_json::from_slice::<Value>(&payload).unwrap(), expected);
    }
    let keys: Vec<u8> = (0..70_000).map(|i| (i % 256) as u8).collect();
    let send = async { sender.data(&keys).await.unwrap() };
    let read = async {
        let mut sizes = Vec::new();
        let mut read = Vec::new();
        while read.len() < keys.len() {
            let (kind, payload) = frame(&mut socket).await;
            assert_eq!(kind, 0);
            sizes.push(payload.len());
            read.extend(payload);
        }
        (sizes, read)
    };
    let ((), (sizes, read)) = tokio::join!(send, read);
    assert_eq!(sizes, [32768, 32768, 4464]);
    assert!(read == keys);

    for message in [
        line(json!({"type": "opened", "from": "machine", "windowBytes": 262144})),
        // none of these is an event
        Message::Binary(Vec::new().into()),
        Message::Binary(b"\x02later".to_vec().into()),
        Message::Binary(b"\x01not json".to_vec().into()),
        Message::Ping(Vec::new().into()),
        Message::Binary(b"\x00\xff\x00hi".to_vec().into()),
        line(json!({"type": "ping"})),
        line(json!({"type": "ping", "from": "machine", "seq": 7})),
        line(json!({"type": "exit", "from": "machine", "reason": "ended"})),
    ] {
        socket.send(message).await.unwrap();
    }
    let close = CloseFrame {
        code: CloseCode::Normal,
        reason: "the session ended".into(),
    };
    socket.close(Some(close)).await.unwrap();

    let mut seen = Vec::new();
    while let Some(event) = receiver.next().await.unwrap() {
        seen.push(match event {
            TerminalEvent::Data(data) => format!("{data:?}"),
            TerminalEvent::Control(control) => {
                format!("{:?} {}", control.kind, control.from_machine)
            }
            other => format!("{other:?}"),
        });
    }
    assert_eq!(
        seen,
        [
            "Opened true",
            r#"b"\xff\0hi""#,
            "Ping { seq: None } false",
            "Ping { seq: Some(7) } true",
            r#"Exit { reason: Some("ended") } true"#,
            r#"Closed(Some(1000), "the session ended")"#,
        ]
    );
    assert_eq!(receiver.next().await.unwrap(), None);
    sender.close("detached").await.unwrap();
    assert!(socket.next().await.unwrap().unwrap().is_pong());
    assert!(socket.next().await.unwrap().unwrap().is_close());
}

#[tokio::test]
async fn letting_go_closes_with_a_reason_and_dropping_cuts() {
    let server = Server::new().await;
    let (mut terminal, mut socket) = server.attach().await;
    terminal.sender.close("detached").await.unwrap();
    let Some(Ok(Message::Close(Some(frame)))) = socket.next().await else {
        panic!("no close");
    };
    assert_eq!((u16::from(frame.code), &*frame.reason), (1000, "detached"));

    let (terminal, mut socket) = server.attach().await;
    drop(terminal);
    assert!(socket.next().await.unwrap().is_err());
}

#[tokio::test]
async fn letting_go_does_not_wait_for_a_server_that_stopped_reading() {
    let server = Server::new().await;
    let (mut terminal, _socket) = server.attach().await;
    let paste = vec![b'x'; 64 * 1024 * 1024];
    let send = terminal.sender.data(&paste);
    let stuck = tokio::time::timeout(Duration::from_millis(500), send).await;
    assert!(stuck.is_err());
    let close = terminal.sender.close("detached");
    let closed = tokio::time::timeout(Duration::from_secs(10), close).await;
    closed.expect("the close hangs").unwrap();
}

#[tokio::test]
async fn a_cut_connection_or_text_is_an_error() {
    let server = Server::new().await;
    let (mut terminal, socket) = server.attach().await;
    drop(socket);
    let error = terminal.receiver.next().await.unwrap_err();
    assert_eq!((error.code.as_str(), error.status), ("network_error", 0));

    let (mut terminal, mut socket) = server.attach().await;
    socket.send(Message::text("hello")).await.unwrap();
    let error = terminal.receiver.next().await.unwrap_err();
    assert_eq!(error.code, "bad_response");
}

#[tokio::test]
async fn a_dropped_wait_loses_no_frame() {
    let server = Server::new().await;
    let (mut terminal, mut socket) = server.attach().await;
    let wait = tokio::time::timeout(Duration::from_millis(20), terminal.receiver.next());
    assert!(wait.await.is_err());
    let message = Message::Binary(b"\x00late".to_vec().into());
    socket.send(message).await.unwrap();
    let event = terminal.receiver.next().await.unwrap();
    assert_eq!(event, Some(TerminalEvent::Data("late".into())));
}

#[tokio::test]
async fn a_refused_attach_says_why() {
    let server = Server::new().await;
    let terminals = server.client.terminals();
    let refusal = json!({"error": "node_offline", "message": "the machine is not connected"});
    let (refused, _) = tokio::join!(
        terminals.open("sb", options()),
        server.answer(503, "", refusal)
    );
    let error = refused.unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (503, "node_offline"));
    assert!(error.retryable);
    assert!(error.message.contains("the machine is not connected"));

    // neither a plain answer nor someone else's handshake is a terminal
    for (status, headers) in [
        (200, ""),
        (
            101,
            "connection: upgrade\r\nupgrade: websocket\r\nsec-websocket-accept: x\r\n",
        ),
    ] {
        let (refused, _) = tokio::join!(
            terminals.open("sb", options()),
            server.answer(status, headers, json!({}))
        );
        assert_eq!(refused.unwrap_err().code, "bad_response");
    }
}

#[tokio::test(start_paused = true)]
async fn an_attach_that_never_answers_times_out() {
    let server = Server::new().await;
    let error = server.client.terminals().open("sb", options()).await;
    assert_eq!(error.unwrap_err().code, "timeout");
}

#[tokio::test]
async fn sessions_are_listed_created_and_killed() {
    let server = Server::new().await;
    let terminals = server.client.terminals();
    let session = json!({
        "name": "main", "windows": 2, "attached": 1, "createdAt": 0,
        "activityAt": 1766361600000_i64, "busy": true, "running": ["vim"],
    });
    let (list, request) = tokio::join!(
        terminals.list("sb", true, Default::default()),
        server.answer(200, "", json!({"sessions": [session, {"name": "idle"}]}))
    );
    assert!(request.starts_with("GET /v1/sandboxes/sb/tty/sessions?passive=1 "));
    let list = list.unwrap();
    assert_eq!((list[0].attached, list[0].windows), (1, 2));
    assert_eq!(list[0].activity_at, Some(1766361600000.0));
    assert_eq!(list[0].running.as_deref(), Some(&["vim".to_owned()][..]));
    assert!(!list[1].busy);

    // whatever a server leaves out or changes is empty
    let odd = json!({"sessions": [{"name": "odd", "windows": null, "busy": "yes"}]});
    for (answer, names) in [(odd, vec!["odd"]), (json!({}), vec![])] {
        let (list, _) = tokio::join!(
            terminals.list("sb", false, Default::default()),
            server.answer(200, "", answer)
        );
        let list = list.unwrap();
        assert!(list.iter().all(|one| one.windows == 0 && !one.busy));
        assert_eq!(list.iter().map(|one| &one.name).collect::<Vec<_>>(), names);
    }

    let request = CreateTerminalSessionRequest {
        name: Some("main".into()),
        ..Default::default()
    };
    let (created, asked) = tokio::join!(
        terminals.create("sb", request, Default::default()),
        server.answer(
            201,
            "",
            json!({"name": "main", "created": true, "window": "@1"})
        )
    );
    assert!(asked.starts_with("POST /v1/sandboxes/sb/tty/sessions "));
    assert_eq!(created.unwrap().window.as_deref(), Some("@1"));

    let (killed, asked) = tokio::join!(
        terminals.kill("sb", "main", Default::default()),
        server.answer(200, "", json!(null))
    );
    killed.unwrap();
    assert!(asked.starts_with("DELETE /v1/sandboxes/sb/tty/sessions/main "));
}
