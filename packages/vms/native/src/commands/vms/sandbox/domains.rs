use super::{filled, is, padded, rows, shown, text, width};
use crate::commands::vms::{Ctx, usage};
use crate::core::client::{SHORT, encode};
use crate::core::output::{Result, json as print_line, println};
use reqwest::Method;
use serde_json::{Value, json};

const USAGE: &str = "usage:
  kyora vms domain add <hostname> --to <label> [--dcv http|txt]   serve a public URL name on your hostname
  kyora vms domain add <hostname> --page <name> [--dcv http|txt]  serve a public page (kyora publish) there
  kyora vms domain ls                                             your custom domains
  kyora vms domain status <hostname>                              current status and missing DNS records
  kyora vms domain rm <hostname>                                  remove it (its certificate goes too)";

fn table(records: &[Value], needed: fn(&Value) -> &'static str) -> Vec<String> {
    let widest = |name: &str| {
        records
            .iter()
            .map(|record| width(&shown(record, name)))
            .max()
            .unwrap_or(0)
    };
    let (kind, name, value) = (widest("type"), widest("name"), widest("value"));
    let mut lines = Vec::new();
    for record in records {
        let line = format!(
            "  {}  {}  {}  {}",
            padded(&shown(record, "type"), kind),
            padded(&shown(record, "name"), name),
            padded(&shown(record, "value"), value),
            needed(record)
        );
        lines.push(line.trim_end().to_owned());
        if let Some(note) = text(record, "note") {
            lines.push(format!("  {}  {note}", " ".repeat(kind)));
        }
    }
    lines
}

/// the records not in place yet, as the public DNS showed them
fn print_missing(domain: &Value) {
    let missing = rows(domain, "missing");
    if missing.is_empty() {
        return;
    }
    println("\nMissing:");
    for line in table(&missing, |_| "") {
        println(line);
    }
}

/// the DNS records to add, the one that matters first
fn print_records(domain: &Value) {
    let needed = |record: &Value| {
        if is(record, "required") {
            "required"
        } else {
            "optional"
        }
    };
    let (required, optional): (Vec<Value>, Vec<Value>) = rows(domain, "records")
        .into_iter()
        .partition(|record| is(record, "required"));
    println(format_args!(
        "\nAdd {} at your DNS provider:",
        if required.len() == 1 {
            "this record"
        } else {
            "these records"
        }
    ));
    for line in table(&required, needed) {
        println(line);
    }
    if !optional.is_empty() {
        println("\nOptional:");
        for line in table(&optional, needed) {
            println(line);
        }
    }
}

fn summary(domain: &Value) -> String {
    let mut state = shown(domain, "status");
    if !is(domain, "attached") {
        state.push_str(", detached");
    }
    if is(domain, "blocked") {
        state.push_str(", blocked by kyora");
    }
    format!(
        "{} → {} ({state})",
        shown(domain, "hostname"),
        shown(domain, "label")
    )
}

/// custom domains for public URLs: your hostname, CNAMEd to kyora, serves one of your public names or pages
pub async fn domain(ctx: &Ctx) -> Result<i32> {
    let [action, hostname, extra] = ctx.positionals();
    let action = filled(action)
        .filter(|_| extra.is_none())
        .ok_or_else(|| usage(USAGE))?;
    let [to, page, dcv] = ["to", "page", "dcv"].map(|flag| ctx.values.text(flag));
    if action != "add" && (to.is_some() || page.is_some() || dcv.is_some()) {
        return Err(usage(format!(
            "domain {action} takes no --to, --page or --dcv\n{USAGE}"
        )));
    }
    if matches!(action, "ls" | "list") {
        return match hostname {
            Some(_) => Err(usage(USAGE)),
            None => list(ctx).await,
        };
    }
    let hostname = filled(hostname).ok_or_else(|| usage(USAGE))?;
    let path = format!("/v1/domains/{}", encode(hostname));
    match action {
        "add" => add(ctx, hostname).await,
        "status" => {
            let domain: Value = ctx
                .api
                .request(format!("status of {hostname}"), Method::GET, path)
                .timeout(SHORT)
                .json()
                .await?;
            print_status(ctx, &domain);
            Ok(0)
        }
        "rm" | "remove" => {
            ctx.api
                .request(format!("remove {hostname}"), Method::DELETE, path)
                .timeout(SHORT)
                .send()
                .await?;
            if ctx.json {
                print_line(&json!({ "removed": true, "hostname": hostname }));
            }
            Ok(0)
        }
        _ => Err(usage(format!(
            "unknown domain action \"{action}\"\n{USAGE}"
        ))),
    }
}

