use kyora_sdk::{Client, ClientOptions};

#[test]
fn debug_never_includes_the_token() -> kyora_sdk::Result<()> {
    let token = "test-credential";
    let client = Client::new(ClientOptions {
        token: Some(token.into()),
        ..Default::default()
    })?;
    assert!(!format!("{client:?}").contains(token));
    assert!(!format!("{client:#?}").contains(token));
    Ok(())
}

#[test]
fn invalid_tokens_stay_out_of_errors() {
    let token = "test credential";
    let error = Client::new(ClientOptions {
        token: Some(token.into()),
        ..Default::default()
    })
    .expect_err("space in a bearer token");
    assert!(!error.to_string().contains(token));
    assert!(!format!("{error:?}").contains(token));
    assert!(
        !serde_json::to_string(&error)
            .expect("error JSON")
            .contains(token)
    );
}

#[test]
fn sensitive_models_and_headers_hide_values() {
    use kyora_sdk::{Answer, CallOptions, Input, wire::*};
    let value = "sensitive-test-value";
    let config = ClientOptions {
        token: Some(value.into()),
        ..Default::default()
    };
    let mut call = CallOptions::default();
    call.headers.insert("authorization".into(), value.into());
    let mut token = CreateTokenResponse::default();
    token.token = value.into();
    let mut key = CreateStorageKeyResponse::default();
    key.key = value.into();
    let secret = CreateSecretRequest {
        value: value.into(),
        ..Default::default()
    };
    let rotate = RotateSecretRequest {
        value: value.into(),
        ..Default::default()
    };
    let input = Input::default().json(&secret).unwrap();
    let raw = Answer::Json(serde_json::json!({"token":value}));
    let debug = format!("{config:?}{call:?}{token:?}{key:?}{secret:?}{rotate:?}{input:?}{raw:?}");
    assert!(!debug.contains(value));
}

#[test]
fn defaults_read_nonempty_environment_tokens() {
    const MARKER: &str = "SDK_TOKEN_TEST_CHILD";
    if let Ok(expected) = std::env::var(MARKER) {
        assert_eq!(
            ClientOptions::default().token,
            (!expected.is_empty()).then_some(expected)
        );
        return;
    }
    for value in ["test-credential", ""] {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "defaults_read_nonempty_environment_tokens"])
            .env(MARKER, value)
            .env("KYORA_TOKEN", value)
            .status()
            .unwrap();
        assert!(status.success());
    }
}
