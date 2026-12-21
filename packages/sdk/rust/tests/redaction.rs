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
