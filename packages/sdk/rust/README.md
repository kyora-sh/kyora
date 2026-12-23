# kyora

An async Rust client for the kyora API. It uses Tokio and reqwest with rustls. Requires Rust 1.89 or later.

```sh
cargo add kyora
cargo add tokio --features macros,rt-multi-thread
cargo add futures
```

## First command

Set `KYORA_TOKEN` or supply `ClientOptions::token`. The client uses the API's default server. Set `ClientOptions::region` to choose a region for creates and restores. Build requests and options with `..Default::default()` so new optional fields can be added.

```rust,no_run
use kyora::{Client, Result, wire::ExecRequest};

#[tokio::main]
async fn main() -> Result<()> {
    let client = Client::new(Default::default())?;
    let sandbox = client.sandboxes().create(Default::default(), Default::default()).await?;
    let command = ExecRequest {
        cmd: vec!["echo".into(), "hello".into()],
        ..Default::default()
    };
    let run = client.exec().run(&sandbox.id, command, Default::default()).await;
    client.sandboxes().delete(&sandbox.id, Default::default()).await?;
    println!("{}", String::from_utf8_lossy(&run?.stdout));
    Ok(())
}
```

## Errors

`Error` carries `code`, `class`, `status`, `operation`, `retryable` and `retry_after_ms`. Check the code or class when deciding how to handle a failure. The client retries safe requests up to four attempts and honors `Retry-After` within the deadline. Supply `WaitOptions::idempotency_key` to repeat a sandbox create or a snapshot restore safely across calls. A create cut short by its deadline or a cancel may still have made its sandbox: pass your own key, and the same create with the same key answers that sandbox instead of making another. Snapshot creation does not accept a key.

Set `ClientOptions::retry` to `None` to disable retries. Retry delays use `Duration`. On an iterator, `CallOptions::timeout` applies to each page request and `deadline` bounds the whole iteration.

Failed calls wait up to five seconds for best-effort cleanup of owned queue tickets, owned restores and multipart uploads, with cleanup continuing on the call's Tokio runtime, while that runs, if you drop the call or its deadline expires. A failed restore includes `Error::sandbox_id` when deletion is unconfirmed.

## Streaming

```rust,no_run
use futures::StreamExt;
use kyora::{Client, ExecEvent, Result, wire::ExecRequest};

async fn stream(client: &Client, id: &str, request: ExecRequest) -> Result<()> {
    let mut events = client.exec().run_stream(id, request, Default::default());
    while let Some(event) = events.next().await {
        match event? {
            ExecEvent::Stdout(data) => print!("{}", String::from_utf8_lossy(&data)),
            ExecEvent::Stderr(data) => eprint!("{}", String::from_utf8_lossy(&data)),
            ExecEvent::Finished(result) => println!("exit {:?}", result.exit_code),
            _ => {}
        }
    }
    Ok(())
}
```

Use `Upload::stream` or `Body::stream` for fallible input streams. An exec frame over 32 MiB breaks the stream and triggers the usual recovery rules. Chunks can split a UTF-8 character. The final result captures up to 16 MiB per stream by default. A deadline leaves a running command attached to its key. Use `Error::detached` for the ID, key and offsets to resume with `attach` or `attach_stream`. Dropping the stream stops the HTTP request. To cancel a known command too, signal `CallOptions::cancel` and keep polling until the stream returns the cancellation error.

Use `Client::call` with an operation ID and `Input` for raw API requests. The generated models are in `kyora::wire`.
