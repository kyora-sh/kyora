use super::options::{create_spec, is_region, wait_seconds};
use super::{Ctx, usage};
use crate::core::client::{Api, Kind, SHORT};
use crate::core::desktop;
use crate::core::interrupt::Interrupt;
use crate::core::names::{id_of, resolve_destructive, resolve_target, short_ids, valid_name};
use crate::core::output::{
    Error, FAILED, Result, json as print_line, note, print_json, println, prompt, table,
};
use crate::core::sandboxes::{CreateOptions, describe, memory, queue_notes, region_note};
use crate::core::units::{
    disk_gb, fixed, format_ms, now_ms, parse_seconds, parse_time, plain, relative_time,
};
use futures::StreamExt;
use kyora_switch::json::number;
use reqwest::Method;
use serde_json::{Value, json};
use std::io::{IsTerminal, stdin, stdout};
use std::time::Duration;

/// kyora cloud's machines report in every 15 s: one not heard from for this long is gone
const MACHINE_SILENT_MS: i64 = 45_000;

fn text<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value[name].as_str().filter(|text| !text.is_empty())
}

/// Prints only the id on stdout, so `id=$(kyora vm create)` works. A Ctrl-C while in line takes the create out of it, and a sandbox
/// that arrives after one is destroyed rather than printed. Once the sandbox is to stay, no Ctrl-C ends the command before its id is out.
pub async fn create(ctx: &Ctx) -> Result<i32> {
    let [name, extra] = ctx.positionals();
    if extra.is_some() || (name.is_some() && ctx.values.text("name").is_some()) {
        return Err(usage("usage: kyora vm create [name] [options]"));
    }
    let name = name.map(valid_name).transpose()?;
    let wait = wait_seconds(&ctx.values)?;
    let mut spec = create_spec(ctx).await?;
    if let Some(name) = name {
        spec.insert("name".into(), name.into());
    }
    let open = ctx.values.has("open");
    let (sandbox, held) = {
        let interrupt = Interrupt::new();
        let on_queued = queue_notes(wait);
        let created = ctx
            .api
            .create(
                &spec,
                &CreateOptions {
                    wait,
                    cancel: Some(interrupt.token()),
                    on_queued: Some(&on_queued),
                },
            )
            .await;
        if let Some(code) = interrupt.code() {
            if let Ok(sandbox) = &created {
                ctx.api.destroy_quietly(id_of(sandbox), None).await;
            }
            return Ok(code);
        }
        (created?, Interrupt::hold())
    };
    if !ctx.json {
        let id = id_of(&sandbox);
        println(id);
        note(format_args!(
            "{}{id} {}",
            text(&sandbox, "name")
                .map(|name| format!("{name} · "))
                .unwrap_or_default(),
            describe(&sandbox)
        ));
        region_note(&sandbox);
    } else if !open {
        print_json(&sandbox);
    }
    drop(held);
    if open {
        open_desktop(&ctx.api, sandbox, ctx.json).await
    } else {
        Ok(0)
    }
}

/// the desktop of a sandbox just made; the sandbox stays, and is printed, when that fails
async fn open_desktop(api: &Api, mut sandbox: Value, as_json: bool) -> Result<i32> {
    let id = id_of(&sandbox).to_owned();
    let interrupt = Interrupt::doing("not waiting for the desktop");
    match desktop::open_new(api, &id, interrupt.token()).await {
        Ok(link) => {
            if as_json {
                sandbox["desktopLink"] = link;
                print_json(&sandbox);
            } else if text(&link, "loginUrl").is_some() {
                desktop::show_sign_in(&link, true);
            } else {
                note(format_args!(
                    "desktop: {}",
                    text(&link, "url").unwrap_or_default()
                ));
            }
            Ok(0)
        }
        Err(error) => {
            if as_json {
                print_json(&sandbox);
            }
            let gone = if error.status() == Some(404) {
                api.ended(&id, Some(interrupt.token())).await
            } else {
                None
            };
            note(gone.unwrap_or_else(|| format!("{id} is running, its desktop is not open: try kyora vm desktop {id}, or end it with kyora vm rm {id}")));
            interrupt.code().ok_or(error)
        }
    }
}

