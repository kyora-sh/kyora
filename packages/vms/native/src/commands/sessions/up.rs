use std::path::Path;

use serde_json::{Value, json};

use super::agents::{Agent, Conversation, Launch, Staged, session_root, sha256, write_atomic};
use super::attach::{last_lines, start_detached};
use super::paths::{PathMap, REMOTE_HOME, REMOTE_WORK, basename, is_mountable};
use super::state::{self, State};
use super::temp::TempDir;
use super::{absolute, cloud, git, iso, remote, slots};
use crate::commands::vms::stream;
use crate::commands::vms::transfer::{self, UploadOptions, history};
use crate::core::client::{Api, Kind};
use crate::core::config::{DEFAULT_URL, origin_of};
use crate::core::interrupt::Interrupt;
use crate::core::names::id_of;
use crate::core::output::{Error, Result, note, print_json, println};
use crate::core::sandboxes::{CreateOptions, Spec, queue_notes};
use crate::core::units::format_ms;

/// The agent's permission mode in the VM unless --permission-mode names one: nobody is there to
/// approve a tool call, and the VM is the boundary.
pub const PERMISSION_MODE: &str = "bypassPermissions";

/// a kyora-vmd's sandbox cap unless its key raises it
const VMD_TTL_S: u64 = 8 * 3600;

pub struct Options {
    pub repo: String,
    pub session: Option<String>,
    pub agent: Agent,
    pub name: Option<String>,
    pub spec: Spec,
    pub wait: u64,
    pub ttl_seconds: u64,
    pub prompt: Option<String>,
    pub permission_mode: String,
    pub model: Option<String>,
    pub checkpoint_seconds: u64,
    /// commits of history the VM gets; 0 for all of it
    pub git_depth: u64,
    /// the explicit, unsafe opt-in: this kyora-switch slot's login is copied into the VM
    pub copy_credentials: Option<String>,
    pub json: bool,
}

fn default_prompt(branch: &str) -> String {
    [
        &format!("You are now running unattended in a kyora cloud VM: the same repository at the same path, on branch {branch}."),
        "Continue the task from this conversation where it left off. Nobody is there to answer questions, so make reasonable decisions and note them.",
        &format!("Commit your work on {branch} as you reach milestones; it is synced back to the user's laptop from there."),
    ]
    .join(" ")
}

/// The untracked files the snapshot takes along, and so a pull request later. Those named like
/// secrets are singled out; Claude Code's personal settings, where tokens live, don't go at all.
struct Untracked {
    files: Vec<String>,
    secrets: Vec<String>,
    left_out: Vec<String>,
}

fn untracked(top: &str) -> Untracked {
    let mut all = git::listed(&["ls-files", "--others", "--exclude-standard", "-z"], top);
    all.sort();
    let (left_out, files): (Vec<String>, Vec<String>) = all.into_iter().partition(|file| {
        file == ".claude/settings.local.json" || file.ends_with("/.claude/settings.local.json")
    });
    let secrets = files.iter().filter(|file| is_secret(file)).cloned();
    Untracked {
        secrets: secrets.collect(),
        files,
        left_out,
    }
}

fn is_secret(file: &str) -> bool {
    let name = basename(file);
    name.starts_with(".env")
        || name.starts_with("id_")
        || [".pem", ".key"].iter().any(|end| name.ends_with(end))
        || name == ".mcp.json"
}