async fn list(ctx: &Ctx) -> Result<i32> {
    let answer: Value = ctx
        .api
        .request("list custom domains", Method::GET, "/v1/domains")
        .timeout(SHORT)
        .json()
        .await?;
    let domains = rows(&answer, "domains");
    if ctx.json {
        print_line(&json!({ "domains": domains }));
    } else if domains.is_empty() {
        println("no custom domains yet: kyora vms domain add <hostname> --to <label>");
    }
    for domain in domains.iter().filter(|_| !ctx.json) {
        println(format_args!(
            "{}  {}  {}{}",
            shown(domain, "hostname"),
            shown(domain, "label"),
            shown(domain, "status"),
            if is(domain, "attached") {
                ""
            } else {
                "  detached"
            }
        ));
    }
    Ok(0)
}

async fn add(ctx: &Ctx, hostname: &str) -> Result<i32> {
    let [to, page, dcv] = ["to", "page", "dcv"].map(|flag| ctx.values.text(flag));
    if to.is_some() && page.is_some() {
        return Err(usage(format!(
            "domain add takes --to or --page, not both\n{USAGE}"
        )));
    }
    let mut body = json!({ "hostname": hostname });
    match (filled(page), filled(to)) {
        (Some(page), _) => body["page"] = page.into(),
        (None, Some(label)) => body["label"] = label.into(),
        (None, None) => {
            return Err(usage(format!(
                "domain add needs --to <label>, one of your public URL names (kyora vms expose --list), or --page <name>, one of your public pages (kyora pages ls)\n{USAGE}"
            )));
        }
    }
    if let Some(dcv) = dcv {
        if !matches!(dcv, "http" | "txt") {
            return Err(usage(
                "--dcv takes http (the default: nothing to add but the TXT and the CNAME) or txt",
            ));
        }
        body["dcv"] = dcv.into();
    }
    let domain: Value = ctx
        .api
        .request(format!("add {hostname}"), Method::POST, "/v1/domains")
        .body_json(body)
        .timeout(SHORT)
        .json()
        .await?;
    if ctx.json {
        print_line(&domain);
        return Ok(0);
    }
    println(summary(&domain));
    if domain["status"] == "active" {
        println(shown(&domain, "url"));
        return Ok(0);
    }
    print_records(&domain);
    println("");
    if domain["status"] == "unverified" {
        println("The TXT record verifies your ownership.");
    }
    println(format_args!(
        "Then check: kyora vms domain status {}",
        shown(&domain, "hostname")
    ));
    println(
        "The certificate is issued once the CNAME resolves, usually within minutes (DNS caches can make it longer).",
    );
    Ok(0)
}

fn print_status(ctx: &Ctx, domain: &Value) {
    if ctx.json {
        return print_line(domain);
    }
    let active = domain["status"] == "active";
    let (reason, why) = (text(domain, "reason"), text(domain, "why"));
    println(summary(domain));
    if let Some(reason) = reason.filter(|_| !active) {
        println(format_args!("  {reason}"));
    }
    if let Some(why) = why.filter(|_| why != reason) {
        println(format_args!("  {why}"));
    }
    if is(domain, "stale") {
        println("  (status unavailable; showing the last known status)");
    }
    if active && is(domain, "serving") {
        println(shown(domain, "url"));
    }
    print_missing(domain);
    if !active && !is(domain, "blocked") {
        print_records(domain);
    }
}
