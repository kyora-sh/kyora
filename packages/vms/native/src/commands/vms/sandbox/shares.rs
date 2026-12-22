use super::storage::is_bucket;
use super::{desktop, filled, is, rows, shown, text};
use crate::commands::vms::{Ctx, usage};
use crate::core::client::{Api, LONG, sandbox_path};
use crate::core::names::{resolve_destructive, resolve_target};
use crate::core::output::{Error, Result, note, print_json, println};
use crate::core::units::{parse_seconds, parse_time};
use reqwest::Method;
use serde_json::{Map, Value, json};

const CONTROL_TTL_SECONDS: u64 = 7200;
const MAX_TTL_SECONDS: u64 = 86_400;

fn word_of(text: &str, lengths: std::ops::RangeInclusive<usize>) -> bool {
    lengths.contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_share_id(text: &str) -> bool {
    text.strip_prefix("share_")
        .is_some_and(|id| word_of(id, 16..=16))
}

fn is_session(text: &str) -> bool {
    word_of(text, 1..=32) && text.starts_with(|first: char| first.is_ascii_alphanumeric())
}

/// without white space, and with something in it
fn is_solid(text: &str) -> bool {
    !text.is_empty() && !text.contains(char::is_whitespace)
}

/// `https://…#kctl_…`: the page and, in its fragment, the token
fn is_control_url(url: &str) -> bool {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    rest.and_then(|rest| rest.split_once("#kctl_"))
        .is_some_and(|(page, token)| is_solid(page) && !page.contains('#') && is_solid(token))
}

struct ControlLink {
    url: String,
    /// its id and end, when it is a durable one
    durable: Option<(String, String)>,
}

/// the answer's share, when it has all that a person needs to use the link and to end it
fn durable(answer: &Value) -> Option<ControlLink> {
    let share = &answer["share"];
    let field = |name: &str, valid: fn(&str) -> bool| {
        share[name]
            .as_str()
            .filter(|text| valid(text))
            .map(str::to_owned)
    };
    if !is(share, "control") {
        return None;
    }
    let end = field("expiresAt", |at| parse_time(at).is_some())?;
    Some(ControlLink {
        url: field("url", is_control_url)?,
        durable: Some((field("id", is_share_id)?, end)),
    })
}

/// a link to a desktop with full control: a durable one where the account has those, else the 60 s sign-in link
async fn control_link(api: &Api, id: &str, ttl: u64) -> Result<ControlLink> {
    let asked = json!({ "share": true, "ttlSeconds": ttl });
    let error = match desktop::open(api, id, asked).await {
        Ok(answer) => {
            return durable(&answer).ok_or_else(|| {
                Error::failed(format!("the server answered with an incomplete control link. If it made one, kyora vms share {id} --list shows it"))
            });
        }
        Err(error) => error,
    };
    let refused = |error: &Error| {
        error
            .api()
            .map(|error| (error.status, error.message.clone()))
    };
    if refused(&error).is_some_and(|(status, message)| {
        status == 400 && message.contains("{share: true} to share control")
    }) {
        return Err(Error::failed(
            "This kyora server is too old for durable control links. Update it, or sign in yourself with kyora vms desktop.",
        ));
    }
    if !error
        .api()
        .is_some_and(|error| error.is("control_links_not_enabled"))
    {
        return Err(error);
    }
    let link = desktop::open(api, id, json!({ "share": true })).await?;
    let login = format!("{}/_kyora/login#", shown(&link, "url"));
    match text(&link, "loginUrl") {
        Some(url) if url.strip_prefix(&login).is_some_and(is_solid) => Ok(ControlLink {
            url: url.to_owned(),
            durable: None,
        }),
        _ => Err(Error::failed(
            "the sandbox did not return a desktop sign-in link",
        )),
    }
}

async fn control(ctx: &Ctx) -> Result<i32> {
    let target = match ctx.positionals() {
        [Some(target), Some("screen"), None] if !target.is_empty() => target,
        _ => "",
    };
    let others = ctx
        .values
        .names()
        .any(|name| !matches!(name, "control" | "json" | "ttl"));
    if target.is_empty() || others {
        return Err(usage(
            "usage: kyora vms share <sandbox> screen --control [--ttl 2h] [--json]",
        ));
    }
    let ttl = lifetime(ctx)?;
    let id = resolve_target(&ctx.api, target).await?;
    let link = control_link(&ctx.api, &id, ttl.unwrap_or(CONTROL_TTL_SECONDS)).await?;
    match &link.durable {
        None => note(format_args!(
            "Durable control links aren't enabled for this account, so this link must be opened within 60 s{}. Anyone who opens it in time gets full control. End all desktop sessions with kyora vms desktop {id} --stop",
            if ttl.is_some() {
                " and --ttl did not apply"
            } else {
                ""
            }
        )),
        Some((share, end)) if !ctx.json => note(format_args!(
            "Anyone with this link has full control until {end}. End it with kyora vms share {id} --revoke {share}"
        )),
        Some(_) => {}
    }
    if ctx.json {
        let mut answer = json!({ "url": link.url, "control": true, "sandboxId": id });
        if let Some((share, end)) = link.durable {
            answer["id"] = share.into();
            answer["expiresAt"] = end.into();
        }
        print_json(&answer);
    } else {
        println(link.url);
    }
    Ok(0)
}

fn lifetime(ctx: &Ctx) -> Result<Option<u64>> {
    let ttl = ctx
        .values
        .text("ttl")
        .map(|ttl| parse_seconds(ttl, "--ttl"))
        .transpose()?;
    match ttl {
        Some(ttl) if ttl > MAX_TTL_SECONDS => Err(usage("share --ttl is at most 24h")),
        ttl => Ok(ttl),
    }
}

/// an absolute path that names one place, without `.`, `..` or doubled slashes
fn is_plain_path(path: &str) -> bool {
    path.strip_prefix('/')
        .is_some_and(|path| path.split('/').all(|part| !matches!(part, "" | "." | "..")))
}

/// what a share is to show and how, from the flags of a screen's
fn screen_options(ctx: &Ctx, stream: Option<&str>) -> Result<Map<String, Value>> {
    let given = |name: &str| ctx.values.text(name);
    let one_of = |name: &str, words: [&str; 2], message: &str| match given(name) {
        Some(value) if !words.contains(&value) => Err(usage(message)),
        value => Ok(value),
    };
    let (socket, xauthority) = (given("socket"), given("xauthority"));
    let screens = ["socket", "xauthority", "quality", "mode", "keys", "record"];
    if stream != Some("screen") && screens.iter().any(|name| given(name).is_some()) {
        return Err(usage(
            "--socket, --xauthority, --quality, --mode, --keys and --record are a screen share's",
        ));
    }
    let mode = one_of(
        "mode",
        ["vnc", "broadcast"],
        "--mode is vnc (the default: RFB for each viewer) or broadcast (encoded once, for an audience)",
    )?;
    let keys = one_of(
        "keys",
        ["masked", "full"],
        "--keys is masked (the default: that a key was pressed, never which) or full (the characters typed)",
    )?;
    if keys == Some("full") && mode == Some("vnc") {
        return Err(usage(
            "--keys full is a broadcast's: use it with --mode broadcast",
        ));
    }
    let record = given("record");
    if record.is_some() && mode == Some("vnc") {
        return Err(usage(
            "--record keeps a broadcast: use it with --mode broadcast (or no --mode)",
        ));
    }
    let record = recording(record, given("segment-seconds"))?;
    if xauthority.is_some() && socket.is_none() {
        return Err(usage("--xauthority needs --socket"));
    }
    for (flag, path, what) in [
        ("--socket", socket, "socket"),
        ("--xauthority", xauthority, "xauthority file"),
    ] {
        if path.is_some_and(|path| !is_plain_path(path)) {
            return Err(usage(format!(
                "{flag} takes the absolute path of the X server's {what}"
            )));
        }
    }
    let quality = one_of(
        "quality",
        ["high", "low"],
        "--quality is high (the default) or low",
    )?;

    let mut options = Map::new();
    if let Some(socket) = socket {
        let mut display = json!({ "socket": socket });
        if let Some(xauthority) = xauthority {
            display["xauthority"] = xauthority.into();
        }
        options.insert("display".into(), display);
    }
    if quality == Some("low") {
        options.insert("quality".into(), "low".into());
    }
    // a recording is a broadcast's: --record alone asks for one
    if let Some(mode) = mode.or(record.is_some().then_some("broadcast")) {
        options.insert("mode".into(), mode.into());
    }
    if let Some(keys) = keys {
        options.insert("keys".into(), keys.into());
    }
    if let Some(record) = record {
        options.insert("record".into(), record);
    }
    Ok(options)
}

/// a recording of the broadcast into one of your buckets, BUCKET or BUCKET/PREFIX, in segments of `segment` seconds
fn recording(record: Option<&str>, segment: Option<&str>) -> Result<Option<Value>> {
    let Some(record) = record else {
        return match segment {
            Some(_) => Err(usage("--segment-seconds goes with --record")),
            None => Ok(None),
        };
    };
    let segment = segment
        .map(|segment| {
            Some(segment)
                .filter(|text| text.len() <= 2 && text.bytes().all(|byte| byte.is_ascii_digit()))
                .and_then(|text| text.parse::<u8>().ok())
                .filter(|seconds| (2..=10).contains(seconds))
                .ok_or_else(|| {
                    usage(
                        "--segment-seconds is a whole number of seconds from 2 to 10 (default 10)",
                    )
                })
        })
        .transpose()?;
    let (bucket, prefix) = record.split_once('/').unwrap_or((record, ""));
    if !is_bucket(bucket) {
        return Err(usage(
            "--record takes a bucket of yours (kyora vms storage ls), and a prefix in it: BUCKET or BUCKET/PREFIX",
        ));
    }
    let mut recording = json!({ "bucket": bucket });
    if !prefix.is_empty() {
        recording["prefix"] = prefix.into();
    }
    if let Some(segment) = segment {
        recording["segmentSeconds"] = segment.into();
    }
    Ok(Some(recording))
}

fn print_share(share: &Value) {
    let what = if is(share, "control") {
        "control".to_owned()
    } else if share["stream"] == "tty" {
        format!("tty:{}", shown(share, "session"))
    } else if share["display"].is_object() {
        format!("screen:{}", shown(&share["display"], "socket"))
    } else {
        "screen".to_owned()
    };
    let when = |name: &str, value: &str, words: &'static str| {
        if share[name] == value { words } else { "" }
    };
    let recording = &share["recording"];
    let recorded = if recording.is_object() {
        format!(
            " (recording {}: {}/{})",
            shown(recording, "state"),
            shown(recording, "bucket"),
            shown(recording, "path")
        )
    } else {
        String::new()
    };
    println(format_args!(
        "{}  {what}{}{}{}{recorded}  {}",
        shown(share, "id"),
        when("quality", "low", " (low)"),
        when("mode", "broadcast", " (broadcast)"),
        when("keys", "full", " (keys full)"),
        shown(share, "expiresAt")
    ));
}

