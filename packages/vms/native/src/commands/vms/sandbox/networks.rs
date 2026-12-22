use super::{filled, rows, shown};
use crate::commands::vms::options::{egress_allow, list_networks};
use crate::commands::vms::{Ctx, usage};
use crate::core::client::{Api, ApiError, Kind, LONG, SHORT, encode, read_json, sandbox_path};
use crate::core::names::resolve_destructive;
use crate::core::output::{Result, json as print_line, println, table};
use crate::core::units::quoted;
use reqwest::Method;
use serde_json::{Map, Value, json};

const USAGE: &str = "usage:
  kyora vms networks create <name> --cidr <cidr> [--json]   create a private IPv4 subnet
  kyora vms networks ls [--json]                  your private networks
  kyora vms networks show <id|name> [--json]      network details and members
  kyora vms networks rm <id|name> [--json]        remove an empty network";

/// what a running sandbox may reach
pub async fn network(ctx: &Ctx) -> Result<i32> {
    let [id, extra] = ctx.positionals().map(filled);
    let allow = ctx.values.list("allow");
    let [none, no_registries] = ["none", "no-registries"].map(|flag| ctx.values.has(flag));
    let changes = if none {
        !no_registries
    } else {
        allow.is_some() || no_registries
    };
    let Some(id) = id.filter(|_| extra.is_none() && changes) else {
        return Err(usage(
            "usage: kyora vms network <id> --allow HOST... [--no-registries], or --none",
        ));
    };
    let mut policy = Map::new();
    match allow {
        Some(hosts) => {
            policy.insert("egressAllow".into(), egress_allow(hosts)?);
        }
        None if none => {
            policy.insert("egressAllow".into(), json!([]));
        }
        None => {}
    }
    if none || no_registries {
        policy.insert("network".into(), "none".into());
    }
    let action = "update network";
    if ctx.api.kind().await? == Kind::Vmd {
        ctx.api
            .need_network_policy("update network: network policy changes are unavailable on this server; update the machine software")
            .await?;
    }
    let id = resolve_destructive(&ctx.api, id).await?;
    let path = format!("{}/network", sandbox_path(&id));
    let response = ctx
        .api
        .request(action, Method::PATCH, path)
        .body_json(policy.into())
        .timeout(LONG)
        .send()
        .await?;
    if response.status() == 204 {
        println("undefined");
    } else {
        print_line(&read_json::<Value>(action, response, None).await?);
    }
    Ok(0)
}

async fn resolve(api: &Api, input: &str) -> Result<String> {
    if input.starts_with("net_") {
        return Ok(input.to_owned());
    }
    let found = list_networks(api)
        .await?
        .into_iter()
        .find(|it| it["name"] == input);
    match found.as_ref().and_then(|network| network["id"].as_str()) {
        Some(id) => Ok(id.to_owned()),
        None => Err(ApiError::new(
            format!("network {} not found", quoted(input)),
            404,
            Some("network_not_found"),
        )
        .into()),
    }
}

fn print_table<const N: usize>(titles: [&str; N], fields: [&str; N], items: &[Value]) {
    let mut cells = vec![titles.map(str::to_owned).to_vec()];
    cells.extend(
        items
            .iter()
            .map(|item| fields.map(|field| shown(item, field)).to_vec()),
    );
    table(&cells);
}

fn print_networks(networks: &[Value]) {
    print_table(
        ["NAME", "ID", "CIDR", "MEMBERS", "CREATED"],
        ["name", "id", "cidr", "memberCount", "createdAt"],
        networks,
    );
}

/// the account's private networks
pub async fn networks(ctx: &Ctx) -> Result<i32> {
    let [action, target, extra] = ctx.positionals();
    let action = filled(action)
        .filter(|_| extra.is_none())
        .ok_or_else(|| usage(USAGE))?;
    let cidr = ctx.values.text("cidr");
    if action != "create" && cidr.is_some() {
        return Err(usage(format!("networks {action} takes no --cidr\n{USAGE}")));
    }
    let api = &ctx.api;
    if matches!(action, "ls" | "list") {
        if target.is_some() {
            return Err(usage(USAGE));
        }
        let networks = list_networks(api).await?;
        if ctx.json {
            print_line(&json!({ "networks": networks }));
        } else if networks.is_empty() {
            println("no private networks yet: kyora vms networks create <name> --cidr <cidr>");
        } else {
            print_networks(&networks);
        }
        return Ok(0);
    }
    let target = filled(target).ok_or_else(|| usage(USAGE))?;
    match action {
        "create" => {
            let cidr = filled(cidr)
                .ok_or_else(|| usage(format!("networks create needs --cidr <cidr>\n{USAGE}")))?;
            let network: Value = api
                .request(
                    format!("create network {target}"),
                    Method::POST,
                    "/v1/networks",
                )
                .body_json(json!({ "name": target, "cidr": cidr }))
                .timeout(SHORT)
                .no_hint()
                .json()
                .await?;
            if ctx.json {
                print_line(&network);
            } else {
                print_networks(&[network]);
            }
        }
        "show" => {
            let id = resolve(api, target).await?;
            let network: Value = api
                .request(
                    format!("show network {id}"),
                    Method::GET,
                    format!("/v1/networks/{}", encode(&id)),
                )
                .timeout(SHORT)
                .no_hint()
                .json()
                .await?;
            if ctx.json {
                print_line(&network);
                return Ok(0);
            }
            let members = rows(&network, "members");
            print_networks(&[network]);
            println("");
            print_table(
                ["SANDBOX", "IP", "STATE"],
                ["sandboxId", "ip", "state"],
                &members,
            );
        }
        "rm" | "remove" => {
            let id = resolve(api, target).await?;
            api.request(
                format!("remove network {id}"),
                Method::DELETE,
                format!("/v1/networks/{}", encode(&id)),
            )
            .timeout(SHORT)
            .no_hint()
            .send()
            .await?;
            if ctx.json {
                print_line(&json!({ "removed": true, "id": id }));
            }
        }
        _ => {
            return Err(usage(format!(
                "unknown networks action \"{action}\"\n{USAGE}"
            )));
        }
    }
    Ok(0)
}
