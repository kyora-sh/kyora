use super::die;
use crate::backoff::record_renewal;
use crate::env::{self, note, println};
use crate::error::Result;
use crate::history::{begin_switch, record_switch};
use crate::json::Value;
use crate::providers::{Provider, Sessions, running_sessions};
use crate::store::{
    self, Backup, LOCK_TIMEOUT, READ_TIMEOUT, Slot, Written, check_name, mark_live, read_slot,
    read_snapshot, with_lock, write_backup, write_snapshot,
};
use crate::sync::{grant_fingerprint, sync_live, sync_now, take_back, warn_owned};
use crate::types::{Snapshot, scrub};
use std::io::{BufRead, IsTerminal};

pub const CLOUD_TAG: &str = "  (kyora cloud)";

fn no_slot(provider: &dyn Provider, name: &str) -> String {
    format!("no {} slot \"{name}\"", provider.id().name())
}

/// a slot that has to be there
fn existing(provider: &dyn Provider, name: &str) -> Result<Slot> {
    match read_slot(provider.id(), check_name(name)?)? {
        Some(slot) => Ok(slot),
        None => die(no_slot(provider, name)),
    }
}

fn warn_notes(provider: &dyn Provider, snapshot: &Snapshot) {
    for message in provider.notes(Some(snapshot)) {
        note(message);
    }
}

/// after a switch, a CLI that runs still holds the old token in memory
fn warn_running(provider: &dyn Provider) {
    let label = provider.label();
    match running_sessions(provider) {
        Sessions::Running(0) => {}
        Sessions::Running(_) => note(format!(
            "{label} is running: restart it, the old token is already in memory"
        )),
        Sessions::Unknown(why) => note(format!(
            "could not tell whether {label} is running ({why}): if it is, restart it, the old token is already in memory"
        )),
    }
}

/// refuses to change the login of a CLI that would keep its own while it runs
fn check_idle(provider: &dyn Provider, force: bool, would: &str, anyway: &str) -> Result<()> {
    if force || !provider.loads_only_when_idle() {
        return Ok(());
    }
    let label = provider.label();
    match running_sessions(provider) {
        Sessions::Running(0) => Ok(()),
        Sessions::Running(_) => die(format!(
            "{label} is running and would {would}: quit it first, or --force {anyway} anyway"
        )),
        Sessions::Unknown(why) => die(format!(
            "could not tell whether {label} is running ({why}): quit it first, or --force {anyway} anyway"
        )),
    }
}

pub fn save(provider: &dyn Provider, name: &str, force: bool) -> Result<()> {
    let id = provider.id();
    let captured = || match provider.capture()? {
        Some(snapshot) => Ok(snapshot),
        None => die(format!(
            "{} is not logged in: {}",
            provider.label(),
            provider.login_hint()
        )),
    };
    captured()?;
    check_name(name)?;
    let snapshot = with_lock(id, LOCK_TIMEOUT, || {
        let snapshot = captured()?;
        let previous = read_slot(id, name)?;
        if previous.is_some_and(|slot| slot.is_cloud_owned()) {
            if !force {
                return die(format!(
                    "\"{name}\" is in use by kyora cloud. {} first; --force saves anyway",
                    take_back(name)
                ));
            }
            note(format!(
                "\"{name}\" stays marked as kyora cloud's: `kyora session creds return --slot {name}` will see the slot changed here and leave it alone without --force"
            ));
        }
        begin_switch(id);
        // the live login, saved: the next sync finds in the slot that login's own past
        let grant = grant_fingerprint(provider, &snapshot);
        let written = Written {
            live: grant.clone(),
            renewed_from: None,
        };
        write_snapshot(name, &snapshot, written)?;
        record_renewal(id, grant.as_deref(), None)?;
        record_switch(id, Some(name));
        Ok(snapshot)
    })?;
    println(format!(
        "saved {} \"{name}\": {}",
        id.name(),
        snapshot.identity.describe()
    ));
    println(format!("  {}", store::slot_dir(id, name)?.display()));
    warn_notes(provider, &snapshot);
    Ok(())
}

