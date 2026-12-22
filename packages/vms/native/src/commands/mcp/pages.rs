use super::files::local;
use super::machines::TRANSFER;
use super::tools::{Answer, Args, Context, input};
use crate::commands::publish::{Pages, Publish, check_name};
use kyora_switch::json::object;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

pub async fn publish(args: &Args, context: &Context) -> Answer {
    let source = local(&context.cwd, args.required("path"))?;
    let pages = Pages::new(&context.config)?;
    let publish = async |cancel: CancellationToken| {
        let options = Publish {
            source: &source.to_string_lossy(),
            name: args.text("name"),
            bucket: args.text("bucket"),
            public: args.is_on("public"),
            spa: args.is_on("spa"),
            cancel: Some(&cancel),
        };
        pages.publish(options).await
    };
    Ok(json!(context.within(TRANSFER, publish).await?))
}

pub async fn list(context: &Context) -> Answer {
    Ok(json!({ "pages": Pages::new(&context.config)?.list().await? }))
}

pub async fn delete(args: &Args, context: &Context) -> Answer {
    let pages = Pages::new(&context.config)?;
    let (name, keep) = (args.required("name"), args.is_on("keep_files"));
    Ok(json!(
        pages.remove(name, keep, Some(&context.cancel)).await?
    ))
}

pub async fn login_url(args: &Args, context: &Context) -> Answer {
    let name = args.required("name");
    input(check_name(name))?;
    let answer = Pages::new(&context.config)?.login(name).await?;
    let answer = object([
        ("loginUrl", answer.get("loginUrl").cloned()),
        ("expiresInSeconds", Some(60.into())),
    ]);
    Ok(Value::from(answer))
}