/// the copied login and the warning that goes with it, or nothing when kyora cloud's broker has one linked
async fn login(api: &Api, options: &Options, platform: bool) -> Result<Option<(Staged, String)>> {
    let agent = options.agent;
    if let Some(name) = &options.copy_credentials {
        let slot = format!("{}/{name}", agent.id());
        let found = slots::read(agent, name)?
            .ok_or_else(|| Error::failed(format!("no kyora-switch slot {slot}")))?;
        let warning = format!(
            "--unsafe-copy-credentials: the login in {slot} is readable by everything in the VM and may sign this laptop out. Revoke it if the VM ran code you do not trust."
        );
        return Ok(Some((agent.copied_credentials(&found.files)?, warning)));
    }
    if !platform {
        return Err(Error::failed(format!(
            "sessions require kyora cloud; set KYORA_VMS_URL to {DEFAULT_URL}, or pass --unsafe-copy-credentials <slot>"
        )));
    }
    if agent != Agent::Claude {
        return Err(Error::failed(format!(
            "{} sessions require --unsafe-copy-credentials <slot>",
            agent.label()
        )));
    }
    let is_usable = |login: &Value| {
        login["provider"] == "claude" && login["cloudOwned"] == true && login["state"] != "revoked"
    };
    if !cloud::list_credentials(api).await?.iter().any(is_usable) {
        return Err(Error::failed(
            "no Claude login linked: run `kyora session creds sync --slot <name>`",
        ));
    }
    Ok(None)
}

/// generated files into a temp dir, then up as one push
pub async fn push_files(
    api: &Api,
    id: &str,
    files: &[Staged],
    dest: &str,
    interrupt: Option<&Interrupt>,
) -> Result<()> {
    if files.is_empty() {
        return Ok(());
    }
    let tmp = TempDir::new("kyora-session-files-")?;
    for file in files {
        write_atomic(&tmp.join(&file.rel), &file.contents)?;
    }
    let listing = transfer::list_files(tmp.path(), false).await?;
    let token = interrupt.map(Interrupt::token);
    transfer::push(
        api,
        id,
        &listing,
        dest,
        &UploadOptions::default(),
        token,
        None,
    )
    .await?;
    Ok(())
}

/// what an `up` that fails takes back, the last made first
#[derive(Default)]
struct Undo {
    branch: Option<(String, String, String)>,
    session: Option<String>,
    sandbox: Option<String>,
}

impl Undo {
    async fn run(self, api: &Api) {
        if let Some(sandbox) = self.sandbox {
            let _ = api.destroy(&sandbox).await;
        }
        if let Some(session) = self.session {
            let _ = cloud::end_session(api, &session, "up failed").await;
        }
        if let Some((top, name, commit)) = self.branch {
            git::delete_branch(&top, &name, &commit);
        }
    }
}

/// what is known before anything is made
struct Trip<'a> {
    options: &'a Options,
    top: String,
    name: String,
    local: Conversation,
    platform: bool,
    login: Option<(Staged, String)>,
    untracked: Untracked,
}

pub async fn up(api: &Api, options: &Options) -> Result<i32> {
    let interrupt = Interrupt::new();
    let cwd = absolute(&options.repo);
    let top = git::repo_top(&cwd)?;
    let agent = options.agent;
    let local = agent.find(&cwd, &top, options.session.as_deref())?;
    if let Some(driven) = state::driven_from_cloud(&local.id)? {
        let (label, id, name) = (agent.label(), &local.id, driven.name());
        return Err(Error::failed(format!(
            "{label} session {id} already runs in the cloud as {name} (`kyora session status {name}`)"
        )));
    }
    let platform = api.kind().await? == Kind::Platform;
    let login = login(api, options, platform).await?;
    let name = options.name.clone().unwrap_or_else(|| {
        let random = uuid::Uuid::new_v4().simple().to_string();
        format!("s{}", &random[..6])
    });
    if !git::is_session_name(&name) {
        return Err(Error::failed(format!(
            "--name {name}: lowercase letters, digits, . _ - (at most 48)"
        )));
    }
    if git::rev_parse(&top, &git::branch_ref(&name)).is_some() {
        return Err(Error::failed(format!(
            "kyora/{name} exists already; pick another --name"
        )));
    }
    let trip = Trip {
        options,
        untracked: untracked(&top),
        top,
        name,
        local,
        platform,
        login,
    };
    let mut undo = Undo::default();
    match trip.go(api, &interrupt, &mut undo).await {
        Ok(()) => Ok(0),
        Err(error) => {
            undo.run(api).await;
            interrupt.code().map_or(Err(error), Ok)
        }
    }
}

