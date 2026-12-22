#![allow(dead_code)]

use futures::future::BoxFuture;
use kyora::{Client, ClientOptions};
use std::{collections::HashMap, io, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

pub struct Request {
    pub method: String,
    /// without the query
    pub path: String,
    pub query: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
    /// the client went away before the end of the body
    pub cut: bool,
}

#[derive(Default)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
    /// close after this many bytes of the body
    pub cut: Option<usize>,
}

impl Reply {
    pub fn json(status: u16, body: serde_json::Value) -> Self {
        Self {
            status,
            body: body.to_string().into_bytes(),
            ..Self::default()
        }
    }
}

type Handler = Arc<dyn Fn(Request) -> BoxFuture<'static, Reply> + Send + Sync>;

/// an HTTP server that answers every connection side by side
pub struct Fake {
    pub url: String,
    server: JoinHandle<()>,
}

impl Fake {
    pub async fn start(handler: Handler) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let handler = handler.clone();
                tokio::spawn(async move {
                    let _ = serve(socket, handler).await;
                });
            }
        });
        Self { url, server }
    }

    pub fn client(&self) -> Client {
        Client::new(ClientOptions {
            base_url: self.url.clone(),
            token: Some("test-credential".into()),
            ..Default::default()
        })
        .unwrap()
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn serve(socket: TcpStream, handler: Handler) -> io::Result<()> {
    let mut socket = BufReader::with_capacity(256 * 1024, socket);
    loop {
        let mut line = String::new();
        if socket.read_line(&mut line).await? == 0 {
            return Ok(());
        }
        let mut words = line.split(' ');
        let method = words.next().unwrap_or_default().to_owned();
        let target = words.next().unwrap_or_default();
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        let (path, query) = (path.to_owned(), query.to_owned());
        let mut headers = HashMap::new();
        loop {
            line.clear();
            socket.read_line(&mut line).await?;
            let Some((name, value)) = line.trim_end().split_once(':') else {
                break;
            };
            headers.insert(name.to_lowercase(), value.trim().to_owned());
        }
        let mut body = Vec::new();
        let read = read_body(&mut socket, &headers, &mut body).await;
        let cut = read.is_err();
        let reply = handler(Request {
            method,
            path,
            query,
            headers,
            body,
            cut,
        })
        .await;
        if cut {
            return Ok(());
        }
        let mut head = format!("HTTP/1.1 {} Test\r\n", reply.status);
        for (name, value) in &reply.headers {
            head += &format!("{name}: {value}\r\n");
        }
        head += &format!("content-length: {}\r\n\r\n", reply.body.len());
        socket.get_mut().write_all(head.as_bytes()).await?;
        let end = reply.cut.unwrap_or(reply.body.len());
        socket.get_mut().write_all(&reply.body[..end]).await?;
        if reply.cut.is_some() {
            return Ok(());
        }
    }
}

async fn read_body(
    socket: &mut BufReader<TcpStream>,
    headers: &HashMap<String, String>,
    body: &mut Vec<u8>,
) -> io::Result<()> {
    if let Some(length) = headers.get("content-length") {
        let length = length.parse().unwrap();
        socket.take(length).read_to_end(body).await?;
        if (body.len() as u64) < length {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
    } else if headers.contains_key("transfer-encoding") {
        loop {
            let mut line = String::new();
            socket.read_line(&mut line).await?;
            let size = u64::from_str_radix(line.trim_end(), 16)
                .map_err(|_| io::ErrorKind::UnexpectedEof)?;
            let before = body.len() as u64;
            socket.take(size).read_to_end(body).await?;
            let mut end = [0; 2];
            socket.read_exact(&mut end).await?;
            if body.len() as u64 - before < size {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            if size == 0 {
                break;
            }
        }
    }
    Ok(())
}