pub async fn ls(ctx: &Ctx) -> Result<i32> {
    let [input, extra] = ctx.positionals();
    if extra.is_some() {
        return Err(usage("ls takes at most one sandbox id"));
    }
    if let Some(pairs) = ctx.values.list("label") {
        if input.is_some() {
            return Err(usage("ls --label takes no sandbox"));
        }
        let mut labels: Vec<(&str, &str)> = Vec::new();
        for pair in pairs {
            let (key, value) = pair
                .split_once('=')
                .filter(|(key, _)| !key.is_empty())
                .ok_or_else(|| usage("--label takes key=value"))?;
            if labels.iter().any(|(other, _)| *other == key) {
                return Err(usage(format!("--label {key} is given twice")));
            }
            labels.push((key, value));
        }
        list(&ctx.api, &ctx.api.list_labelled(&labels).await?, ctx.json).await;
        return Ok(0);
    }
    if let Some(input) = input {
        let sandbox = ctx.api.get(&resolve_target(&ctx.api, input).await?).await?;
        if ctx.json {
            print_json(&sandbox);
        } else {
            list(&ctx.api, &[sandbox], false).await;
        }
        return Ok(0);
    }
    let sandboxes = ctx.api.list().await?;
    list(&ctx.api, &sandboxes, ctx.json).await;
    if ctx.bare && !ctx.json {
        println(if sandboxes.is_empty() {
            "start a fresh VM: kyora vm new [name] · detach with ~. after Enter"
        } else {
            "back in: kyora vm attach <name> · fresh VM: kyora vm new"
        });
    }
    Ok(0)
}

async fn list(api: &Api, sandboxes: &[Value], as_json: bool) {
    if as_json {
        return print_json(&json!({ "sandboxes": sandboxes }));
    }
    if sandboxes.is_empty() {
        return println("no sandboxes running");
    }
    let regions = sandboxes
        .iter()
        .any(|sandbox| text(sandbox, "region").is_some());
    let shells: Vec<String> = futures::stream::iter(sandboxes)
        .map(|sandbox| shells(api, id_of(sandbox)))
        .buffered(8)
        .collect()
        .await;
    let mut header = vec![
        "NAME", "ID", "IMAGE", "SIZE", "NET", "REGION", "AGE", "EXPIRES", "IDLE", "SHELLS",
    ];
    header.retain(|name| regions || *name != "REGION");
    let mut rows = vec![header.into_iter().map(str::to_owned).collect::<Vec<_>>()];
    let now = now_ms();
    for ((sandbox, id), shells) in sandboxes.iter().zip(short_ids(sandboxes)).zip(shells) {
        let or =
            |name: &str, otherwise: &str| sandbox[name].as_str().unwrap_or(otherwise).to_owned();
        let age = text(sandbox, "createdAt")
            .and_then(parse_time)
            .map_or_else(|| "-".into(), |at| format_ms((now - at).max(0) as f64));
        let idle = sandbox["idleSeconds"].as_f64().map_or_else(
            || "-".into(),
            |seconds| {
                let since = text(sandbox, "lastActivityAt")
                    .and_then(parse_time)
                    .map_or(0, |at| now - at);
                format_ms((seconds * 1000.0 - since as f64).max(0.0))
            },
        );
        let mut row = vec![
            or("name", "-"),
            id.to_owned(),
            or("image", "default"),
            format!(
                "{}/{}",
                plain(&sandbox["vcpus"]),
                memory(sandbox["memoryMb"].as_f64().unwrap_or(0.0))
            ),
            or("network", "-"),
        ];
        if regions {
            row.push(or("region", "-"));
        }
        row.extend([
            age,
            sandbox["expiresAt"]
                .as_str()
                .map_or_else(|| "no expiry".into(), |at| relative_time(Some(at))),
            idle,
            shells,
        ]);
        rows.push(row);
    }
    table(&rows);
}

