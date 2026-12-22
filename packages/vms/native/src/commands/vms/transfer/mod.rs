mod extract;
mod fs;
pub mod history;
mod pack;
mod pull;
mod push;
mod sdk;
mod tar;
mod windows_names;

pub use fs::failed as file_error;
pub use pack::{LOCAL_ONLY, Listing, id as file_id, list_files, open as open_unlinked};
pub use pull::{PullOptions, Pulled, pull};
pub use push::{UploadOptions, push};
pub use sdk::is_transient;
#[expect(unused_imports, reason = "for sessions and mcp")]
pub use {
    extract::Check,
    pack::{Git, GitOptions, git},
    pull::extract_tar,
    push::Pushed,
};

use super::exec::{WORK, remote_path};
use super::{Ctx, usage};
use crate::core::args::Values;
use crate::core::config::env;
use crate::core::interrupt::Interrupt;
use crate::core::names::resolve_target;
use crate::core::net::{NetworkWait, Policy};
use crate::core::output::{FAILED, Result, note, print_json, println};
use crate::core::units::{format_bytes, format_duration, positive_int, quoted};
use history::{HistoryOptions, git_max, grouped};
use kyora::transfers::MAX_SHARDS;
use serde_json::{Map, Value, json};
use std::path::PathBuf;

/// `--shards`, and KYORA_VMS_PARTS_IN_FLIGHT for trying more (or fewer) parts in flight than the default
pub fn upload_options(values: &Values) -> Result<UploadOptions> {
    let mut options = UploadOptions::default();
    if let Some(shards) = values.text("shards") {
        let shards = positive_int(shards, "--shards")?;
        if shards > MAX_SHARDS as u64 {
            return Err(usage(format!("--shards takes at most {MAX_SHARDS}")));
        }
        options.shards = Some(shards as usize);
    }
    let parts = env("KYORA_VMS_PARTS_IN_FLIGHT").map(|parts| parts.trim().to_owned());
    if let Some(parts) = parts.filter(|parts| !parts.is_empty()) {
        let parts = positive_int(&parts, "KYORA_VMS_PARTS_IN_FLIGHT")?;
        if parts > 32 {
            return Err(usage("KYORA_VMS_PARTS_IN_FLIGHT takes at most 32"));
        }
        options.parts_in_flight = Some(parts as usize);
    }
    Ok(options)
}

/// `--git` and what bounds it; None when none of them was given
pub fn history_options(values: &Values) -> Result<Option<HistoryOptions>> {
    let (depth, base) = (values.text("git-depth"), values.text("git-base"));
    if !values.has("git") && depth.is_none() && base.is_none() {
        return Ok(None);
    }
    if values.has("no-git") {
        return Err(usage(
            "--git sends the history git has, so it does not go with --no-git",
        ));
    }
    let max_bytes = git_max()?;
    let depth = depth
        .map(|depth| positive_int(depth, "--git-depth"))
        .transpose()?;
    let unfit = |base: &&str| base.trim().is_empty() || base.trim().starts_with('-');
    if let Some(base) = base.filter(unfit) {
        return Err(usage(format!(
            "--git-base takes a commit or ref, such as origin/main, not {}",
            quoted(base)
        )));
    }
    Ok(Some(HistoryOptions {
        depth,
        base: base.map(|base| base.trim().to_owned()),
        max_bytes,
        at: None,
    }))
}

/// the first few of a list, and how many more there are
pub fn summarize(items: &[String]) -> String {
    const SHOWN: usize = 5;
    let shown = items[..items.len().min(SHOWN)].join(", ");
    match items.len().saturating_sub(SHOWN) {
        0 => shown,
        more => format!("{shown} and {more} more"),
    }
}