impl Trip<'_> {
    async fn go(&self, api: &Api, interrupt: &Interrupt, undo: &mut Undo) -> Result<()> {
        let Self {
            options,
            top,
            name,
            local,
            ..
        } = self;
        let agent = options.agent;
        let root = session_root(&local.cwd, top).unwrap_or_else(|| top.clone());
        let head = git::git(&["symbolic-ref", "--quiet", "--short", "HEAD"], top);
        let upstream = Some(head.stdout.trim()).filter(|head| !head.is_empty());

        // 1. the working tree as a commit on kyora/<name>
        let message = format!("kyora session {name}: the working tree as it moved to the cloud");
        let snapshot = git::snapshot(top, &message, &self.untracked.left_out)?;
        git::create_branch(top, name, &snapshot.commit)?;
        undo.branch = Some((top.clone(), name.clone(), snapshot.commit.clone()));

        // 2. kyora cloud's record of it: who drives, and the session token for the broker
        let mut ttl = options.ttl_seconds;
        let created = if self.platform {
            let session = json!({
                "name": name,
                "agent": agent.id(),
                "agentSession": local.id,
                "repo": top,
                "branch": format!("kyora/{name}"),
                "base": snapshot.commit,
                "ttlSeconds": ttl,
            });
            let created = cloud::create_session(api, session).await?;
            undo.session = created["session"]["id"].as_str().map(str::to_owned);
            Some(created)
        } else {
            None
        };
        let session = undo.session.clone();
        let seconds = |seconds: u64| format_ms(seconds as f64 * 1000.0);
        if let Some(created) = &created {
            let most = created["limits"]["maxTtlSeconds"].as_u64().unwrap_or(ttl);
            if ttl > most {
                note(format_args!(
                    "--ttl {} is over what kyora cloud gives a session ({}); using that",
                    seconds(ttl),
                    seconds(most)
                ));
                ttl = most;
            }
        } else if ttl > VMD_TTL_S {
            note(format_args!(
                "--ttl {} exceeds the default limit; using {}",
                seconds(ttl),
                seconds(VMD_TTL_S)
            ));
            ttl = VMD_TTL_S;
        }
        let broker = created
            .as_ref()
            .filter(|_| self.login.is_none())
            .map(|created| {
                let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
                (
                    text(&created["broker"]["anthropic"]),
                    text(&created["token"]),
                )
            });

        // 3. the sandbox, the repo in it with kyora/<name> checked out, and history behind it
        let mut spec = options.spec.clone();
        spec.insert("ttlSeconds".into(), ttl.into());
        spec.insert("idleSeconds".into(), ttl.min(8 * 3600).into());
        spec.insert("labels".into(), json!({ "kyora.session": name }));
        if let Some(session) = &session {
            spec.insert("session".into(), session.as_str().into());
        }
        let queued = queue_notes(options.wait);
        let create = CreateOptions {
            wait: options.wait,
            cancel: Some(interrupt.token()),
            on_queued: Some(&queued),
        };
        let sandbox = api.create(&spec, &create).await?;
        let id = id_of(&sandbox);
        undo.sandbox = Some(id.to_owned());
        // recorded at once: the supervisor may then run as long as the session's TTL class lets it
        if let Some(session) = &session {
            cloud::update_session(api, session, json!({ "sandboxId": id })).await?;
        }
        note(format_args!(
            "{id}: pushing {top} at {} (kyora/{name})",
            git::short(Some(&snapshot.commit))
        ));
        self.push_tree(api, id, &snapshot.commit, interrupt).await?;

        // 4. the repo at the laptop's path, if the image lets it; the agent's CLI at the laptop's version
        let launch = Launch {
            prompt: "",
            permission_mode: &options.permission_mode,
            broker: None,
            config_args: &[],
            model: None,
        };
        let plan = agent.launch(local, &launch);
        let want = if is_mountable(&root) {
            &root
        } else {
            REMOTE_WORK
        };
        let health = broker
            .as_ref()
            .map(|(url, _)| format!("{}/v1/health", origin_of(url)));
        let setup = tokio::select! {
            () = interrupt.token().cancelled() => Err(Error::Interrupted),
            setup = stream::collect(api, id, remote::setup(want, &plan, health)) => setup,
        }?;
        if setup.code != 0 {
            let said = setup.error.unwrap_or_else(|| last_lines(&setup.stderr));
            return Err(Error::failed(format!(
                "setting up the session in {id} failed (exit {}): {said}",
                setup.code
            )));
        }
        let is_same = want == root && setup.stdout.contains("mode=same-path");
        let map = PathMap {
            local: root.clone(),
            remote: if is_same { &root } else { REMOTE_WORK }.to_owned(),
        };
        if !is_same {
            note(format_args!(
                "{id}'s image can't put the repo at {root}: it stays at {REMOTE_WORK}, and the conversation's paths are rewritten to match (and back on pull)"
            ));
        }

        // 5. the conversation and the project's portable config into the VM's HOME
        let ignored = |rel: &str| git::git(&["check-ignore", "-q", "--", rel], top).ok;
        let mut tree = git::listed(
            &[
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
            ],
            top,
        );
        let mut seen = std::collections::HashSet::new();
        tree.retain(|file| seen.insert(file.clone()));
        let config = agent.config(local, &map, &ignored, &tree);
        let mut files = agent.stage(local, &map)?;
        files.extend(config.files);
        if let Some((login, _)) = &self.login {
            files.push(Staged::new(login.rel.as_str(), login.contents.as_slice()));
        }
        push_files(api, id, &files, REMOTE_HOME, Some(interrupt)).await?;

        // 6. the supervisor: the agent, checkpoints, the export; it outlives this command
        let prompt = options
            .prompt
            .clone()
            .unwrap_or_else(|| default_prompt(&format!("kyora/{name}")));
        let launch = Launch {
            prompt: &prompt,
            broker: broker.as_ref().map(|(url, token)| (&**url, &**token)),
            config_args: &config.args,
            model: options.model.as_deref(),
            ..launch
        };
        let (file, extra) = agent.export_paths(local, &map);
        let reports = created
            .as_ref()
            .and_then(|created| Some((created["api"].as_str()?, created["token"].as_str()?)));
        let mut supervisor = remote::supervisor(&remote::Supervisor {
            cwd: &map.to_remote(&local.cwd),
            branch: &git::branch_ref(name),
            base: &snapshot.commit,
            file: &file,
            extra: extra.as_deref(),
            checkpoint_seconds: options.checkpoint_seconds,
            api: reports,
            plan: &agent.launch(local, &launch),
            timeout_seconds: ttl,
        });
        let exec = start_detached(api, id, &mut supervisor).await?;
        let mode = if is_same { "same-path" } else { "mapped" };
        if let Some(session) = &session {
            let running =
                json!({ "execId": exec, "state": "running", "driver": "cloud", "mode": mode });
            cloud::update_session(api, session, running).await?;
        }

        let mut state = json!({
            "version": 1,
            "name": name,
            "id": session.as_deref().unwrap_or(id),
            "url": api.url,
            "repo": top,
            "agent": agent.id(),
            "agentSession": local.id,
            "local": { "id": local.id, "file": local.file, "extra": local.extra, "hash": std::fs::read(&local.file).ok().map(sha256) },
            "remoteFiles": { "file": file, "extra": extra },
            "map": { "local": map.local, "remote": map.remote },
            "mode": mode,
            "base": snapshot.commit,
            "head": snapshot.parent,
            "upstream": upstream,
            "sandbox": id,
            "exec": exec,
            "driver": "cloud",
        });
        if self.platform && self.login.is_none() {
            state["slots"] = state::fingerprints().into();
        }
        state["createdAt"] = iso().into();
        state["pulledAt"] = Value::Null;
        state["stoppedAt"] = Value::Null;
        let state = State(state.as_object().cloned().unwrap_or_default());
        state.save()?;
        *undo = Undo::default();
        self.report(&state, &map, ttl, &config.dropped);
        Ok(())
    }

    /// the repo's files and history: what the snapshot took, so without the untracked paths it left out
    async fn push_tree(
        &self,
        api: &Api,
        id: &str,
        commit: &str,
        interrupt: &Interrupt,
    ) -> Result<()> {
        let dir = Path::new(&self.top);
        let token = Some(interrupt.token());
        let mut listing = transfer::list_files(dir, true).await?;
        listing.retain(|rel| !self.untracked.left_out.iter().any(|left| left == rel));
        let depth = self.options.git_depth;
        let options = history::HistoryOptions {
            depth: (depth > 0).then_some(depth),
            base: None,
            max_bytes: history::git_max()?,
            at: Some(history::At {
                commit: commit.to_owned(),
                branch: git::branch_ref(&self.name),
            }),
        };
        let history = history::prepare(dir, &mut listing, &options, token).await?;
        let upload = UploadOptions::default();
        transfer::push(api, id, &listing, REMOTE_WORK, &upload, token, None).await?;
        history::install(api, id, &history, REMOTE_WORK, token).await?;
        Ok(())
    }

    fn report(&self, state: &State, map: &PathMap, ttl: u64, dropped: &[String]) {
        let Self {
            options, untracked, ..
        } = self;
        let name = &self.name;
        let warning = self.login.as_ref().map(|(_, warning)| warning);
        if options.json {
            print_json(&json!({
                "session": state.0,
                "dropped": dropped,
                "warning": warning,
                "untracked": untracked.files,
                "secrets": untracked.secrets,
                "leftOut": untracked.left_out,
            }));
        } else {
            let place = if map.is_same() {
                format!("at {}", map.local)
            } else {
                format!("at {REMOTE_WORK}, paths mapped")
            };
            println(format_args!(
                "{name}: {} session {} runs in {} on kyora/{name} ({place})",
                options.agent.label(),
                self.local.id,
                state.sandbox()
            ));
            let logins = if self.platform {
                "login credentials stay out of the VM"
            } else {
                "credentials copied into the VM"
            };
            println(format_args!(
                "  ttl {} · checkpoint every {} · {logins}",
                format_ms(ttl as f64 * 1000.0),
                format_ms(options.checkpoint_seconds as f64 * 1000.0)
            ));
            if !dropped.is_empty() {
                println(format_args!(
                    "  left out of the VM's config:\n    - {}",
                    dropped.join("\n    - ")
                ));
            }
            if !untracked.left_out.is_empty() {
                println(format_args!(
                    "  left here, untracked and personal: {}",
                    untracked.left_out.join(", ")
                ));
            }
            let files = &untracked.files;
            if !files.is_empty() {
                let more = match files.len().saturating_sub(20) {
                    0 => String::new(),
                    more => format!("\n    … and {more} more"),
                };
                println(format_args!(
                    "  untracked files that went up (on kyora/{name} now, and in a --pr):\n    {}{more}",
                    files[..files.len().min(20)].join("\n    ")
                ));
            }
            println(format_args!(
                "  kyora session attach {name}   watch it\n  kyora session status {name}   where it stands\n  kyora session pull {name}     its commits and conversation back here (--stop ends it, --pr opens a PR)"
            ));
        }
        if let Some(warning) = warning {
            note(warning);
        }
        if !untracked.secrets.is_empty() {
            note(format_args!(
                "untracked files that look like secrets went up with the snapshot: {}. They are in the VM and on kyora/{name}, and `pull --pr` would push them; add them to .gitignore (then `kyora session pull {name} --stop` and `up` again), or delete them from kyora/{name} before a --pr",
                untracked.secrets.join(", ")
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_told_by_their_names() {
        for file in [
            ".env",
            "a/.env.local",
            "k/x.pem",
            "x.key",
            ".ssh/id_rsa",
            "a/.mcp.json",
        ] {
            assert!(is_secret(file), "{file}");
        }
        for file in ["env", "a.env", "id_x/readme", "x.keys", "my.mcp.json"] {
            assert!(!is_secret(file), "{file}");
        }
    }
}
