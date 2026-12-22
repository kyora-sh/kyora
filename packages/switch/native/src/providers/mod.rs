pub mod agy;
pub mod claude;
pub mod codex;
pub mod grok;
pub mod muse;
pub mod opencode;

use crate::error::{Error, Result};
use crate::process::run;
use crate::quota::Quota;
use crate::renewal::Renewal;
use crate::types::{ProviderId, Snapshot};
use crate::web_session::Site;
use std::any::Any;
use std::collections::{BTreeMap, HashSet};

/// one agent CLI whose login can be stored and put back
pub trait Provider: Sync {
    fn id(&self) -> ProviderId;
    fn label(&self) -> &'static str;
    /// the pattern `pgrep -x` finds its processes by
    fn process_name(&self) -> &'static str;
    /// whether a node process with these arguments runs this CLI, for one installed as a Node.js script
    fn node_script(&self) -> Option<fn(&str) -> bool> {
        None
    }
    fn login_hint(&self) -> &'static str;
    /// where it keeps its login on this machine
    fn locations(&self) -> Vec<String>;
    /// the live login
    fn capture(&self) -> Result<Option<Snapshot>>;
    /// signs out on this machine; `outgoing` is the live login that was backed up
    fn forget(&self, outgoing: &Snapshot) -> Result<()>;
    /// puts a login live; the login as it is now when the CLI renewed it while confirming it
    fn restore(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>>;
    /// fails with what `restore` would refuse the login over, before a switch begins, changing nothing
    fn check_restore(&self, _snapshot: &Snapshot) -> Result<()> {
        Ok(())
    }
    /// `slot` names the slot the login was read from, when it is one
    fn quota(&self, snapshot: &Snapshot, slot: Option<&str>) -> Result<Quota>;
    fn quota_hint(&self) -> Option<&'static str> {
        None
    }
    /// the site whose browser session, which `web-login` keeps for a slot, it can use
    fn web_session(&self) -> Option<&'static Site> {
        None
    }
    /// when the access token expires
    fn expiry(&self, _snapshot: &Snapshot) -> Option<f64> {
        None
    }
    /// whether `refresh` can renew a stored login of it
    fn refreshes(&self) -> bool {
        false
    }
    fn refresh(&self, _snapshot: &Snapshot) -> Renewal {
        Err(format!("{} logins are not renewed here", self.label()))
    }
    /// how long before its access token expires the CLI renews a login, so a live one inside it is due
    fn renewal_margin(&self) -> f64 {
        0.0
    }
    /// whether a renewal of the live login can be written live, which is only done while the CLI is not running
    fn writes_renewal(&self) -> bool {
        false
    }
    fn write_renewal(&self, _renewed: &Snapshot) -> Result<()> {
        Err(Error::new(format!(
            "{} logins are not renewed here",
            self.label()
        )))
    }
    /// the login is one its own CLI renews and kyora-switch never does
    fn renews_itself(&self, _snapshot: &Snapshot) -> bool {
        false
    }
    /// a renewal of one slot written into another slot holding the same grant, keeping that slot's other credentials
    fn carry_renewal(&self, renewed: &Snapshot, onto: &Snapshot) -> Snapshot {
        Snapshot {
            identity: onto.identity.clone(),
            ..renewed.clone()
        }
    }
    /// the secret that tells one login (grant) from another of the same account: the refresh token, or a key
    fn grant(&self, snapshot: &Snapshot) -> Option<String>;
    /// the credential each stored file, or each login in a file, holds on its own
    fn file_grants(&self, _snapshot: &Snapshot) -> BTreeMap<String, String> {
        BTreeMap::new()
    }
    /// what a switch could otherwise hide: a variable that beats every slot, or two backends holding different logins
    fn notes(&self, _snapshot: Option<&Snapshot>) -> Vec<String> {
        Vec::new()
    }
    /// a load is refused while the CLI runs, without --force: it would keep or overwrite the login loaded under it
    fn loads_only_when_idle(&self) -> bool {
        false
    }
    /// the CLI's own lock on its login store, when it has one, held until it is dropped
    fn exclusive(&self) -> Result<Option<Box<dyn Any>>> {
        Ok(None)
    }
}

pub static PROVIDERS: [&dyn Provider; 6] = [
    &claude::Claude,
    &codex::Codex,
    &opencode::Opencode,
    &muse::Muse,
    &grok::Grok,
    &agy::Agy,
];

pub fn by_id(id: ProviderId) -> &'static dyn Provider {
    match id {
        ProviderId::Claude => &claude::Claude,
        ProviderId::Codex => &codex::Codex,
        ProviderId::Opencode => &opencode::Opencode,
        ProviderId::Muse => &muse::Muse,
        ProviderId::Grok => &grok::Grok,
        ProviderId::Agy => &agy::Agy,
    }
}

/// how many processes hold a CLI's login in memory, or why that could not be told
pub enum Sessions {
    Running(usize),
    Unknown(String),
}

impl Sessions {
    pub fn idle(&self) -> bool {
        matches!(self, Self::Running(0))
    }

    pub fn running(&self) -> bool {
        matches!(self, Self::Running(count) if *count > 0)
    }
}

/// the pid of a `ps` line that is node (or bun) running a script
fn runs_script(line: &str, script: fn(&str) -> bool) -> Option<&str> {
    let line = line.trim_start();
    let (pid, rest) = line.split_once(char::is_whitespace)?;
    let rest = rest.trim_start();
    let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let (executable, arguments) = rest.split_at(end);
    let numbered = !pid.is_empty() && pid.bytes().all(|byte| byte.is_ascii_digit());
    let named = matches!(
        executable.rsplit('/').next(),
        Some("node" | "nodejs" | "bun")
    );
    (numbered && named && script(arguments)).then_some(pid)
}

/// counts processes still holding this login in memory, matched on executable name, and for a CLI that may
/// run as a Node.js script, on node or bun processes running it. Only `pgrep`'s exit 1 means none: any other
/// failure is unknown, never idle
pub fn running_sessions(provider: &dyn Provider) -> Sessions {
    let pgrep = run(&["pgrep", "-x", provider.process_name()], None, None);
    let found = match pgrep.code {
        -1 => return Sessions::Unknown("pgrep could not be run".into()),
        0 => pgrep.stdout.as_str(),
        1 => "",
        code => return Sessions::Unknown(format!("pgrep failed (exit {code})")),
    };
    let mut pids: HashSet<&str> = found
        .lines()
        .map(str::trim)
        .filter(|pid| !pid.is_empty())
        .collect();
    let ps;
    if let Some(script) = provider.node_script() {
        ps = run(&["ps", "-A", "-o", "pid=,args="], None, None);
        match ps.code {
            -1 => return Sessions::Unknown("ps could not be run".into()),
            0 => pids.extend(
                ps.stdout
                    .lines()
                    .filter_map(|line| runs_script(line, script)),
            ),
            code => return Sessions::Unknown(format!("ps failed (exit {code})")),
        }
    }
    pids.remove(std::process::id().to_string().as_str());
    Sessions::Running(pids.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_node_processes_by_their_script() {
        let script = |arguments: &str| arguments.contains("cli.js");
        assert_eq!(
            runs_script("  12 /usr/bin/node /x/cli.js -p", script),
            Some("12")
        );
        assert_eq!(runs_script("12 bun cli.js", script), Some("12"));
        for line in [
            "12 vim cli.js",
            "12 node other.js",
            "x node cli.js",
            "12",
            "",
        ] {
            assert_eq!(runs_script(line, script), None, "{line}");
        }
    }
}