/// a load of a slot kyora cloud's broker owns: refused without --force, noted with it
fn check_cloud_owned(provider: &dyn Provider, slot: &Slot, force: bool, noted: bool) -> Result<()> {
    let name = &slot.name;
    if !slot.is_cloud_owned() {
        return Ok(());
    }
    if !force {
        return die(format!(
            "\"{name}\" is in use by kyora cloud. {} first; --force loads it anyway and may sign out the cloud session",
            take_back(name)
        ));
    }
    if !noted {
        note(format!(
            "loading \"{name}\" while it is in use by kyora cloud may sign out {} or the cloud session",
            provider.label()
        ));
    }
    Ok(())
}

pub fn load(provider: &dyn Provider, name: &str, force: bool) -> Result<()> {
    let slot = existing(provider, name)?;
    check_cloud_owned(provider, &slot, force, false)?;
    let snapshot = with_lock(provider.id(), LOCK_TIMEOUT, || {
        let _login = provider.exclusive()?;
        switch_to(provider, name, force, slot.is_cloud_owned())
    })?;
    println(format!(
        "{} → \"{name}\": {}",
        provider.id().name(),
        snapshot.identity.describe()
    ));
    warn_notes(provider, &snapshot);
    warn_running(provider);
    Ok(())
}

/// puts a slot's login live, under every lock; `noted` when its use by kyora cloud was already said
fn switch_to(provider: &dyn Provider, name: &str, force: bool, noted: bool) -> Result<Snapshot> {
    let id = provider.id();
    check_cloud_owned(provider, &existing(provider, name)?, force, noted)?;
    check_idle(provider, force, "keep or overwrite its login", "loads")?;
    let state = sync_now(provider)?;
    warn_owned(provider, &state);
    let synced = state.synced.as_deref();
    let incoming = match &state.active {
        Some(active) if synced == Some(name) => active.clone(),
        _ => match read_snapshot(id, name)? {
            Some(stored) => stored,
            None => return die(no_slot(provider, name)),
        },
    };
    provider.check_restore(&incoming)?;
    if let Some(outgoing) = &state.active {
        let backup = write_backup(outgoing, Backup::Load)?;
        if let Some(synced) = synced {
            note(format!(
                "synced {} \"{synced}\" from the live login before switching away",
                id.name()
            ));
        } else if state.live.is_none() {
            note(format!(
                "the login you just replaced ({}) was in no slot; it is in {}",
                outgoing.identity.describe(),
                backup.display()
            ));
        }
    }

    begin_switch(id);
    let renewed = match provider.restore(&incoming) {
        Ok(renewed) => renewed,
        Err(error) => {
            // a restore that left the live login as it was: the switch never happened, so it ends on the login still live
            let files = |snapshot: &Option<Snapshot>| {
                snapshot.as_ref().map(|snapshot| snapshot.files.clone())
            };
            if provider
                .capture()
                .is_ok_and(|now| files(&now) == files(&state.active))
            {
                record_switch(id, state.live.as_ref().map(|slot| slot.name.as_str()));
            }
            return Err(error);
        }
    };
    record_switch(id, Some(name));
    // the slot holds the live login now: what the next sync finds in it is that login's own past
    let live = grant_fingerprint(provider, renewed.as_ref().unwrap_or(&incoming));
    if let Some(renewed) = renewed {
        let written = Written {
            live,
            renewed_from: None,
        };
        if let Err(error) = write_snapshot(name, &renewed, written) {
            note(format!(
                "{} renewed the login, but \"{name}\" could not be written ({}): `{} {} save {name}` stores the live login",
                id.name(),
                scrub(&error.message),
                env::program(),
                id.name()
            ));
        }
    } else if let Some(live) = live {
        mark_live(id, name, &live)?;
    }
    Ok(incoming)
}