async fn shells(api: &Api, id: &str) -> String {
    let Ok(sessions) = api.tty_sessions(id, true).await else {
        return "-".into();
    };
    match sessions
        .iter()
        .filter_map(|session| session["attached"].as_u64())
        .sum::<u64>()
    {
        0 => format!("{} detached", sessions.len()),
        attached => format!("{attached} attached"),
    }
}

pub async fn rm(ctx: &Ctx) -> Result<i32> {
    let all = ctx.values.has("all");
    if all != ctx.positionals.is_empty() {
        return Err(usage("usage: kyora vm rm <name|id>… or kyora vm rm --all"));
    }
    // what is removed, with the name it is reported under
    let mut targets: Vec<(String, String)> = Vec::new();
    if all {
        let yes = ctx.values.has("yes");
        if !yes && !(stdin().is_terminal() && stdout().is_terminal()) {
            return Err(usage("rm --all needs --yes without a TTY"));
        }
        let sandboxes = ctx.api.list().await?;
        if !yes && !sandboxes.is_empty() {
            let answer = prompt(&format!(
                "destroy all {} sandboxes? [y/N] ",
                sandboxes.len()
            ))
            .await?;
            if !matches!(answer.to_ascii_lowercase().as_str(), "y" | "yes") {
                return Ok(0);
            }
        }
        targets.extend(sandboxes.iter().map(|sandbox| {
            (
                id_of(sandbox).to_owned(),
                sandbox["name"]
                    .as_str()
                    .unwrap_or(id_of(sandbox))
                    .to_owned(),
            )
        }));
    } else {
        for input in &ctx.positionals {
            let id = resolve_destructive(&ctx.api, input).await?;
            match targets.iter_mut().find(|(target, _)| *target == id) {
                Some((_, label)) => label.clone_from(input),
                None => targets.push((id, input.clone())),
            }
        }
    }
    let (mut removed, mut gone) = (Vec::new(), Vec::new());
    for target in &targets {
        if ctx.api.destroy(&target.0).await? {
            removed.push(target)
        } else {
            gone.push(target)
        }
    }
    if ctx.json {
        let ids = |targets: &[&(String, String)]| {
            targets.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>()
        };
        print_json(&json!({ "removed": ids(&removed), "gone": ids(&gone) }));
        return Ok(0);
    }
    for (_, label) in removed {
        println(format_args!("removed {label}"));
    }
    for (_, label) in gone {
        println(format_args!("{label} was already gone"));
    }
    if targets.is_empty() {
        println("no sandboxes to remove");
    }
    Ok(0)
}

pub async fn rename(ctx: &Ctx) -> Result<i32> {
    let [Some(input), Some(name), None] = ctx.positionals() else {
        return Err(usage("usage: kyora vm rename <x> <name>"));
    };
    let change = json!({ "name": valid_name(name)? });
    let sandbox = ctx
        .api
        .update(&resolve_destructive(&ctx.api, input).await?, change)
        .await?;
    if ctx.json {
        print_json(&sandbox);
    } else {
        println(format_args!(
            "{} ({})",
            sandbox["name"].as_str().unwrap_or(name),
            id_of(&sandbox)
        ));
    }
    Ok(0)
}

pub async fn ttl(ctx: &Ctx) -> Result<i32> {
    let [Some(input), Some(ttl), None] = ctx.positionals() else {
        return Err(usage("usage: kyora vm ttl <x> <duration>"));
    };
    let change =
        json!({ "ttlSeconds": if ttl == "none" { 0 } else { parse_seconds(ttl, "duration")? } });
    let sandbox = ctx
        .api
        .update(&resolve_destructive(&ctx.api, input).await?, change)
        .await?;
    if ctx.json {
        print_json(&sandbox);
    } else {
        let expiry = sandbox["expiresAt"]
            .as_str()
            .map_or_else(|| "has no expiry".into(), |at| format!("expires {at}"));
        println(format_args!(
            "{} {expiry}",
            sandbox["name"].as_str().unwrap_or(id_of(&sandbox))
        ));
    }
    Ok(0)
}

