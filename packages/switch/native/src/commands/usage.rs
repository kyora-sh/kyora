use super::slots::CLOUD_TAG;
use crate::backoff::{Failures, held_back, read_failures, record_renewal};
use crate::env::{self, note, now, pad, println};
use crate::error::{Kind, Result};
use crate::json::{self, Value};
use crate::providers::agy::{is_reference, same_form};
use crate::providers::{Provider, Sessions, running_sessions};
use crate::quota::{LiveUsage, Quota};
use crate::renewal::duration;
use crate::store::{
    Backup, LOCK_TIMEOUT, READ_TIMEOUT, Slot, Written, list_slots, read_slot, read_snapshot,
    with_lock, write_backup, write_snapshot,
};
use crate::sync::{
    LiveState, grant_fingerprint, keep_rotation, sync_live, sync_now, take_back, warn_owned,
};
use crate::types::{Identity, Snapshot, scrub, scrub_for};
use std::collections::HashMap;

struct Row {
    slot: Option<String>,
    account: String,
    live: bool,
    quota: Option<LiveUsage>,
    /// why there is no quota, when the provider said
    unavailable: Option<String>,
    expires_at: Option<f64>,
    /// an expired access token: who renews it, or why this run could not
    renewal: Option<String>,
    cloud_owned: bool,
    note: Option<String>,
}

impl Row {
    fn new(slot: Option<&str>, identity: &Identity, live: bool, quota: Quota) -> Self {
        let mut row = Self {
            slot: slot.map(str::to_owned),
            account: identity.describe(),
            live,
            quota: None,
            unavailable: None,
            expires_at: None,
            renewal: None,
            cloud_owned: false,
            note: None,
        };
        match quota {
            Quota::Left(usage) => row.quota = Some(usage.scrubbed(identity)),
            Quota::Unavailable(why) => row.unavailable = Some(scrub_for(&why, Some(identity))),
            Quota::None => {}
        }
        row
    }

    fn json(&self, provider: &dyn Provider) -> Value {
        let words = |text: &Option<String>| text.as_deref().map(Value::from);
        Value::Object(json::object([
            ("provider", Some(provider.id().name().into())),
            ("slot", Some(self.slot.as_deref().into())),
            ("account", Some(self.account.as_str().into())),
            ("live", Some(self.live.into())),
            (
                "quota",
                Some(self.quota.as_ref().map(LiveUsage::json).into()),
            ),
            ("unavailable", words(&self.unavailable)),
            ("expiresAt", self.expires_at.map(Value::from)),
            ("renewal", words(&self.renewal)),
            ("cloudOwned", self.cloud_owned.then_some(Value::Bool(true))),
            ("note", words(&self.note)),
        ]))
    }

    fn name(&self) -> &str {
        self.slot.as_deref().unwrap_or("live")
    }
}

/// a stored access token that has lapsed, of a provider that can renew it
fn stale(provider: &dyn Provider, snapshot: &Snapshot) -> bool {
    provider.refreshes()
        && provider
            .expiry(snapshot)
            .is_some_and(|expiry| expiry <= now())
}

/// a live login whose access token is expired, or inside the margin its CLI renews it at
fn due(provider: &dyn Provider, snapshot: &Snapshot) -> bool {
    let expiry = provider.expiry(snapshot);
    expiry.is_some_and(|expiry| expiry - provider.renewal_margin() <= now())
}

/// kyora-switch renews this live login itself, when its CLI is not running
fn renews_live(provider: &dyn Provider, snapshot: &Snapshot) -> bool {
    provider.refreshes() && provider.writes_renewal() && !provider.renews_itself(snapshot)
}

/// the grant a renewal spent: none when it kept its refresh token, so the grant still signs in
fn spent_by(provider: &dyn Provider, renewed: &Snapshot, grant: Option<&str>) -> Option<String> {
    let grant = grant?;
    let kept = grant_fingerprint(provider, renewed).as_deref() == Some(grant);
    (!kept).then(|| grant.to_owned())
}

