use crate::env;
use crate::error::{Kind, Result};
use crate::history::sha256;
use crate::providers::Provider;
use crate::providers::agy::{is_reference, same_form};
use crate::store::{
    self, Backup, Slot, Written, list_slots, read_snapshot, with_lock, write_backup, write_snapshot,
};
use crate::types::{ProviderId, Snapshot};
use std::time::Duration;

/// how the live login and the slots stand
pub struct LiveState {
    pub active: Option<Snapshot>,
    pub slots: Vec<Slot>,
    pub synced: Option<String>,
    /// the slot holding the live login
    pub live: Option<Slot>,
    /// the live login is the grant of a slot kyora cloud's broker owns: nothing was written to it
    pub skipped: Option<String>,
    /// several slots have the live login's email and none its token: none of them was written
    pub ambiguous: Vec<String>,
    /// the live login differs from its slot, and another kyora-switch held the slots: the next sync copies it
    pub busy: bool,
    /// the live login holds the grant a renewal in its slot spent: the slot is newer, so nothing was written to it
    pub spent: bool,
}

/// the same fingerprint kyora session computes: it never reveals the secret
pub fn grant_fingerprint(provider: &dyn Provider, snapshot: &Snapshot) -> Option<String> {
    let secret = provider
        .grant(snapshot)
        .filter(|secret| !secret.is_empty())?;
    Some(sha256(&format!("kyora-slot:{secret}"))[..24].to_owned())
}

/// the slot that holds the live login, by grant first: the slot whose stored login has the live refresh token
/// (or key), or one kyora cloud's broker owns whose marker names it. Only then by account, only among slots
/// kyora cloud doesn't own, and only when one slot has it: two logins of one email are two grants, and an
/// email match would copy one over the other
fn find_live(provider: &dyn Provider, active: &Snapshot, all: &[Slot]) -> Result<Option<Slot>> {
    let slots: Vec<&Slot> = all
        .iter()
        .filter(|slot| same_form(&slot.identity, &active.identity))
        .collect();
    if let Some(live) = grant_fingerprint(provider, active) {
        let mut matches = Vec::new();
        for slot in &slots {
            let marker = slot
                .cloud_owned
                .as_ref()
                .and_then(|marker| marker.get("fingerprint")?.as_str());
            let held = || -> Result<bool> {
                let stored = read_snapshot(provider.id(), &slot.name)?;
                Ok(stored.is_some_and(|stored| {
                    grant_fingerprint(provider, &stored).as_ref() == Some(&live)
                }))
            };
            if marker == Some(live.as_str()) || held()? {
                matches.push(*slot);
            }
        }
        // in a slot the broker owns as well as in one of the laptop's, the broker's wins: nothing writes it
        let owned = matches.iter().find(|slot| slot.is_cloud_owned());
        if let Some(found) = owned.or(matches.first()) {
            return Ok(Some((*found).clone()));
        }
    }
    let by_account = same_account(&slots, active);
    let any = is_reference(active.provider, &active.identity);
    Ok(match by_account[..] {
        [only] => Some(only.clone()),
        [first, ..] if any => Some(first.clone()),
        _ => None,
    })
}

/// the slots kyora cloud doesn't own that have the live login's account; an account reference holds no login,
/// so it never counts as the slot of one
fn same_account<'a>(slots: &[&'a Slot], active: &Snapshot) -> Vec<&'a Slot> {
    let Some(account) = active.identity.key().filter(|account| !account.is_empty()) else {
        return Vec::new();
    };
    let reference = is_reference(active.provider, &active.identity);
    let same = |slot: &&&'a Slot| {
        !slot.is_cloud_owned()
            && slot.identity.key() == Some(account)
            && (reference || !is_reference(slot.provider, &slot.identity))
    };
    slots.iter().filter(same).copied().collect()
}

/// a copy of the live login to make into its slot
struct Copy {
    stored: Option<Snapshot>,
    live: Option<String>,
}

fn read_live(provider: &dyn Provider) -> Result<(LiveState, Option<Copy>)> {
    let active = provider.capture()?;
    let slots = list_slots(provider.id())?;
    let mut state = LiveState {
        active,
        slots,
        synced: None,
        live: None,
        skipped: None,
        ambiguous: Vec::new(),
        busy: false,
        spent: false,
    };
    let Some(active) = &state.active else {
        return Ok((state, None));
    };
    let Some(slot) = find_live(provider, active, &state.slots)? else {
        let all: Vec<&Slot> = state.slots.iter().collect();
        let same = same_account(&all, active);
        if same.len() > 1 {
            state.ambiguous = same.into_iter().map(|slot| slot.name.clone()).collect();
        }
        return Ok((state, None));
    };
    let mut copy = None;
    if slot.is_cloud_owned() {
        state.skipped = Some(slot.name.clone());
    } else if !is_reference(active.provider, &active.identity) {
        let stored = read_snapshot(provider.id(), &slot.name)?;
        let live = grant_fingerprint(provider, active);
        if stored
            .as_ref()
            .is_some_and(|stored| stored.files == active.files)
        {
            // already current
        } else if live.is_some() && slot.renewed_from == live {
            // copying the live login back would put the spent token over its renewal
            state.spent = true;
        } else {
            copy = Some(Copy { stored, live });
        }
    }
    state.live = Some(slot);
    Ok((state, copy))
}