/// says what of a download did not land; true when that is anything the archive held
pub fn report_pull(pulled: &Pulled) -> bool {
    let entries = |items: &[String], what: &str| {
        let ending = if items.len() == 1 { "y" } else { "ies" };
        format!("{} {what}{ending}", items.len())
    };
    let (refused, failed) = (&pulled.refused, &pulled.failed);
    if !refused.is_empty() {
        note(format_args!(
            "refused {} from {}: {}",
            entries(refused, "unsafe entr"),
            pulled.path,
            summarize(refused)
        ));
    }
    if !failed.is_empty() {
        note(format_args!(
            "could not write {} from {}: {}",
            entries(failed, "entr"),
            pulled.path,
            summarize(failed)
        ));
    }
    if !pulled.skipped.is_empty() {
        note(format_args!("skipped {}", summarize(&pulled.skipped)));
    }
    !refused.is_empty() || !failed.is_empty()
}

/// a path from the command line, made absolute; on Windows `C:..\out` starts at that drive's own directory
pub fn local(path: &str) -> Result<PathBuf> {
    let path = std::path::absolute(if path.is_empty() { "." } else { path })?;
    Ok(fs::resolve(&path, ""))
}

/// `kyora vms push <id> [dir]`
pub async fn push_verb(ctx: &Ctx) -> Result<i32> {
    let [target, dir, extra] = ctx.positionals();
    let Some(target) = target.filter(|target| !target.is_empty() && extra.is_none()) else {
        return Err(usage("usage: kyora vms push <id> [dir] [--dest /work]"));
    };
    let dir = local(dir.unwrap_or("."))?;
    let dest = remote_path(ctx.values.text("dest").unwrap_or(WORK))?;
    let upload = upload_options(&ctx.values)?;
    let options = history_options(&ctx.values)?;
    let interrupt = Interrupt::new();
    let cancel = Some(interrupt.token());
    let mut history = None;
    let pushed = async {
        let mut listing = list_files(&dir, !ctx.values.has("no-git")).await?;
        if let Some(options) = &options {
            history = Some(history::prepare(&dir, &mut listing, options, cancel).await?);
        }
        let id = resolve_target(&ctx.api, target).await?;
        let pushed = push(&ctx.api, &id, &listing, &dest, &upload, cancel, None).await?;
        if !pushed.warnings.is_empty() {
            note(format_args!("packing: {}", summarize(&pushed.warnings)));
        }
        let setup = match &history {
            Some(history) => Some(history::install(&ctx.api, &id, history, &dest, cancel).await?),
            None => None,
        };
        Ok((listing, pushed, setup))
    }
    .await;
    let (listing, pushed, setup) = match pushed {
        Ok(pushed) => pushed,
        Err(error) => {
            if let Some(code) = interrupt.code() {
                return Ok(code);
            }
            if let Some(hint) = history.and_then(|history| history.hint(&error)) {
                note(hint);
            }
            return Err(error);
        }
    };
    if ctx.json {
        let mut report = pushed.server.clone();
        report.insert("sent".into(), pushed.sent.into());
        report.insert("files".into(), listing.mode.as_str().into());
        report.insert("rawBytes".into(), listing.bytes.into());
        report.extend(pushed.shape());
        if let Some(history) = &history {
            let mut event = history.event();
            let ms = setup.map(|setup| setup.as_millis() as u64);
            event.insert("durationMs".into(), ms.into());
            report.insert("git".into(), event.into());
        }
        print_json(&report);
        return Ok(0);
    }
    let parts = pushed.parts.filter(|parts| *parts > 1);
    println(format_args!(
        "uploaded {} entries ({} on the wire{}{}, {} raw) to {dest}{} in {}",
        grouped(pushed.entries.unwrap_or(listing.len() as u64)),
        format_bytes(pushed.sent),
        parts
            .map(|parts| format!(" in {parts} parts"))
            .unwrap_or_default(),
        if pushed.shards > 1 {
            format!(" over {} shards", pushed.shards)
        } else {
            String::new()
        },
        format_bytes(listing.bytes),
        history
            .map(|history| format!(" with git history {}", history.describe()))
            .unwrap_or_default(),
        format_duration(pushed.duration + setup.unwrap_or_default())
    ));
    Ok(0)
}

