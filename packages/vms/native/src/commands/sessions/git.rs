use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

use super::temp::TempDir;
use crate::commands::vms::transfer::LOCAL_ONLY;
use crate::core::output::{Error, Result};

/// A session's history lives on its own branch, `kyora/<name>`. Going up, the working tree becomes
/// one commit on top of HEAD, made through a throwaway index, so the user's own index and files
/// are never touched. Coming back, only that branch is ever moved, and only forward.
const QUIET: [&str; 6] = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "advice.detachedHead=false",
    "-c",
    "commit.gpgSign=false",
];

/// variables that would send git somewhere other than the repo at hand
const REDIRECTS: [&str; 7] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
];

/// the ref the VM's supervisor makes its checkpoints on, which its export's bundle carries
const CHECKPOINT_REF: &str = "refs/kyora/checkpoint";

pub struct Ran {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

fn command(args: &[&str], dir: &str) -> Command {
    let mut command = Command::new("git");
    command
        .args(["-c", "core.fsmonitor=false"])
        .args(args)
        .current_dir(dir)
        // no index.lock from a refresh, which would block the user's own git, and no prompt
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    command
}

pub fn finish(command: &mut Command) -> Ran {
    match command.stdin(Stdio::null()).output() {
        Ok(output) => Ran {
            ok: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        },
        Err(error) => Ran {
            ok: false,
            stdout: String::new(),
            stderr: error.to_string(),
        },
    }
}

/// git on what the repository holds
fn local(args: &[&str], dir: &str) -> Command {
    let mut command = command(args, dir);
    command.envs(LOCAL_ONLY);
    command
}

pub fn git(args: &[&str], dir: &str) -> Ran {
    finish(&mut local(args, dir))
}

/// git that may use a transport: to push to origin, and to fetch from a bundle
pub fn git_remote(args: &[&str], dir: &str) -> Ran {
    finish(&mut command(args, dir))
}

fn checked(ran: Ran, args: &[&str], what: &str) -> Result<String> {
    if ran.ok {
        return Ok(ran.stdout);
    }
    let said = ran.stderr.lines().find(|line| !line.trim().is_empty());
    Err(Error::failed(match said {
        Some(said) => format!("{what}: {said}"),
        None => format!("{what}: git {} failed", args[0]),
    }))
}

/// git with none of the user's hooks
fn run(args: &[&str], dir: &str, what: &str) -> Result<String> {
    checked(git(&[&QUIET, args].concat(), dir), args, what)
}

pub fn branch_ref(name: &str) -> String {
    format!("refs/heads/kyora/{name}")
}

/// where the VM's tip waits when the branch can't be moved to it
fn remote_ref(name: &str) -> String {
    format!("refs/kyora/{name}-remote")
}

/// a session name as it goes into a branch, kept short and plain
pub fn is_session_name(name: &str) -> bool {
    let plain = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    name.len() <= 48
        && name.bytes().next().is_some_and(plain)
        && name
            .bytes()
            .all(|byte| plain(byte) || b"._-".contains(&byte))
}

pub fn repo_top(dir: &str) -> Result<String> {
    let what = format!("{dir} is not in a git repository");
    if !Path::new(dir).is_dir() {
        return Err(Error::failed(format!("{what}: no such directory")));
    }
    let top = run(&["rev-parse", "--show-toplevel"], dir, &what)?;
    Ok(top.trim().to_owned())
}

pub fn rev_parse(top: &str, rev: &str) -> Option<String> {
    let commit = format!("{rev}^{{commit}}");
    let ran = git(&["rev-parse", "--verify", "--quiet", &commit], top);
    Some(ran.stdout.trim().to_owned()).filter(|sha| ran.ok && !sha.is_empty())
}

/// the paths a NUL-separated listing names
pub fn listed(args: &[&str], top: &str) -> Vec<String> {
    let ran = git(args, top);
    if !ran.ok {
        return Vec::new();
    }
    ran.stdout
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect()
}

pub struct Snapshot {
    pub commit: String,
    /// HEAD it sits on; None in a repo without commits
    pub parent: Option<String>,
}

/// The working tree as a commit on top of HEAD, like `git stash create` but with untracked files
/// (not ignored ones, nor those in `leave_out`) in it too. The index it is built in is a copy of
/// the user's, which only saves hashing unchanged files again.
pub fn snapshot(top: &str, message: &str, leave_out: &[String]) -> Result<Snapshot> {
    let tmp = TempDir::new("kyora-session-index-")?;
    let index = tmp.join("index");
    let own = run(
        &["rev-parse", "--git-path", "index"],
        top,
        "finding the index",
    )?;
    let _ = fs::copy(Path::new(top).join(own.trim()), &index);
    let parent = rev_parse(top, "HEAD");
    // a fallback when nobody configured who commits, so commit-tree can't fail on that
    let anonymous: Vec<&str> = [
        ("GIT_AUTHOR_IDENT", "GIT_AUTHOR"),
        ("GIT_COMMITTER_IDENT", "GIT_COMMITTER"),
    ]
    .into_iter()
    .filter(|(kind, _)| !git(&["var", kind], top).ok)
    .map(|(_, prefix)| prefix)
    .collect();
    let aside = |args: &[&str], what: &str| {
        let mut command = local(&[&QUIET, args].concat(), top);
        for name in REDIRECTS {
            command.env_remove(name);
        }
        command.env("GIT_INDEX_FILE", &index);
        for prefix in &anonymous {
            command.env(format!("{prefix}_NAME"), "kyora session");
            command.env(format!("{prefix}_EMAIL"), "session@kyora.invalid");
        }
        checked(finish(&mut command), args, what)
    };
    let excluded: Vec<String> = leave_out
        .iter()
        .map(|path| format!(":(top,exclude,literal){path}"))
        .collect();
    let mut add = vec!["add", "--all", "--", ":/"];
    add.extend(excluded.iter().map(String::as_str));
    aside(&add, "adding the working tree")?;
    let tree = aside(&["write-tree"], "writing the tree")?;
    let mut commit = vec!["commit-tree", tree.trim()];
    if let Some(parent) = &parent {
        commit.extend(["-p", parent]);
    }
    commit.extend(["-m", message]);
    let commit = aside(&commit, "committing the working tree")?;
    Ok(Snapshot {
        commit: commit.trim().to_owned(),
        parent,
    })
}

/// creates kyora/<name> at `commit`; the empty old value makes git refuse one that exists
pub fn create_branch(top: &str, name: &str, commit: &str) -> Result<()> {
    let log = format!("kyora session {name}: snapshot of the working tree");
    run(
        &["update-ref", "-m", &log, &branch_ref(name), commit, ""],
        top,
        &format!("creating kyora/{name} (it may exist already)"),
    )?;
    Ok(())
}

/// deletes a ref only while it still points at `commit`
fn delete_ref(top: &str, name: &str, commit: &str) {
    git(
        &[&QUIET[..], &["update-ref", "-d", name, commit]].concat(),
        top,
    );
}

pub fn delete_branch(top: &str, name: &str, commit: &str) {
    delete_ref(top, &branch_ref(name), commit);
}

/// every branch some worktree of this repo has checked out
fn checked_out(top: &str) -> Result<HashSet<String>> {
    let worktrees = run(
        &["worktree", "list", "--porcelain"],
        top,
        "listing worktrees",
    )?;
    Ok(worktrees
        .lines()
        .filter_map(|line| Some(line.strip_prefix("branch ")?.trim().to_owned()))
        .collect())
}

/// The VM's work out of its bundle, as --json tells it. Fetched beside the branch first; then
/// kyora/<name> moves forward when it is still an ancestor and no worktree has it checked out.
/// Otherwise the branch stays, and the VM's tip waits for the user to merge it.
pub fn import(top: &str, bundle: &str, name: &str) -> Result<Value> {
    let branch = branch_ref(name);
    let holding = remote_ref(name);
    let heads = run(
        &["bundle", "list-heads", bundle],
        top,
        "reading the session's bundle",
    )?;
    let has_checkpoint = heads
        .lines()
        .any(|line| line.split(' ').nth(1) == Some(CHECKPOINT_REF));
    let source = if has_checkpoint {
        CHECKPOINT_REF
    } else {
        &branch
    };
    let fetched = "fetching the session's commits from the bundle";
    let refspec = format!("+{source}:{holding}");
    let fetch = [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        bundle,
        &refspec,
    ];
    checked(
        git_remote(&[&QUIET[..], &fetch].concat(), top),
        &fetch,
        fetched,
    )?;
    let tip = rev_parse(top, &holding)
        .ok_or_else(|| Error::failed(format!("{fetched}: {holding} is not a commit")))?;
    let local = rev_parse(top, &branch);
    if local.as_ref() == Some(&tip) {
        delete_ref(top, &holding, &tip);
        return Ok(json!({ "kind": "unchanged", "ref": branch, "commit": tip }));
    }
    let is_forward = local
        .as_ref()
        .is_none_or(|local| git(&["merge-base", "--is-ancestor", local, &tip], top).ok);
    let is_busy = checked_out(top)?.contains(&branch);
    let range = local
        .as_ref()
        .map_or_else(|| tip.clone(), |local| format!("{local}..{tip}"));
    let commits: u64 = run(&["rev-list", "--count", &range], top, "counting commits")?
        .trim()
        .parse()
        .unwrap_or_default();
    if is_forward && !is_busy {
        let from = local.unwrap_or_default();
        let log = format!("kyora session {name}: fast-forward to the VM's commits");
        // a branch moved between the check and here is left alone
        run(
            &["update-ref", "-m", &log, &branch, &tip, &from],
            top,
            &format!("moving kyora/{name}"),
        )?;
        delete_ref(top, &holding, &tip);
        return Ok(
            json!({ "kind": "fast-forward", "ref": branch, "from": from, "commit": tip, "commits": commits }),
        );
    }
    let reason = if is_forward {
        "checked-out"
    } else {
        "diverged"
    };
    Ok(
        json!({ "kind": "kept-remote", "ref": holding, "branch": branch, "commit": tip, "commits": commits, "reason": reason }),
    )
}

pub fn short(sha: Option<&str>) -> &str {
    match sha {
        Some(sha) if !sha.is_empty() => sha.get(..12).unwrap_or(sha),
        _ => "-",
    }
}

/// what an import did, for a person
pub fn describe(import: &Value, name: &str) -> String {
    let commit = short(import["commit"].as_str());
    let commits = match import["commits"].as_u64().unwrap_or_default() {
        1 => "1 commit".to_owned(),
        count => format!("{count} commits"),
    };
    match import["kind"].as_str() {
        Some("unchanged") => format!("kyora/{name}: no new commits (at {commit})"),
        Some("fast-forward") => format!("kyora/{name}: fast-forwarded {commits} to {commit}"),
        _ => {
            let why = if import["reason"] == "checked-out" {
                format!("kyora/{name} is checked out, so it was left alone")
            } else {
                format!("kyora/{name} has commits the VM doesn't")
            };
            let holding = import["ref"].as_str().unwrap_or_default();
            format!(
                "{why}; the VM's {commits} are at {holding} ({commit}). Merge them with: git merge {holding}"
            )
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn only_what_asks_for_a_transport_fetches_what_a_partial_clone_lacks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let ran = |args: &[&str], dir: &str| {
            let ran = run(args, dir, "arranging").unwrap_or_else(|_| panic!("git {args:?}"));
            ran.trim().to_owned()
        };
        let origin = format!("{root}/origin");
        ran(&["init", "--quiet", "-b", "main", &origin], root);
        fs::write(format!("{origin}/a.txt"), "a\n").unwrap();
        ran(&["config", "uploadpack.allowFilter", "true"], &origin);
        ran(
            &["config", "uploadpack.allowAnySHA1InWant", "true"],
            &origin,
        );
        let made = snapshot(&origin, "first", &[]).unwrap();
        ran(&["update-ref", "refs/heads/main", &made.commit], &origin);

        let url = format!("file://{origin}");
        let clone = [
            "clone",
            "--quiet",
            "--no-checkout",
            "--filter=blob:none",
            &url,
            "clone",
        ];
        assert!(!git(&clone, root).ok);
        assert!(git_remote(&clone, root).ok);
        let clone = format!("{root}/clone");
        let read = ["cat-file", "-p", "HEAD:a.txt"];
        assert!(!git(&read, &clone).ok);
        assert_eq!(git_remote(&read, &clone).stdout, "a\n");
        assert!(git(&read, &clone).ok);
    }
}