pub async fn resize(ctx: &Ctx) -> Result<i32> {
    let disk = ctx.values.text("disk").filter(|disk| !disk.is_empty());
    let ([Some(input), None], Some(disk)) = (ctx.positionals(), disk) else {
        return Err(usage("usage: kyora vm resize <id> --disk <size>"));
    };
    let sandbox = ctx.api.resize(input, disk_gb(disk)?).await?;
    if ctx.json {
        print_line(&sandbox);
    } else {
        println(format_args!(
            "{}: {}G disk",
            id_of(&sandbox),
            plain(&sandbox["diskGb"])
        ));
    }
    Ok(0)
}

/// reachability plus whether the key works, never the key itself
pub async fn health(ctx: &Ctx) -> Result<i32> {
    let (api, config) = (&ctx.api, &ctx.config);
    let mut status = api.health().await?;
    let cloud = api.kind().await? == Kind::Platform;
    let mut key = json!({ "source": config.key_source, "accepted": null });
    if config.key.is_some() {
        let checked = async {
            let login = if cloud {
                Some(
                    api.request("whoami", Method::GET, "/v1/me")
                        .timeout(SHORT)
                        .json::<Value>()
                        .await?["login"]
                        .take(),
                )
            } else {
                None
            };
            Ok::<_, Error>((login, api.list().await?.len()))
        };
        match checked.await {
            Ok((login, sandboxes)) => {
                key["accepted"] = true.into();
                if let Some(login) = login {
                    key["login"] = login;
                }
                key["sandboxes"] = sandboxes.into();
            }
            Err(error) if matches!(error.status(), Some(401 | 403)) => {
                key["accepted"] = false.into();
                key["error"] = error.to_string().into();
            }
            Err(error) => return Err(error),
        }
    }
    let ok = status["ok"] == true;
    let code = if ok && key["accepted"] == true {
        0
    } else {
        FAILED
    };
    if ctx.json {
        status["url"] = config.url.clone().into();
        status["key"] = key;
        print_json(&status);
        return Ok(code);
    }
    let kind = if cloud {
        "kyora cloud".to_owned()
    } else {
        format!("server {}", status["version"].as_str().unwrap_or("?"))
    };
    println(format_args!(
        "{} · {} · {kind}",
        if ok { "ok" } else { "not ok" },
        config.url
    ));
    if let Some(capacity) = status["capacity"].as_object() {
        let free = |name: &str| capacity.get(name).and_then(Value::as_f64);
        let vcpus = free("vcpusFree").map_or_else(|| "?".into(), number);
        let ram = free("memoryMbFree").map_or_else(|| "?".into(), memory);
        println(format_args!("capacity: {vcpus} vCPU, {ram} RAM free"));
    }
    let what = if cloud { "token" } else { "key" };
    let source = config.key_source.as_deref().unwrap_or_default();
    if config.key.is_none() {
        println(if cloud {
            "token: not logged in (`kyora vm login`)"
        } else {
            "key: not set (KYORA_VMS_KEY or ~/.config/kyora-vms/env)"
        });
    } else if key["accepted"] == true {
        let who = if cloud {
            format!(" as {}", key["login"].as_str().unwrap_or_default())
        } else {
            String::new()
        };
        println(format_args!(
            "{what}: accepted (from {source}){who}, {} sandbox{} running",
            key["sandboxes"],
            if key["sandboxes"] == 1 { "" } else { "es" }
        ));
    } else {
        println(format_args!(
            "{what}: rejected (from {source}): {}",
            key["error"].as_str().unwrap_or_default()
        ));
    }
    Ok(code)
}

/// `connected` means "takes sandboxes", so a draining machine is told from one that is gone by when it was last heard from
fn machine_status(node: &Value) -> &'static str {
    let connected = node["connected"] == true;
    if node["draining"] != true {
        return if connected { "connected" } else { "offline" };
    }
    let seen = text(node, "lastSeenAt").and_then(parse_time);
    if connected || seen.is_some_and(|seen| now_ms() - seen < MACHINE_SILENT_MS) {
        "draining"
    } else {
        "offline"
    }
}