/// the slot of the provider's other login form that holds this grant: renewing it would spend that slot's token too
fn held_in_other_form(provider: &dyn Provider, snapshot: &Snapshot) -> Result<Option<String>> {
    let Some(grant) = grant_fingerprint(provider, snapshot) else {
        return Ok(None);
    };
    for slot in list_slots(provider.id())? {
        if same_form(&slot.identity, &snapshot.identity) {
            continue;
        }
        let held = read_snapshot(provider.id(), &slot.name)?;
        if held
            .and_then(|held| grant_fingerprint(provider, &held))
            .as_ref()
            == Some(&grant)
        {
            return Ok(Some(slot.name));
        }
    }
    Ok(None)
}

fn other_form(provider: &dyn Provider, shared: &str) -> String {
    format!(
        "\"{shared}\" holds the same token in {}'s other login form",
        provider.label()
    )
}

/// writes a renewal into a slot whose login holds the grant it spent, keeping that slot's other credentials
fn carry(
    provider: &dyn Provider,
    renewed: &Snapshot,
    slot: &str,
    held: &Snapshot,
    spent: &str,
    live: bool,
) -> Result<()> {
    write_backup(held, Backup::Load)?;
    let next = provider.carry_renewal(renewed, held);
    let written = Written {
        live: grant_fingerprint(provider, &next).filter(|_| live),
        renewed_from: spent_by(provider, &next, Some(spent)),
    };
    write_snapshot(slot, &next, written)
}

/// where a renewal went, among the slots that held the grant it spent
#[derive(Default)]
struct Kept {
    written: Vec<String>,
    failed: Vec<String>,
    error: Option<String>,
}

impl Kept {
    /// the slots it could not be written into, which still hold the token it spent; `live`: the renewal is
    /// live, so a save copies it in
    fn missed(&self, provider: &dyn Provider, live: bool) -> Option<String> {
        if self.failed.is_empty() {
            return None;
        }
        let save = if live {
            let (program, id) = (env::program(), provider.id().name());
            format!(": `{program} {id} save <slot>` writes the live login in")
        } else {
            String::new()
        };
        Some(format!(
            "; {} could not be written ({}) and still hold{} a spent token{save}",
            self.failed.join(", "),
            self.error.as_deref().unwrap_or_default(),
            if self.failed.len() == 1 { "s" } else { "" }
        ))
    }
}

/// writes a renewal into every slot holding the grant it spent, so none keeps the spent token; a slot that fails
/// does not stop the others. `live` names the slot that holds the live login
fn keep_renewal(
    provider: &dyn Provider,
    renewed: &Snapshot,
    spent: Option<&str>,
    live: Option<&str>,
) -> Kept {
    let mut kept = Kept::default();
    let Some(spent) = spent else {
        return kept;
    };
    let slots = match list_slots(provider.id()) {
        Ok(slots) => slots,
        Err(error) => {
            kept.failed.push("(the slot list)".into());
            kept.error = Some(scrub(&error.message));
            return kept;
        }
    };
    for slot in slots.iter().filter(|slot| !slot.is_cloud_owned()) {
        let name = slot.name.as_str();
        let put = || -> Result<bool> {
            let held = read_snapshot(provider.id(), name)?;
            let grant = held
                .as_ref()
                .and_then(|held| grant_fingerprint(provider, held));
            match held {
                Some(held) if grant.as_deref() == Some(spent) => {
                    carry(provider, renewed, name, &held, spent, live == Some(name))?;
                    Ok(true)
                }
                _ => Ok(false),
            }
        };
        match put() {
            Ok(true) => kept.written.push(name.into()),
            Ok(false) => {}
            Err(error) => {
                kept.failed.push(format!("\"{name}\""));
                kept.error.get_or_insert_with(|| scrub(&error.message));
            }
        }
    }
    kept
}

/// what became of the live login
enum LiveRenewal {
    Nothing,
    /// with the slots it could not be written into
    Renewed(Option<String>),
    Failed(String),
}