/// `kyora vms pull <id> <path>...`
pub async fn pull_verb(ctx: &Ctx) -> Result<i32> {
    let (Some(target), paths) = (ctx.positionals.first(), ctx.positionals.get(1..)) else {
        return Err(usage(
            "usage: kyora vms pull <id> <path>\u{2026} [--to dir]",
        ));
    };
    let paths = paths.unwrap_or_default();
    if target.is_empty() || paths.is_empty() {
        return Err(usage(
            "usage: kyora vms pull <id> <path>\u{2026} [--to dir]",
        ));
    }
    let api = &ctx.api;
    let id = resolve_target(api, target).await?;
    let paths = paths
        .iter()
        .map(|path| remote_path(path))
        .collect::<Result<Vec<_>>>()?;
    let to = local(ctx.values.text("to").unwrap_or("."))?;
    let to_text = to.display().to_string();
    let interrupt = Interrupt::new();
    let cancel = Some(interrupt.token());
    let policy = Policy::from_env(None);
    let network = NetworkWait::new(api, policy);
    let options = PullOptions {
        cancel,
        retry: Some((policy, &network)),
        check: None,
    };
    let mut results: Vec<Value> = Vec::new();
    let mut code = 0;
    let mut gone: Option<String> = None;
    for path in &paths {
        if gone.is_some() {
            note(format_args!("{path}: not tried, {id} has ended"));
            results.push(json!({ "path": path, "error": "sandbox_gone" }));
            continue;
        }
        let error = match pull(api, &id, path, &to, &options).await {
            Ok(pulled) => {
                if report_pull(&pulled) {
                    code = FAILED;
                }
                if !ctx.json {
                    println(format_args!(
                        "pulled {path} \u{2192} {to_text} ({} entries, {}) in {}",
                        pulled.written.len(),
                        format_bytes(pulled.received),
                        format_duration(pulled.duration)
                    ));
                }
                let mut result = Map::from_iter([
                    ("path".to_owned(), json!(path)),
                    ("to".to_owned(), json!(to_text)),
                    ("entries".to_owned(), json!(pulled.entries)),
                    ("bytes".to_owned(), json!(pulled.received)),
                    ("written".to_owned(), json!(pulled.written)),
                    ("refused".to_owned(), json!(pulled.refused)),
                    ("failed".to_owned(), json!(pulled.failed)),
                ]);
                if pulled.ranged {
                    result.insert("ranged".to_owned(), true.into());
                }
                results.push(result.into());
                continue;
            }
            Err(error) => error,
        };
        if let Some(code) = interrupt.code() {
            return Ok(code);
        }
        let missing = error.status() == Some(404);
        if missing {
            gone = api.ended(&id, cancel).await;
            if let Some(code) = interrupt.code() {
                return Ok(code);
            }
        }
        let (reason, code_name) = match &gone {
            Some(gone) => (format!("not downloaded, {gone}"), "sandbox_gone".to_owned()),
            None if missing => (
                "not found in the sandbox".to_owned(),
                "not_found".to_owned(),
            ),
            None => (error.to_string(), error.to_string()),
        };
        note(format_args!("{path}: {reason}"));
        results.push(json!({ "path": path, "error": code_name }));
        code = FAILED;
    }
    if ctx.json {
        print_json(&json!({ "downloads": results }));
    }
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_path_starts_at_the_current_directory_or_its_drives() {
        let here = std::env::current_dir().unwrap();
        assert_eq!(local("a/../b/.").unwrap(), here.join("b"));
        assert_eq!(local("").unwrap(), here);
        if cfg!(windows) {
            let drive = &here.to_string_lossy()[..2];
            let out = local(&format!("{drive}..\\out")).unwrap();
            assert_eq!(out, here.with_file_name("out"));
        }
    }
}