/// kyora cloud's machines, their sizes, versions and load: an admin's view (anyone else gets none)
pub async fn nodes(ctx: &Ctx) -> Result<i32> {
    if !ctx.positionals.is_empty() {
        return Err(usage(format!(
            "nodes takes no arguments, got {}",
            ctx.positionals.join(" ")
        )));
    }
    if ctx.api.kind().await? != Kind::Platform {
        return Err(Error::failed(format!(
            "{} does not support nodes. Run `kyora vm health` to check capacity",
            ctx.api.url
        )));
    }
    let mut answer: Value = ctx
        .api
        .request("list machines", Method::GET, "/v1/nodes")
        .timeout(SHORT)
        .json()
        .await?;
    let machines = answer["nodes"]
        .as_array_mut()
        .map(std::mem::take)
        .unwrap_or_default();
    if ctx.json {
        print_json(&json!({ "nodes": machines }));
        return Ok(0);
    }
    if machines.is_empty() {
        println(
            "no machines listed: only admins see machines; `kyora vm regions` shows the room in each region",
        );
        return Ok(0);
    }
    let admin = machines.iter().any(|node| node.get("capacity").is_some());
    let regional = machines.iter().any(|node| node.get("region").is_some());
    let room = |node: &Value, name: &str, format: fn(f64) -> String| match (
        node["free"][name].as_f64(),
        node["capacity"][name].as_f64(),
    ) {
        (None, _) => "-".to_owned(),
        (Some(free), Some(total)) if admin => format!("{}/{}", format(free), format(total)),
        (Some(free), _) => format(free),
    };
    let row = |name: String, region: String, middle: [String; 4], last: [String; 3]| {
        let mut row = vec![name];
        row.extend(regional.then_some(region));
        row.extend(middle);
        row.extend(admin.then_some(last).into_iter().flatten());
        row
    };
    let titles = |titles: [&str; 4]| titles.map(str::to_owned);
    let mut rows = vec![row(
        "NAME".into(),
        "REGION".into(),
        titles(["STATUS", "VCPU FREE", "MEM FREE", "DISK FREE"]),
        ["SANDBOXES", "VERSION", "SEEN"].map(str::to_owned),
    )];
    for node in &machines {
        let or = |name: &str| node[name].as_str().unwrap_or("-").to_owned();
        let middle = [
            machine_status(node).to_owned(),
            room(node, "vcpus", number),
            room(node, "memoryMb", memory),
            room(node, "diskGb", |gb| format!("{}G", number(gb))),
        ];
        let running = node["running"].as_f64().map_or_else(|| "-".into(), number);
        rows.push(row(
            or("name"),
            or("region"),
            middle,
            [
                running,
                or("version"),
                relative_time(node["lastSeenAt"].as_str()),
            ],
        ));
    }
    table(&rows);
    let taking: Vec<&Value> = machines
        .iter()
        .filter(|node| node["connected"] == true && node["draining"] != true)
        .collect();
    let sum = |name: &str| {
        taking
            .iter()
            .filter_map(|node| node["free"][name].as_f64())
            .sum::<f64>()
    };
    println(format_args!(
        "{} of {} taking sandboxes · {} vCPU, {} RAM free",
        taking.len(),
        machines.len(),
        number(sum("vcpus")),
        memory(sum("memoryMb"))
    ));
    Ok(0)
}