fn unsure(provider: &dyn Provider, why: &str) -> LiveRenewal {
    LiveRenewal::Failed(format!(
        "could not tell whether {} is running ({why}), so the live login was left to it",
        provider.label()
    ))
}

/// renews the live login when it is due, and only while its CLI is known not to run: a running CLI renews its own
/// login. Under kyora-switch's slot lock and then the CLI's own lock, the login is read again, so one the CLI
/// renewed meanwhile is left alone. After the token call, a CLI that started, or a live login that changed, keeps
/// its login and the renewal goes into the slots and a backup
fn renew_live(provider: &dyn Provider, explicit: bool) -> Result<LiveRenewal> {
    if !provider.refreshes() || !provider.writes_renewal() {
        return Ok(LiveRenewal::Nothing);
    }
    let ready = |login: &Snapshot| due(provider, login) && renews_live(provider, login);
    if !provider.capture()?.is_some_and(|login| ready(&login)) {
        return Ok(LiveRenewal::Nothing);
    }
    match running_sessions(provider) {
        Sessions::Unknown(why) => return Ok(unsure(provider, &why)),
        Sessions::Running(0) => {}
        Sessions::Running(_) => return Ok(LiveRenewal::Nothing),
    }
    let renewed = with_lock(provider.id(), LOCK_TIMEOUT, || {
        let _login = provider.exclusive()?;
        match running_sessions(provider) {
            Sessions::Unknown(why) => return Ok(unsure(provider, &why)),
            Sessions::Running(0) => {}
            Sessions::Running(_) => return Ok(LiveRenewal::Nothing),
        }
        let state = sync_now(provider)?;
        if let (true, Some(live)) = (state.spent, &state.live) {
            let (program, id, name) = (env::program(), provider.id().name(), &live.name);
            return Ok(LiveRenewal::Failed(format!(
                "a renewal already spent its token and is in \"{name}\": `{program} {id} load {name}` puts it live"
            )));
        }
        match &state.active {
            Some(login) if state.skipped.is_none() && ready(login) => {
                renew_locked(provider, &state, login, explicit)
            }
            _ => Ok(LiveRenewal::Nothing),
        }
    });
    match renewed {
        Err(error) if error.kind == Kind::SwitchBusy => Ok(LiveRenewal::Failed(
            "another kyora-switch is changing these slots, try again".into(),
        )),
        Err(error) if error.kind == Kind::LoginBusy => Ok(LiveRenewal::Failed(format!(
            "{} held its login lock, it may be renewing the login itself; try again",
            provider.label()
        ))),
        renewed => renewed,
    }
}

