use crate::core::client::{Api, ApiError, Kind, api_error, transport_code};
use crate::core::output::{Error, Result};
use http::header::{HeaderValue, RETRY_AFTER};
use kyora::TransportKind;
use reqwest::{Method, Response, StatusCode};
use std::io;
use std::sync::{Mutex, MutexGuard, PoisonError};
use tokio_util::sync::CancellationToken;

pub fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

/// the SDK's client for this server; it retries nothing on its own, since the waits here cover it
pub async fn client(api: &Api, action: &str) -> Result<kyora::Client> {
    if api.key.is_none() {
        // refused without being sent, with what to do about it
        api.request(action, Method::GET, "/").send().await?;
    }
    let options = kyora::ClientOptions {
        base_url: api.url.clone(),
        token: api.key.clone(),
        user_agent: concat!("kyora-vms/", env!("CARGO_PKG_VERSION")).into(),
        retry: None,
        ..kyora::ClientOptions::default()
    };
    kyora::Client::new(options).map_err(|error| Error::failed(error.message))
}

pub async fn cancelled(cancel: Option<&CancellationToken>) {
    match cancel {
        Some(cancel) => cancel.cancelled().await,
        None => std::future::pending().await,
    }
}

pub fn is_cancelled(cancel: Option<&CancellationToken>) -> bool {
    cancel.is_some_and(CancellationToken::is_cancelled)
}

/// an answer came, but not all of it or not as JSON
pub fn is_unreadable(error: &kyora::Error) -> bool {
    let cut = |kind| kind == TransportKind::Response;
    match error.status {
        0 => error.transport().is_some_and(|broke| cut(broke.kind)),
        status => error.code == "bad_response" && status < 300,
    }
}

/// what broke, in the system's words
pub fn detail(error: &kyora::Error) -> &str {
    match error.transport() {
        Some(broke) if !broke.detail.is_empty() => &broke.detail,
        _ => error.detail(),
    }
}

fn transport(error: &kyora::Error) -> Option<&'static str> {
    let broke = error.transport()?;
    if broke.kind == TransportKind::Dns {
        return Some("ENOTFOUND");
    }
    let coded = [
        broke.os.map(io::Error::from_raw_os_error),
        broke.io.map(io::Error::from),
    ];
    let coded = coded
        .iter()
        .flatten()
        .find_map(|cause| transport_code(cause));
    coded.or_else(|| transport_code(&io::Error::other(broke.detail.clone())))
}

/// an SDK call's error as the CLI words its own requests' errors, hints included
pub async fn worded(api: &Api, action: &str, error: &kyora::Error) -> Error {
    match error.code.as_str() {
        "cancelled" => return Error::Interrupted,
        "caller_error" | "invalid_request" if error.status == 0 => {
            return Error::failed(error.detail());
        }
        _ => {}
    }
    if error.status > 0 || is_unreadable(error) {
        api.mark_answered();
    }
    let lost = |why: &str| format!("{action}: can't reach {} ({why})", api.url);
    let error = match error.status {
        _ if is_unreadable(error) => ApiError {
            transport: transport(error),
            partial: true,
            ..ApiError::new(
                format!("{action}: the answer could not be read ({})", detail(error)),
                0,
                None,
            )
        },
        0 if error.code == "timeout" => ApiError::new(lost("no answer after 30s"), 0, None),
        0 => ApiError {
            transport: transport(error),
            ..ApiError::new(lost(detail(error)), 0, None)
        },
        status @ 300..400 => {
            let to = error.location().unwrap_or("?");
            let message = format!(
                "{action}: {} redirected to {to}; check KYORA_VMS_URL",
                api.url
            );
            ApiError::new(message, status, None)
        }
        status if error.code == "bad_response" => {
            ApiError::new(format!("{action}: {}", error.detail()), status, None)
        }
        status => refusal(api, action, status, error).await,
    };
    error.into()
}

