use futures::FutureExt;
use hyper::Request;
use hyper::client::conn::http1::handshake;
use hyper::rt::{Read, ReadBufCursor, Write};
use std::io::Result;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll, ready};
use tokio::io::{
    AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf, duplex,
};
use tokio::task::{coop::poll_proceed, yield_now};

/// A connection that uses up its task's turn with every read while `is_busy`: what is queued for the task is not seen in that turn.
struct Busy {
    stream: DuplexStream,
    is_busy: Arc<AtomicBool>,
}

impl Read for Busy {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        mut out: ReadBufCursor<'_>,
    ) -> Poll<Result<()>> {
        let mut bytes = [0; 1024];
        let room = out.remaining().min(bytes.len());
        let mut read = ReadBuf::new(&mut bytes[..room]);
        let polled = Pin::new(&mut self.stream).poll_read(cx, &mut read);
        while self.is_busy.load(Ordering::Relaxed)
            && let Poll::Ready(turn) = poll_proceed(cx)
        {
            turn.made_progress();
        }
        ready!(polled)?;
        out.put_slice(read.filled());
        Poll::Ready(Ok(()))
    }
}

impl Write for Busy {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, bytes)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

/// The pool gives a connection that is ready to the next request, which then waits until the answer before it has ended.
#[tokio::test]
async fn a_connection_is_not_ready_before_its_answer_has_ended() {
    let (stream, mut server) = duplex(4096);
    let is_busy = Arc::new(AtomicBool::new(false));
    let connection = Busy {
        stream,
        is_busy: is_busy.clone(),
    };
    let (mut requests, connection) = handshake(connection).await.unwrap();
    tokio::spawn(connection);
    requests.ready().await.unwrap();

    is_busy.store(true, Ordering::Relaxed);
    let answer = requests.send_request(Request::new(String::new()));
    for _ in 0..10 {
        yield_now().await;
        assert!(!requests.is_ready());
    }
    let mut asked = [0; 1024];
    let is_queued = server.read(&mut asked).now_or_never().is_none();
    assert!(is_queued);
    is_busy.store(false, Ordering::Relaxed);

    assert!(server.read(&mut asked).await.unwrap() > 0);
    let started = b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n";
    server.write_all(started).await.unwrap();
    let answer = answer.await.unwrap();
    assert!(!requests.is_ready());
    drop(answer);
}
