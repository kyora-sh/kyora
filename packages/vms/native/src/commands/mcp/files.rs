//! local paths: a tool reads and writes in the server's directory only

use super::tools::{Answer, Context, input, refuse};
use crate::commands::publish::is_private;
use crate::commands::vms::transfer::{self, Listing};
use std::collections::HashSet;
use std::fs::symlink_metadata;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// `path` when no part of it below the server's directory is private or a symlink
fn check(cwd: &Path, path: &Path) -> Answer<()> {
    let Ok(rest) = path.strip_prefix(cwd) else {
        let is_elsewhere = path.components().next() != cwd.components().next();
        return refuse(if is_elsewhere {
            "local paths must stay inside the server directory"
        } else {
            "choose a project path inside the server directory"
        });
    };
    let mut current = cwd.to_owned();
    for part in rest.components() {
        if is_private(&part.as_os_str().to_string_lossy()) {
            return refuse("choose a project path inside the server directory");
        }
        current.push(part);
        if symlink_metadata(&current).is_ok_and(|stats| stats.is_symlink()) {
            return refuse("local paths cannot follow symlinks");
        }
    }
    Ok(())
}

/// a local path an argument names, relative to the server's directory
pub fn local(cwd: &Path, path: &str) -> Answer<PathBuf> {
    let path = input(transfer::local(path))?;
    check(cwd, &path)?;
    Ok(path)
}

/// what an upload of `dir` sends: no private files, and none that is another one by the time it is read
pub async fn project_files(context: &Context, dir: &Path, git: bool) -> Answer<Listing> {
    let mut listing = transfer::list_files(dir, git).await?;
    let is_open = |path: &str| !path.split('/').any(is_private);
    listing.retain(is_open);
    for path in &listing.behind_links {
        let mut parts = path.strip_prefix(dir).unwrap_or(path).components();
        if !parts.any(|part| is_private(&part.as_os_str().to_string_lossy())) {
            check(&context.cwd, path.parent().unwrap_or(path))?;
        }
    }
    let mut checked = HashSet::new();
    for entry in listing.entries.iter() {
        let parent = entry.abs.parent().unwrap_or(&entry.abs);
        if checked.insert(parent) {
            check(&context.cwd, parent)?;
        }
    }
    for entry in Arc::make_mut(&mut listing.entries) {
        entry.verify_identity = true;
    }
    Ok(listing)
}