pub async fn share(ctx: &Ctx) -> Result<i32> {
    let values = &ctx.values;
    if let Some(name) = values
        .names()
        .find(|name| values.text(name).is_some_and(|text| text.trim().is_empty()))
    {
        return Err(usage(format!("--{name} needs a value")));
    }
    if values.has("control") {
        return control(ctx).await;
    }
    let [target, stream, extra] = ctx.positionals().map(filled);
    let (list, revoke) = (values.has("list"), values.text("revoke"));
    let manages = list || revoke.is_some();
    let clash = (list && revoke.is_some())
        || (manages && (stream.is_some() || values.text("ttl").is_some()));
    let Some(target) = target.filter(|_| extra.is_none() && !clash) else {
        return Err(usage(
            "usage: kyora vms share <sandbox> screen|tty:<session> [--ttl 2h], or --list, or --revoke <id>",
        ));
    };
    let session = stream.and_then(|stream| stream.strip_prefix("tty:"));
    if !manages && stream != Some("screen") && !session.is_some_and(is_session) {
        return Err(usage("share takes screen or tty:<existing-session>"));
    }
    let ttl = values
        .text("ttl")
        .map(|ttl| parse_seconds(ttl, "--ttl"))
        .transpose()?;
    let options = screen_options(ctx, stream)?;
    if ttl.is_some_and(|ttl| ttl > MAX_TTL_SECONDS) {
        return Err(usage("share --ttl is at most 24h"));
    }
    if revoke.is_some_and(|id| !is_share_id(id)) {
        return Err(usage("--revoke takes the share id from --list"));
    }
    let api = &ctx.api;
    if let Some(share) = revoke {
        let id = resolve_destructive(api, target).await?;
        let path = format!("{}/shares/{share}", sandbox_path(&id));
        api.request("revoke the sandbox share", Method::DELETE, path)
            .timeout(LONG)
            .send()
            .await?;
        if ctx.json {
            print_json(&json!({ "revoked": share }));
        } else {
            note(format_args!("ended {share}"));
        }
        return Ok(0);
    }
    let id = resolve_target(api, target).await?;
    let path = format!("{}/shares", sandbox_path(&id));
    if list {
        let listed: Value = api
            .request(
                "list sandbox shares",
                Method::GET,
                format!("{path}?control=1"),
            )
            .timeout(LONG)
            .json()
            .await?;
        if ctx.json {
            print_json(&listed);
        } else {
            rows(&listed, "shares").iter().for_each(print_share);
        }
        return Ok(0);
    }
    let mut body = Map::new();
    body.insert(
        "stream".into(),
        if session.is_some() { "tty" } else { "screen" }.into(),
    );
    if let Some(session) = session {
        body.insert("session".into(), session.into());
    }
    body.extend(options);
    if let Some(ttl) = ttl {
        body.insert("ttlSeconds".into(), ttl.into());
    }
    let share: Value = api
        .request("share the sandbox", Method::POST, path)
        .body_json(body.into())
        .timeout(LONG)
        .json()
        .await?;
    if ctx.json {
        print_json(&share);
    } else {
        println(shown(&share, "url"));
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_control_link_is_a_page_and_a_token() {
        for (url, valid) in [
            ("https://view.kyora.run/s#kctl_abc", true),
            ("http://127.0.0.1:1/s#kctl_a#b", true),
            ("https://view.kyora.run/s#kshare_abc", false),
            ("https://view.kyora.run/s#x#kctl_abc", false),
            ("https://#kctl_abc", false),
            ("https://view.kyora.run/s#kctl_", false),
            ("https://view.kyora.run/s#kctl_a b", false),
            ("ftp://view.kyora.run/s#kctl_abc", false),
        ] {
            assert_eq!(is_control_url(url), valid, "{url}");
        }
    }

    #[test]
    fn a_socket_path_names_one_place() {
        for (path, valid) in [
            ("/tmp/.X11-unix/X1", true),
            ("/", false),
            ("tmp/X1", false),
            ("/tmp//X1", false),
            ("/tmp/../X1", false),
            ("/tmp/", false),
        ] {
            assert_eq!(is_plain_path(path), valid, "{path}");
        }
    }
}