fn write_copy(provider: &dyn Provider, mut state: LiveState, copy: Copy) -> Result<LiveState> {
    let (Some(active), Some(slot)) = (&state.active, &state.live) else {
        return Ok(state);
    };
    if let Some(stored) = &copy.stored {
        // a token rotation can't be told from a fresh login of the same email, so what the slot held stays
        // recoverable, in the sync backups
        let held = grant_fingerprint(provider, stored);
        let grants = provider.file_grants(active);
        let replaced = provider
            .file_grants(stored)
            .iter()
            .any(|(file, grant)| grants.get(file) != Some(grant));
        if (copy.live.is_some() && held != copy.live) || replaced {
            write_backup(stored, Backup::Sync)?;
        }
    }
    let written = Written {
        live: copy.live.or_else(|| slot.live.clone()),
        renewed_from: None,
    };
    write_snapshot(&slot.name, active, written)?;
    state.slots = list_slots(provider.id())?;
    state.synced = Some(slot.name.clone());
    let after = state
        .slots
        .iter()
        .find(|after| after.name == slot.name)
        .cloned();
    state.live = after.or(state.live);
    Ok(state)
}

/// copies the live login back into the slot that holds it, so the CLI's own token refreshes never leave that
/// slot behind. A copy to make is read again and made under kyora-switch's slot lock; when another
/// kyora-switch holds it past the wait, the copy is left to the next sync
pub fn sync_live(provider: &dyn Provider, timeout: Duration) -> Result<LiveState> {
    let (state, copy) = read_live(provider)?;
    if copy.is_none() {
        return Ok(state);
    }
    let copied = with_lock(provider.id(), timeout, || {
        let (state, copy) = read_live(provider)?;
        match copy {
            Some(copy) => write_copy(provider, state, copy),
            None => Ok(state),
        }
    });
    match copied {
        Err(error) if error.kind == Kind::SwitchBusy => {
            let (mut state, copy) = read_live(provider)?;
            state.busy = copy.is_some();
            Ok(state)
        }
        copied => copied,
    }
}

/// [`sync_live`], waiting as long as a load does
pub fn sync_now(provider: &dyn Provider) -> Result<LiveState> {
    sync_live(provider, store::LOCK_TIMEOUT)
}

/// agy may rotate the live login while it answers a question about it. The slot that held the login before gets the new
/// one, which neither its token nor, with two slots of one account, its email finds
pub fn keep_rotation(provider: &dyn Provider, before: &LiveState) -> Result<()> {
    let (Some(active), Some(live)) = (&before.active, &before.live) else {
        return Ok(());
    };
    let reference = |login: &Snapshot| is_reference(login.provider, &login.identity);
    if provider.id() != ProviderId::Agy || reference(active) {
        return Ok(());
    }
    let kept = with_lock(provider.id(), store::READ_TIMEOUT, || {
        let state = sync_now(provider)?;
        let now = state.active.filter(|now| {
            state.live.is_none() && !reference(now) && now.identity.key() == active.identity.key()
        });
        let stored = read_snapshot(provider.id(), &live.name)?;
        let (Some(now), Some(stored)) = (now, stored) else {
            return Ok(());
        };
        if grant_fingerprint(provider, &stored) != grant_fingerprint(provider, active) {
            return Ok(());
        }
        // a rotation can't be told from a new sign-in to the same account, so what the slot held stays recoverable
        write_backup(&stored, Backup::Sync)?;
        let written = Written {
            live: grant_fingerprint(provider, &now),
            renewed_from: None,
        };
        write_snapshot(&live.name, &now, written)
    });
    match kept {
        Err(error) if error.kind == Kind::SwitchBusy => Ok(()),
        kept => kept,
    }
}

/// the live login is the very grant a slot kyora cloud's broker owns: said once per read
pub fn warn_owned(provider: &dyn Provider, state: &LiveState) {
    if let Some(name) = &state.skipped {
        env::note(format!(
            "skipped \"{name}\": in use by kyora cloud. {} uses the same login locally and may be signed out. {}",
            provider.label(),
            take_back(name)
        ));
    }
}

/// what to do about a slot kyora cloud's broker owns
pub fn take_back(name: &str) -> String {
    format!("`kyora session creds return --slot {name}` takes it back")
}
