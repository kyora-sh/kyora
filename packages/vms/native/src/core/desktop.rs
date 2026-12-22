use super::browser;
use super::client::{Api, LONG, pause, sandbox_path};
use super::output::{Error, Result, note};
use reqwest::Method;
use serde_json::{Value, json};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// a link to a new sandbox's desktop, asked for again while the desktop is still coming up
pub async fn open_new(api: &Api, id: &str, cancel: &CancellationToken) -> Result<Value> {
    let ask = || {
        api.request(
            "open the sandbox's desktop",
            Method::POST,
            format!("{}/desktop", sandbox_path(id)),
        )
        .body_json(json!({}))
        .timeout(LONG)
        .cancel(cancel)
        .json()
    };
    for _ in 1..3 {
        match ask().await {
            Err(Error::Api(error)) if !error.is_final() && matches!(error.status, 502 | 503) => {
                pause(Duration::from_secs(2), Some(cancel)).await?
            }
            answer => return answer,
        }
    }
    ask().await
}

/// opens the sign-in link in the browser, or prints it when that is disabled or unavailable
pub fn show_sign_in(link: &Value, open: bool) {
    let Some(url) = link["loginUrl"].as_str().filter(|url| !url.is_empty()) else {
        return;
    };
    if open && browser::open(url) {
        note("opening it in your browser");
    } else {
        note(format_args!("sign in within 60 s: {url}"));
    }
}