/// the server's answer once more, for the client that words refusals
async fn refusal(api: &Api, action: &str, status: u16, error: &kyora::Error) -> ApiError {
    // the SDK names the range in front of what the server said, and so does `action`
    let range = action
        .strip_prefix("download ")
        .filter(|range| range.starts_with("bytes "));
    let said = range.and_then(|range| error.detail().strip_prefix(range)?.strip_prefix(": "));
    let said = said.unwrap_or(error.detail());
    let body = match error.body() {
        Some(body) => body.to_string(),
        None if said == format!("HTTP {status}") => String::new(),
        None => said.to_owned(),
    };
    let mut answer = http::Response::new(body);
    *answer.status_mut() = StatusCode::from_u16(status).unwrap_or_default();
    let after = error.retry_after_ms.map(|ms| ms as f64 / 1000.0);
    if let Some(after) = after.and_then(|after| HeaderValue::from_str(&after.to_string()).ok()) {
        answer.headers_mut().insert(RETRY_AFTER, after);
    }
    let kind = api.guess().unwrap_or(Kind::Vmd);
    api_error(action, Response::from(answer), kind, true, None).await
}

/// Cut off on the way, not refused: the network, a body that broke off, or a gateway saying what is behind it is away for a
/// moment. A 4xx or a 500 is an answer, not asked again.
pub fn is_transient(error: &Error) -> bool {
    error
        .api()
        .is_some_and(|error| !error.is_final() && matches!(error.status, 0 | 502 | 503 | 504))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn answered(action: &str, reply: &'static str) -> Error {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let api = Api::with(&url, Some("kvms_test"));
        let client = client(&api, action).await.unwrap();
        let options = kyora::transfers::DownloadOptions::default();
        let serve = async {
            let (mut socket, _) = server.accept().await.unwrap();
            assert!(socket.read(&mut [0; 4096]).await.unwrap() > 0);
            socket.write_all(reply.as_bytes()).await.unwrap();
        };
        let transfers = client.transfers();
        let paths = ["/work/a".to_owned()];
        let (asked, ()) = tokio::join!(transfers.download("sb_1", &paths, options), serve);
        let Err(error) = asked else {
            panic!("the server refused");
        };
        let error = worded(&api, action, &error).await;
        let text = error.to_string().replace(&url, "URL");
        let Error::Api(api) = error else {
            panic!("{text}");
        };
        ApiError {
            message: text,
            ..*api
        }
        .into()
    }

    #[tokio::test]
    async fn refusals_read_as_they_do_from_the_other_client() {
        let upload = "upload to sb_1";
        let full = answered(
            upload,
            "HTTP/1.1 503 Busy\r\nretry-after: 1.5\r\ncontent-length: 34\r\n\r\n{\"error\":\"busy\",\"message\":\"later\"}\n",
        )
        .await;
        let api = full.api().unwrap();
        assert_eq!(
            api.message,
            "upload to sb_1: later; the host is out of capacity or restarting; retry in a minute"
        );
        assert_eq!((api.status, api.retry_after_ms), (503, Some(1500)));
        assert!(api.is("busy") && is_transient(&full));

        let moved = answered(
            upload,
            "HTTP/1.1 302 Found\r\nlocation: https://example.com/\r\ncontent-length: 0\r\n\r\n",
        )
        .await;
        assert_eq!(
            moved.to_string(),
            "upload to sb_1: URL redirected to https://example.com/; check KYORA_VMS_URL"
        );
        let empty = answered(upload, "HTTP/1.1 418 No\r\ncontent-length: 0\r\n\r\n").await;
        assert_eq!(
            empty.to_string(),
            "upload to sb_1: the server request failed (HTTP 418)"
        );
        let plain = "HTTP/1.1 400 No\r\ncontent-length: 20\r\n\r\n/work/output is gone";
        let plain = answered("download /work/out", plain).await.to_string();
        assert!(
            plain.starts_with("download /work/out: /work/output is gone"),
            "{plain}"
        );
        let reset = answered(upload, "").await;
        let api = reset.api().unwrap();
        assert!(api.message.starts_with("upload to sb_1: can't reach URL ("));
        assert_eq!((api.status, api.transport), (0, Some("ECONNRESET")));
    }

    #[tokio::test]
    async fn a_missing_key_is_said_at_once() {
        let api = Api::with("http://127.0.0.1:9", None);
        let error = client(&api, "download /work/a").await.unwrap_err();
        assert!(
            error
                .to_string()
                .starts_with("download /work/a: no credentials")
        );
    }
}