/// [`renew_live`] under both locks
fn renew_locked(
    provider: &dyn Provider,
    state: &LiveState,
    before: &Snapshot,
    explicit: bool,
) -> Result<LiveRenewal> {
    let (id, label) = (provider.id(), provider.label());
    let spent = grant_fingerprint(provider, before);
    let spent = spent.as_deref();
    if let Some(shared) = held_in_other_form(provider, before)? {
        return Ok(LiveRenewal::Failed(other_form(provider, &shared)));
    }
    if let Some(held) = held_back(id, spent, explicit) {
        return Ok(LiveRenewal::Failed(held));
    }
    let renewal = provider.refresh(before);
    record_renewal(id, spent, renewal.as_ref().err().map(String::as_str))?;
    let renewed = match renewal {
        Ok(renewed) => renewed,
        Err(failure) => return Ok(LiveRenewal::Failed(failure)),
    };
    let login = &renewed.snapshot;
    // a renewal that did not go live is backed up after the slots, so no backup made meanwhile can replace it
    let keep_aside = || {
        let kept = keep_renewal(provider, login, spent, None);
        let backup = write_backup(login, Backup::Load);
        let backup = backup.map_or_else(
            |_| "no backup (it could not be written)".into(),
            |backup| backup.display().to_string(),
        );
        (kept, backup)
    };
    // the token call can take its whole timeout, and a CLI may start meanwhile
    let after = running_sessions(provider);
    let live = provider.capture().ok().flatten();
    let holds = |login: &Snapshot| live.as_ref().is_some_and(|live| live.files == login.files);
    let already_live = renewed.already_live && holds(login);
    let unchanged = holds(before) || already_live;
    if !after.idle() || !unchanged {
        let (kept, backup) = keep_aside();
        // a live login still holding the spent grant never syncs over a slot this renewal went into
        let slots = if unchanged && !kept.written.is_empty() {
            let names: Vec<String> = kept
                .written
                .iter()
                .map(|name| format!("\"{name}\""))
                .collect();
            let (program, id) = (env::program(), id.name());
            format!(
                ", and in {}, which `{program} {id} load <slot>` puts live",
                names.join(", ")
            )
        } else {
            String::new()
        };
        let why = match &after {
            Sessions::Unknown(why) => format!(
                "could not tell whether {label} started while it was being renewed ({why}), so the live login was left to it"
            ),
            after if after.running() => {
                format!(
                    "{label} started while it was being renewed, so the live login was left to it"
                )
            }
            _ => {
                "the live login changed while it was being renewed, so it was left as it is".into()
            }
        };
        let missed = kept.missed(provider, false).unwrap_or_default();
        return Ok(LiveRenewal::Failed(format!(
            "{why}; the renewal is in {backup}{slots}{missed}"
        )));
    }
    if !already_live && let Err(error) = provider.write_renewal(login) {
        let (kept, backup) = keep_aside();
        let said = scrub(&error.message);
        let stores = if error.kind == Kind::LiveWrite {
            format!(": {said}")
        } else {
            format!(" ({said}); the live login still holds the spent token")
        };
        return super::die(format!(
            "renewed the live {label} login but could not write it live{stores}. The renewal is in {backup}: put its credentials back live, or {}{}",
            provider.login_hint(),
            kept.missed(provider, false).unwrap_or_default()
        ));
    }
    let slot = state.live.as_ref().map(|slot| slot.name.as_str());
    let kept = keep_renewal(provider, login, spent, slot);
    Ok(LiveRenewal::Renewed(kept.missed(provider, true)))
}

/// who renews a live login whose access token has expired, when nothing renewed it in this run
fn live_hint(provider: &dyn Provider, snapshot: &Snapshot) -> String {
    let label = provider.label();
    let sessions = running_sessions(provider);
    if sessions.running() {
        return format!("{label} is running and renews it itself");
    }
    let next = format!("{label} renews it when it next runs");
    match sessions {
        _ if !renews_live(provider, snapshot) => next,
        Sessions::Unknown(why) => format!("{next} (whether it runs now could not be told: {why})"),
        Sessions::Running(_) => format!("{next}; `{} refresh` renews it now", env::program()),
    }
}

/// failed renewals of this run, by grant
type Failed = HashMap<String, String>;