pub fn list(provider: &dyn Provider, json: bool) -> Result<()> {
    let state = sync_live(provider, READ_TIMEOUT)?;
    let id = provider.id().name();
    warn_owned(provider, &state);
    if json {
        let shown = state.slots.iter().map(|slot| {
            let identity = slot.identity.shown();
            Value::Object(
                Slot {
                    identity,
                    ..slot.clone()
                }
                .fields(),
            )
        });
        env::print_json(&shown.collect::<Vec<_>>());
        return Ok(());
    }
    if state.slots.is_empty() {
        let program = env::program();
        println(format!(
            "no {id} slots yet: run `{program} {id} save <slot>` while logged in"
        ));
    }
    let live = state.live.as_ref().map(|slot| slot.name.as_str());
    for slot in &state.slots {
        println(format!(
            "{} {}{}{}",
            env::pad(&slot.name, 8),
            slot.identity.describe(),
            if slot.is_cloud_owned() { CLOUD_TAG } else { "" },
            if live == Some(&slot.name) {
                "  (active)"
            } else {
                ""
            }
        ));
    }
    Ok(())
}

pub fn clear(provider: &dyn Provider, force: bool) -> Result<()> {
    let id = provider.id();
    let outgoing = with_lock(id, LOCK_TIMEOUT, || {
        let _login = provider.exclusive()?;
        check_idle(provider, force, "write its login back", "signs out")?;
        // the live login's latest tokens go into its slot first, so the slot keeps what the CLI last rotated to
        let state = sync_now(provider)?;
        let Some(outgoing) = &state.active else {
            return Ok(None);
        };
        warn_owned(provider, &state);
        let backup = write_backup(outgoing, Backup::Load)?;
        if state.live.is_none() {
            note(format!(
                "{} was in no slot; it is in {}",
                outgoing.identity.describe(),
                backup.display()
            ));
        }
        begin_switch(id);
        provider.forget(outgoing)?;
        record_switch(id, None);
        Ok(state.active)
    })?;
    let hint = provider.login_hint();
    let Some(outgoing) = outgoing else {
        println(format!("{} is already signed out: {hint}", id.name()));
        return Ok(());
    };
    println(format!(
        "{} signed out locally: {}",
        id.name(),
        outgoing.identity.describe()
    ));
    println(format!(
        "  the account keeps its session, so a saved slot still loads; {hint} for another one"
    ));
    warn_notes(provider, &outgoing);
    warn_running(provider);
    Ok(())
}

/// asks on stdout; no answer is a no
fn confirmed(question: &str) -> bool {
    env::print(question);
    let mut answer = String::new();
    let read = std::io::stdin().lock().read_line(&mut answer);
    read.is_ok() && answer.trim().eq_ignore_ascii_case("y")
}

pub fn remove(provider: &dyn Provider, name: &str, yes: bool) -> Result<()> {
    let id = provider.id();
    let slot = existing(provider, name)?;
    if !yes {
        if !std::io::stdin().is_terminal() {
            return die(format!(
                "refusing to delete {} \"{name}\" without --yes",
                id.name()
            ));
        }
        if !confirmed(&format!("delete {} slot \"{name}\"? [y/N] ", id.name())) {
            println("cancelled");
            return Ok(());
        }
    }
    let removed = with_lock(id, LOCK_TIMEOUT, || {
        let current = existing(provider, name)?;
        store::remove_slot(id, name)?;
        Ok(current)
    })?;
    println(format!("deleted {} \"{name}\"", id.name()));
    if slot.is_cloud_owned() || removed.is_cloud_owned() {
        note(format!(
            "kyora cloud still holds \"{name}\": `kyora session creds rm --slot {name}` deletes it there"
        ));
    }
    Ok(())
}

pub fn rename(provider: &dyn Provider, from: &str, to: &str) -> Result<()> {
    let id = provider.id();
    with_lock(id, LOCK_TIMEOUT, || {
        if existing(provider, from)?.is_cloud_owned() {
            return die(format!(
                "\"{from}\" is in use by kyora cloud; {} first",
                take_back(from)
            ));
        }
        if read_slot(id, check_name(to)?)?.is_some() {
            return die(format!("{} slot \"{to}\" already exists", id.name()));
        }
        store::rename_slot(id, from, to)
    })?;
    println(format!("renamed {} \"{from}\" to \"{to}\"", id.name()));
    Ok(())
}
