use super::{filled, shown};
use crate::commands::vms::{Ctx, usage};
use crate::core::client::{Api, LONG, sandbox_path};
use crate::core::desktop::show_sign_in;
use crate::core::names::{resolve_destructive, resolve_target};
use crate::core::output::{Result, note, print_json, println};
use reqwest::Method;
use serde_json::{Value, json};

/// opens or makes the link to a sandbox's desktop, and starts the viewer in the sandbox
pub async fn open(api: &Api, id: &str, options: Value) -> Result<Value> {
    api.request(
        "open the sandbox's desktop",
        Method::POST,
        format!("{}/desktop", sandbox_path(id)),
    )
    .body_json(options)
    .timeout(LONG)
    .json()
    .await
}

pub async fn desktop(ctx: &Ctx) -> Result<i32> {
    let [stop, no_open] = ["stop", "no-open"].map(|flag| ctx.values.has(flag));
    let [target, extra] = ctx.positionals();
    let target = filled(target)
        .filter(|_| extra.is_none() && !(stop && no_open))
        .ok_or_else(|| {
            usage("usage: kyora vms desktop <sandbox> [--no-open], or desktop <sandbox> --stop")
        })?;
    if stop {
        let id = resolve_destructive(&ctx.api, target).await?;
        ctx.api
            .request(
                "end the sandbox's desktop link",
                Method::DELETE,
                format!("{}/desktop", sandbox_path(&id)),
            )
            .timeout(LONG)
            .send()
            .await?;
        if ctx.json {
            print_json(&json!({ "ended": true }));
        } else {
            note("the desktop link is ended");
        }
        return Ok(0);
    }
    let id = resolve_target(&ctx.api, target).await?;
    let link = open(&ctx.api, &id, json!({})).await?;
    if ctx.json {
        print_json(&link);
    } else {
        println(shown(&link, "url"));
        show_sign_in(&link, !no_open);
    }
    Ok(0)
}