/// refreshes a slot that is not live and whose access token has lapsed, writing the rotated credentials straight
/// back. Never a slot kyora cloud's broker owns: its refresh token is the broker's to spend. A grant several slots
/// share is spent once, and the renewal written into each of them before the lock is let go. None: the slot is
/// gone, or another kyora-switch held the lock
fn refresh_slot(
    provider: &dyn Provider,
    name: &str,
    failed: &mut Failed,
    explicit: bool,
) -> Result<Option<Snapshot>> {
    let id = provider.id();
    let refreshed = with_lock(id, LOCK_TIMEOUT, || {
        let (Some(slot), Some(snapshot)) = (read_slot(id, name)?, read_snapshot(id, name)?) else {
            return Ok(None);
        };
        if slot.is_cloud_owned() || !stale(provider, &snapshot) {
            return Ok(Some(snapshot));
        }
        // a slot holding the live grant, or one of the live account's, may hold a copy of it: refreshing it would
        // sign the CLI out
        let grant = grant_fingerprint(provider, &snapshot);
        if let Some(active) = provider.capture()? {
            let key = active.identity.key();
            let same_grant = grant.is_some() && grant == grant_fingerprint(provider, &active);
            if same_grant || (key.is_some() && slot.identity.key() == key) {
                return Ok(Some(snapshot));
            }
        }
        let say = |why: String| note(format!("{} \"{name}\": {why}", id.name()));
        if provider.renews_itself(&snapshot) {
            let label = provider.label();
            say(format!(
                "{label} renews this login itself; load the slot to renew it"
            ));
            return Ok(Some(snapshot));
        }
        if let Some(shared) = held_in_other_form(provider, &snapshot)? {
            say(format!(
                "login not renewed: {}",
                other_form(provider, &shared)
            ));
            return Ok(Some(snapshot));
        }
        let grant = grant.as_deref();
        let known = grant.and_then(|grant| failed.get(grant).cloned());
        let renewal = match known.or_else(|| held_back(id, grant, explicit)) {
            Some(earlier) => Err(earlier),
            None => {
                let renewal = provider.refresh(&snapshot);
                record_renewal(id, grant, renewal.as_ref().err().map(String::as_str))?;
                renewal
            }
        };
        let refreshed = match renewal {
            Ok(renewed) => renewed.snapshot,
            Err(failure) => {
                say(format!("login not renewed: {}", scrub(&failure)));
                if let Some(grant) = grant {
                    failed.insert(grant.into(), failure);
                }
                return Ok(Some(snapshot));
            }
        };
        write_backup(&refreshed, Backup::Load)?;
        // refreshed here, not the live login: its grant is its own
        let written = Written {
            live: None,
            renewed_from: spent_by(provider, &refreshed, grant),
        };
        write_snapshot(name, &refreshed, written)?;
        // the grant is not the live one, so every other slot holding it holds a spent token now
        let Some(grant) = grant else {
            return Ok(Some(refreshed));
        };
        for other in list_slots(id)? {
            if other.name == name || other.is_cloud_owned() {
                continue;
            }
            if let Some(held) = read_snapshot(id, &other.name)?
                && grant_fingerprint(provider, &held).as_deref() == Some(grant)
            {
                carry(provider, &refreshed, &other.name, &held, grant, false)?;
            }
        }
        Ok(Some(refreshed))
    });
    match refreshed {
        Err(error) if error.kind == Kind::SwitchBusy => {
            note(format!("{} \"{name}\": not refreshed, {error}", id.name()));
            Ok(None)
        }
        refreshed => refreshed,
    }
}

