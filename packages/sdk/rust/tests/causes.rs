#![cfg(feature = "cli")]

mod support;

use kyora::*;
use serde_json::{Value, json};
use std::sync::Arc;
use support::{Fake, Reply};

async fn refused(status: u16, body: Value) -> Error {
    let fake = Fake::start(Arc::new(move |_| {
        let reply = Reply::json(status, body.clone());
        Box::pin(async move { reply })
    }))
    .await;
    let once = CallOptions {
        retry: Some(RetryOptions::DISABLED),
        ..Default::default()
    };
    fake.client().me(once).await.unwrap_err()
}

#[tokio::test]
async fn only_the_server_calls_a_refusal_final() {
    for (status, body, retryable, is_final) in [
        (404, json!({"error": "not_found"}), false, false),
        (503, json!({"error": "node_offline"}), true, false),
        (503, json!({"error": "x", "retryable": true}), true, false),
        (503, json!({"error": "x", "retryable": false}), false, true),
    ] {
        let error = refused(status, body).await;
        assert_eq!((error.retryable, error.is_final()), (retryable, is_final));
        assert_eq!(error.status, status);
    }
}

#[tokio::test]
async fn a_refusal_keeps_its_body_without_the_token() {
    let body = json!({"error": "no", "links": ["https://example.test/?t=test-credential"], "n": 1});
    let error = refused(400, body).await;
    let body = error.body().unwrap();
    assert_eq!(body["links"][0], "https://example.test/?t=[redacted]");
    assert_eq!(body["n"], 1);
    assert!(error.transport().is_none());
}

#[tokio::test]
async fn a_redirect_is_not_followed_and_says_where_it_pointed() {
    for (location, expected) in [
        (
            Some("https://other.test/?t=test-credential"),
            Some("https://other.test/?t=[redacted]"),
        ),
        (None, None),
    ] {
        let fake = Fake::start(Arc::new(move |request| {
            assert_eq!(request.path, "/v1/me");
            let headers = location.map(|to| ("location", to.to_owned()));
            let reply = Reply {
                status: 302,
                headers: headers.into_iter().collect(),
                ..Default::default()
            };
            Box::pin(async move { reply })
        }))
        .await;
        let error = fake.client().me(Default::default()).await.unwrap_err();
        assert_eq!((error.status, error.location()), (302, expected));
        assert!(!format!("{error:?}").contains("other.test"));
    }
}

#[tokio::test]
async fn a_network_failure_says_where_it_broke() {
    let fake = Fake::start(Arc::new(|_| {
        Box::pin(async {
            Reply {
                cut: Some(3),
                ..Reply::json(200, json!({"id": "me"}))
            }
        })
    }))
    .await;
    let once = || CallOptions {
        retry: Some(RetryOptions::DISABLED),
        ..Default::default()
    };
    let error = fake.client().me(once()).await.unwrap_err();
    assert_eq!(error.transport().unwrap().kind, TransportKind::Response);
    assert!(error.body().is_none() && !error.is_final());

    // the near end of a connection: nobody listens there, and nobody else gets the port
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let near = tokio::net::TcpSocket::new_v4().unwrap();
    near.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let taken = near.connect(server.local_addr().unwrap()).await.unwrap();
    let client = Client::new(ClientOptions {
        base_url: format!("http://{}", taken.local_addr().unwrap()),
        ..Default::default()
    });
    let error = client.unwrap().me(once()).await.unwrap_err();
    let transport = error.transport().unwrap();
    assert_eq!(transport.kind, TransportKind::Connect);
    assert_eq!(transport.io, Some(std::io::ErrorKind::ConnectionRefused));
}