/// kyora cloud's regions, the room in each, and where a create from here goes; `regions default <id>` makes one yours
pub async fn regions(ctx: &Ctx) -> Result<i32> {
    let default = match ctx.positionals() {
        [None, None, None] => None,
        [Some("default"), Some(id), None] if !id.is_empty() => {
            if id != "auto" && !is_region(id) {
                return Err(usage(
                    "regions default takes a region id, e.g. eu, or global",
                ));
            }
            Some(id)
        }
        _ => {
            return Err(usage(
                "usage: kyora vm regions, or kyora vm regions default <id>|global",
            ));
        }
    };
    if ctx.api.kind().await? != Kind::Platform {
        return Err(Error::failed(format!(
            "{} does not support regions. Use kyora cloud to choose a region",
            ctx.api.url
        )));
    }
    if let Some(id) = default {
        let region = if matches!(id, "auto" | "global") {
            Value::Null
        } else {
            id.into()
        };
        let answer: Value = ctx
            .api
            .request("set your region", Method::PUT, "/v1/me/region")
            .body_json(json!({ "region": region }))
            .timeout(SHORT)
            .json()
            .await?;
        if ctx.json {
            print_json(&json!({ "default": answer["region"] }));
        } else if let Some(region) = text(&answer, "region") {
            println(format_args!(
                "your creates go to {region} and only there; use --region to override, or --region global for automatic region selection"
            ));
        } else {
            println("regions are selected automatically unless you use --region or set a default");
        }
        return Ok(0);
    }
    let found: Value = ctx
        .api
        .request("list regions", Method::GET, "/v1/regions")
        .timeout(SHORT)
        .json()
        .await?;
    if ctx.json {
        print_json(&found);
        return Ok(0);
    }
    let you = &found["you"];
    let mut rows = vec![
        ["REGION", "NAME", "VCPU FREE", "MEM FREE", ""]
            .map(str::to_owned)
            .to_vec(),
    ];
    for region in found["regions"].as_array().into_iter().flatten() {
        let free = |name: &str| region["free"][name].as_f64().unwrap_or(0.0);
        let yours = (region["id"] == you["region"]).then(|| "← yours".to_owned());
        let data = text(region, "jurisdiction").map(|place| format!("data in {place}"));
        rows.push(vec![
            region["id"].as_str().unwrap_or_default().to_owned(),
            region["label"].as_str().unwrap_or_default().to_owned(),
            number(free("vcpus")),
            memory(free("memoryMb")),
            [yours, data]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" · "),
        ]);
    }
    table(&rows);
    if you["by"] == "your default" {
        let region = you["region"].as_str().unwrap_or_default();
        println(format_args!(
            "creates go to {region} and only there: your default (`kyora vm regions default global` to undo; --region global for one create)."
        ));
    } else {
        println("regions are selected automatically. --region <id> keeps a create in one region.");
    }
    Ok(0)
}

pub async fn usage_report(ctx: &Ctx) -> Result<i32> {
    if !ctx.positionals.is_empty() {
        return Err(usage("usage takes no arguments"));
    }
    let report: Value = ctx
        .api
        .request("account usage", Method::GET, "/v1/usage")
        .timeout(Duration::from_secs(60))
        .json()
        .await?;
    if ctx.json {
        print_line(&report);
        return Ok(0);
    }
    // an amount the server left out must not read as zero
    let money = |usd: &Value| {
        usd.as_f64()
            .map(|usd| format!("${}", fixed(usd, 2)))
            .ok_or_else(|| Error::failed("account usage: the server's report is incomplete"))
    };
    let login = report["account"]["login"].as_str().unwrap_or_default();
    let period = report["period"]["id"].as_str().unwrap_or_default();
    let total = money(&report["totalUsd"])?;
    let mut lines = vec![format!(
        "{login}, {period}: {total} estimated at list prices"
    )];
    let limit = &report["spendLimit"];
    let unlimited = limit.get("limitUsd").is_some_and(Value::is_null);
    if limit["enabled"] == true && !unlimited {
        let left = if limit["remainingUsd"].is_null() {
            String::new()
        } else {
            format!(", {} left", money(&limit["remainingUsd"])?)
        };
        let period = limit["period"].as_str().unwrap_or_default();
        lines.push(format!(
            "Monthly spend limit ({period}): {}{left}. Contact support@kyora.sh to raise it.",
            money(&limit["limitUsd"])?
        ));
    } else if limit.is_object() {
        lines.push("Monthly spend limit: off".into());
    }
    println(lines.join("\n"));
    Ok(0)
}