/// every slot's quota, and the live login's when it is in none. `refresh`: renew the live login when it is due and
/// its CLI is not running, and every stale slot, first; without it nothing is renewed and no token server is
/// called. `explicit`: a refresh of this provider alone, which retries a grant whose renewal failed within the hour
fn rows(provider: &dyn Provider, refresh: bool, explicit: bool) -> Result<Vec<Row>> {
    let id = provider.id();
    let renewal = if refresh {
        renew_live(provider, explicit)?
    } else {
        LiveRenewal::Nothing
    };
    let recorded = read_failures(id);
    let state = sync_live(provider, READ_TIMEOUT)?;
    let live = state.live.as_ref().map(|slot| slot.name.as_str());
    let named = live.map_or_else(String::new, |name| format!(" \"{name}\""));
    match &renewal {
        LiveRenewal::Nothing => {}
        LiveRenewal::Renewed(_) => note(format!("{}{named}: renewed the live login", id.name())),
        LiveRenewal::Failed(why) => note(format!(
            "{}{named}: live login not renewed: {}",
            id.name(),
            scrub(why)
        )),
    }
    warn_owned(provider, &state);

    let live_renewal = |snapshot: &Snapshot| {
        provider
            .expiry(snapshot)
            .filter(|expiry| *expiry <= now())?;
        if let LiveRenewal::Failed(why) = &renewal {
            return Some(format!("not renewed: {}", scrub(why)));
        }
        let grant = grant_fingerprint(provider, snapshot).unwrap_or_default();
        Some(match recorded.get(&grant) {
            Some(failure) if renews_live(provider, snapshot) => {
                format!("not renewed: {}", scrub(&failure.reason))
            }
            _ => live_hint(provider, snapshot),
        })
    };

    let mut rows = Vec::new();
    let mut failed = Failed::new();
    for slot in &state.slots {
        let is_live = live == Some(&slot.name);
        let reference = !is_live && is_reference(slot.provider, &slot.identity);
        let mut snapshot = if is_live {
            state.active.clone()
        } else if reference {
            None
        } else {
            read_snapshot(id, &slot.name)?
        };
        let lapsed = |snapshot: &Option<Snapshot>| {
            !is_live
                && refresh
                && snapshot
                    .as_ref()
                    .is_some_and(|snapshot| stale(provider, snapshot))
        };
        if lapsed(&snapshot) {
            snapshot = refresh_slot(provider, &slot.name, &mut failed, explicit)?.or(snapshot);
        }
        let quota = match &snapshot {
            Some(snapshot) => provider.quota(snapshot, Some(&slot.name))?,
            None if reference => Quota::Unavailable(reference_hint(&state, slot)),
            None => Quota::None,
        };
        let mut row = Row::new(Some(&slot.name), &slot.identity, is_live, quota);
        row.expires_at = snapshot
            .as_ref()
            .and_then(|snapshot| provider.expiry(snapshot));
        if slot.is_cloud_owned() {
            let skipped = if lapsed(&snapshot) {
                ", not refreshed locally"
            } else {
                ""
            };
            row.cloud_owned = true;
            row.note = Some(format!(
                "in use by kyora cloud{skipped}; {}",
                take_back(&slot.name)
            ));
        } else if let Some(snapshot) = &snapshot {
            row.renewal = if is_live {
                live_renewal(snapshot)
            } else {
                slot_renewal(provider, snapshot, &failed, &recorded)
            };
        }
        rows.push(row);
    }

    keep_rotation(provider, &state)?;
    if let Some(active) = state
        .active
        .as_ref()
        .filter(|_| !rows.iter().any(|row| row.live))
    {
        let quota = provider.quota(active, None)?;
        let mut row = Row::new(None, &active.identity, true, quota);
        row.expires_at = provider.expiry(active);
        row.renewal = live_renewal(active);
        row.note = Some("not saved to a slot".into());
        rows.insert(0, row);
    }
    if let LiveRenewal::Renewed(Some(missed)) = &renewal {
        // a slot left with the spent token fails the run, without hiding any other provider's rows
        env::fail();
        if let Some(row) = rows.iter_mut().find(|row| row.live) {
            let before = row
                .note
                .take()
                .map_or_else(String::new, |note| format!("{note}; "));
            row.note = Some(format!("{before}renewed the live login{missed}"));
        }
    }
    Ok(rows)
}

/// where the quota of an account reference is, which holds no login to ask with
fn reference_hint(state: &LiveState, slot: &Slot) -> String {
    let active = state
        .active
        .as_ref()
        .and_then(|active| active.identity.id());
    if active != slot.identity.id() {
        return "sign in to this account in agy to see its quota".into();
    }
    match &state.live {
        Some(live) => format!("same account as \"{}\"", live.name),
        None => format!(
            "same account as the live login; `{} agy save {}` stores it",
            env::program(),
            slot.name
        ),
    }
}

/// why a stored login that lapsed is still not renewed, or what renews it
fn slot_renewal(
    provider: &dyn Provider,
    snapshot: &Snapshot,
    failed: &Failed,
    recorded: &Failures,
) -> Option<String> {
    if !stale(provider, snapshot) {
        return None;
    }
    let grant = grant_fingerprint(provider, snapshot).unwrap_or_default();
    let known = recorded.get(&grant).map(|failure| &failure.reason);
    if let Some(why) = failed.get(&grant).or(known) {
        return Some(format!("not renewed: {}", scrub(why)));
    }
    (!provider.renews_itself(snapshot)).then(|| format!("`{} refresh` renews it", env::program()))
}

