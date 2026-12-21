use futures::{StreamExt, stream};
use kyora_sdk::{wire::ExecRequest, *};
use std::io;

fn client() -> Client {
    Client::new(ClientOptions {
        base_url: "http://127.0.0.1:0".into(),
        token: None,
        retry: None,
        ..Default::default()
    })
    .unwrap()
}

fn caller<T: std::fmt::Debug>(result: Result<T>) {
    assert_eq!(result.unwrap_err().code, "caller_error");
}

#[tokio::test]
async fn unsupported_options_fail_locally() {
    let c = client();
    let keyed = || WaitOptions {
        idempotency_key: Some("key".into()),
        ..Default::default()
    };
    let waiting = || WaitOptions {
        wait: Some(false),
        ..Default::default()
    };
    caller(c.snapshots().create("s", Default::default(), keyed()).await);
    caller(c.sandboxes().wait_until_running("s", keyed()).await);
    caller(c.sandboxes().wait_until_running("s", waiting()).await);
    caller(c.sandboxes().create(Default::default(), waiting()).await);
    caller(
        c.sandboxes()
            .create(
                Default::default(),
                WaitOptions {
                    interval: Some(Default::default()),
                    ..Default::default()
                },
            )
            .await,
    );
    caller(
        c.storage()
            .objects()
            .put(
                "b",
                "k",
                "data",
                UploadOptions {
                    dest: Some("/".into()),
                    ..Default::default()
                },
            )
            .await,
    );
    caller(
        c.files()
            .upload(
                "s",
                vec![],
                UploadOptions {
                    content_type: Some("application/zstd".into()),
                    ..Default::default()
                },
            )
            .await,
    );
    caller(
        c.exec()
            .run(
                "s",
                ExecRequest {
                    resumable: Some(false),
                    ..Default::default()
                },
                Default::default(),
            )
            .await,
    );
    caller(
        c.exec()
            .run(
                "s",
                Default::default(),
                ExecOptions {
                    from: Some(Offsets::default()),
                    ..Default::default()
                },
            )
            .await,
    );
}

#[tokio::test]
async fn empty_organization_is_a_caller_error() {
    let c = client();
    let empty = || Scope {
        org: Some(String::new()),
        ..Default::default()
    };
    caller(c.tokens().list(empty()).await);
    caller(c.tokens().create(Default::default(), empty()).await);
    caller(c.tokens().delete("t", empty()).await);
}

#[tokio::test]
async fn input_stream_errors_are_typed_and_redacted() {
    let source = || {
        stream::iter([
            Ok(bytes::Bytes::from_static(b"prefix")),
            Err(io::Error::other("private data")),
        ])
    };
    let err = client()
        .storage()
        .objects()
        .put("b", "o", Upload::stream(source()), Default::default())
        .await
        .unwrap_err();
    assert_eq!(err.code, "caller_error");
    assert!(!format!("{err:?}").contains("private data"));
    let Body::Stream(mut body) = Body::stream(source()) else {
        panic!("expected stream")
    };
    assert_eq!(body.next().await.unwrap().unwrap(), "prefix");
    caller(body.next().await.unwrap());
}

#[tokio::test]
async fn cloned_cancellation_reaches_calls() {
    let cancel = CancellationToken::new();
    let call = CallOptions {
        cancel: cancel.clone(),
        ..Default::default()
    };
    cancel.cancel();
    assert_eq!(client().me(call).await.unwrap_err().code, "cancelled");
}
