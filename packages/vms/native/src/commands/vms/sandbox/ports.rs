use super::{filled, is, rows, shown};
use crate::commands::vms::{Ctx, usage};
use crate::core::client::{LONG, encode, sandbox_path};
use crate::core::output::{Result, json as print_line, println};
use crate::core::units::positive_int;
use reqwest::Method;
use serde_json::{Value, json};

pub async fn expose(ctx: &Ctx) -> Result<i32> {
    let [id, port, extra] = ctx.positionals().map(filled);
    let name = filled(ctx.values.text("name"));
    let [list, private, public, trusted] =
        ["list", "private", "public", "trusted"].map(|flag| ctx.values.has(flag));
    let refused = || {
        usage(
            "usage: kyora vms expose <sandbox> <port> [--name label] [--public] [--trusted], or expose [<sandbox>] --list",
        )
    };
    if extra.is_some() || (private && public) {
        return Err(refused());
    }
    if list {
        if port.is_some() || name.is_some() || private || public || trusted {
            return Err(refused());
        }
        return list_ports(ctx, id).await;
    }
    let (Some(id), Some(port)) = (id, port) else {
        return Err(refused());
    };
    let port = positive_int(port, "port")?;
    if port > 65535 {
        return Err(usage("port must be 1-65535"));
    }
    let mut body = json!({ "port": port });
    if let Some(name) = name {
        body["name"] = name.into();
    }
    for (flag, given) in [("public", public), ("trusted", trusted)] {
        if given {
            body[flag] = true.into();
        }
    }
    let exposed: Value = ctx
        .api
        .request(
            "expose port",
            Method::POST,
            format!("{}/ports", sandbox_path(id)),
        )
        .body_json(body)
        .timeout(LONG)
        .json()
        .await?;
    if ctx.json {
        print_line(&exposed);
    } else {
        println(shown(&exposed, "url"));
    }
    Ok(0)
}

/// the names one sandbox serves, or all the account holds
async fn list_ports(ctx: &Ctx, id: Option<&str>) -> Result<i32> {
    let path = id.map_or_else(
        || "/v1/ports".to_owned(),
        |id| format!("{}/ports", sandbox_path(id)),
    );
    let answer: Value = ctx
        .api
        .request("list exposed ports", Method::GET, path)
        .timeout(LONG)
        .json()
        .await?;
    let ports = rows(&answer, "ports");
    if ctx.json {
        print_line(&json!({ "ports": ports }));
        return Ok(0);
    }
    for port in &ports {
        println(format_args!(
            "{}  {}  {}{}{}",
            shown(port, "url"),
            shown(port, "port"),
            if is(port, "private") {
                "private"
            } else {
                "public"
            },
            if is(port, "trusted") { "  trusted" } else { "" },
            if port["running"] == false {
                "  not running"
            } else {
                ""
            },
        ));
    }
    Ok(0)
}

/// takes a port of a sandbox off the internet, or lets go of a name whose sandbox is gone
pub async fn unexpose(ctx: &Ctx) -> Result<i32> {
    let [first, label, extra] = ctx.positionals();
    let (Some(id), None) = (filled(first), filled(extra)) else {
        return Err(usage("usage: kyora vms unexpose [<sandbox>] <label>"));
    };
    let (action, path) = match filled(label) {
        Some(label) => (
            "unexpose port",
            format!("{}/ports/{}", sandbox_path(id), encode(label)),
        ),
        None => ("release name", format!("/v1/ports/{}", encode(id))),
    };
    ctx.api
        .request(action, Method::DELETE, path)
        .timeout(LONG)
        .send()
        .await?;
    if ctx.json {
        print_line(&json!({ "released": true, "label": label.unwrap_or(id) }));
    }
    Ok(0)
}