fn describe_quota(quota: &LiveUsage) -> String {
    let left = pad(&format!("{}% left", quota.remaining), 9);
    let windows = quota.windows.iter().map(|window| {
        let resets = window.resets_at.filter(|at| *at != 0.0);
        let resets = resets.map_or_else(String::new, |at| {
            let wait = at - now();
            let wait = if wait <= 0.0 {
                "now".into()
            } else {
                duration(wait)
            };
            format!(", resets in {wait}")
        });
        format!(
            "{} {}% used{resets}",
            window.label,
            json::number(window.used)
        )
    });
    let plan = quota.plan.clone().filter(|plan| !plan.is_empty());
    let parts: Vec<String> = plan.into_iter().chain(windows).collect();
    format!("{left}  {}", parts.join(" · "))
}

fn unavailable(provider: &dyn Provider, row: &Row) -> String {
    if let Some(why) = &row.unavailable {
        return why.clone();
    }
    if let Some(hint) = provider.quota_hint() {
        return hint.into();
    }
    let Some(ago) = row
        .expires_at
        .map(|at| now() - at)
        .filter(|ago| *ago >= 0.0)
    else {
        return "no quota reported".into();
    };
    let ago = duration(ago);
    match &row.renewal {
        _ if row.cloud_owned => format!("local login expired {ago} ago; in use by kyora cloud"),
        Some(renewal) => format!("access token expired {ago} ago; {renewal}"),
        None => format!("stored access token expired {ago} ago; load this slot to refresh it"),
    }
}

fn print_rows(provider: &dyn Provider, rows: &[Row], width: usize) {
    if rows.is_empty() {
        println(format!(
            "{}: nothing logged in and no slots saved",
            provider.id().name()
        ));
    }
    let indent = " ".repeat(width);
    for row in rows {
        let marker = if row.live { "*" } else { " " };
        let tag = if row.cloud_owned { CLOUD_TAG } else { "" };
        println(format!(
            "{marker} {}  {}{tag}",
            pad(row.name(), width),
            row.account
        ));
        let quota = row.quota.as_ref().map(describe_quota);
        println(format!(
            "  {indent}  {}",
            quota.unwrap_or_else(|| unavailable(provider, row))
        ));
        if let Some(note) = &row.note {
            println(format!("  {indent}  {note}"));
        }
    }
}

pub fn usage(
    providers: &[&'static dyn Provider],
    json: bool,
    refresh: bool,
    explicit: bool,
) -> Result<()> {
    let collected: Vec<Result<Vec<Row>>> = std::thread::scope(|scope| {
        let read = |provider: &&'static dyn Provider| {
            let provider = *provider;
            scope.spawn(move || rows(provider, refresh, explicit))
        };
        let reading: Vec<_> = providers.iter().map(read).collect();
        let read = reading.into_iter().map(|read| match read.join() {
            Ok(rows) => rows,
            Err(panic) => std::panic::resume_unwind(panic),
        });
        read.collect()
    });
    if providers.len() == 1
        && let Some(Err(error)) = collected.iter().find(|rows| rows.is_err())
    {
        return Err(error.clone());
    }
    if collected.iter().any(Result::is_err) {
        env::fail();
    }
    if json {
        let all = providers.iter().zip(&collected).map(|(provider, rows)| {
            let shown = match rows {
                Ok(rows) => rows.iter().map(|row| row.json(*provider)).collect(),
                Err(error) => json::json!({ "error": scrub(&error.message) }),
            };
            (provider.id().name().to_owned(), shown)
        });
        env::print_json(&all.collect::<json::Object>());
        return Ok(());
    }

    let names = collected
        .iter()
        .flatten()
        .flatten()
        .map(|row| env::width(row.name()));
    let width = names.max().unwrap_or(0);
    for (index, (provider, rows)) in providers.iter().zip(&collected).enumerate() {
        let id = provider.id().name();
        if index > 0 {
            println("");
        }
        if providers.len() > 1 {
            println(format!("{id}: {}", provider.label()));
        }
        match rows {
            Ok(rows) => print_rows(*provider, rows, width),
            Err(error) => println(format!("{id}: unreadable: {}", scrub(&error.message))),
        }
    }
    Ok(())
}
