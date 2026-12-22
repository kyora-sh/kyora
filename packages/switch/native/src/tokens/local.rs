use super::cache::{self, Scan};
use super::{Counts, MAX_RECORD, time, whole};
use crate::env;
use crate::error::Result;
use crate::fsx::open_regular;
use crate::history::{Switch, identity_key, read_history, subscription_prints};
use crate::json::{self, Object, Value, text};
use crate::providers::claude::claude_dir;
use crate::store::{Slot, read_snapshot};
use crate::types::ProviderId;
use jiff::civil::Date;
use rusqlite::Row;
use std::io::Read;

/// one provider's replies on this machine
#[derive(Default)]
pub struct Local {
    /// by slot, in the order the slots were given
    pub slots: Vec<Counts>,
    pub unattributed: Counts,
    pub total: Counts,
    pub skipped: i64,
    /// the oldest reply counted
    pub since: Option<f64>,
    /// Claude: what every log line states, by UTC day, as Claude Code's own stats count it
    pub days: Vec<(String, Counts)>,
}

/// four counts of a row; SQLite turns a sum past its integers into a float
pub fn counts_at(row: &Row, first: usize) -> rusqlite::Result<Counts> {
    let count = |at: usize| row.get::<_, f64>(first + at).map(|count| count as i64);
    Ok(Counts {
        input: count(0)?,
        output: count(1)?,
        cache_read: count(2)?,
        cache_write: count(3)?,
    })
}

/// the slot a switch put live, when it is still the same one: by its name, else by the creation time the switch recorded
fn slot_of(switch: &Switch, slots: &[Slot], keys: &[String]) -> Option<usize> {
    let name = switch.slot.as_ref();
    let name = name.filter(|name| !switch.gap && !name.is_empty())?;
    let made = |slot: &Slot| switch.created_at.is_none_or(|made| made == slot.created_at);
    let named = slots
        .iter()
        .position(|slot| slot.name == *name && made(slot));
    let renamed = || {
        let made = switch.created_at.filter(|made| *made != 0.0)?;
        let mut same = slots
            .iter()
            .enumerate()
            .filter(|(_, slot)| slot.created_at == made);
        same.next()
            .filter(|_| same.next().is_none())
            .map(|(at, _)| at)
    };
    let slot = named.or_else(renamed)?;
    let key = switch.identity_key.as_ref().filter(|key| !key.is_empty());
    key.is_none_or(|key| *key == keys[slot]).then_some(slot)
}

pub fn local_tokens(provider: ProviderId, slots: &[Slot]) -> Result<Local> {
    let db = cache::open()?;
    let mut scan = Scan::default();
    cache::scan(&db, provider, &mut scan)?;
    let history = read_history(provider);
    let mut local = Local {
        slots: vec![Counts::default(); slots.len()],
        skipped: scan.skipped + history.broken + i64::from(history.partial),
        ..Local::default()
    };
    // a history that can't be read whole attributes nothing
    let switches = if history.broken > 0 {
        &[][..]
    } else {
        &history.switches[..]
    };
    let keys: Vec<String> = slots
        .iter()
        .map(|slot| identity_key(&slot.identity))
        .collect();
    // OpenCode's keys in each slot now: a switch's subscription counts for the slot only while it still holds that key
    let prints = |slot: &Slot| {
        let stored = read_snapshot(provider, &slot.name).ok().flatten();
        stored
            .map(|stored| subscription_prints(&stored))
            .unwrap_or_default()
    };
    let subscribed = provider == ProviderId::Opencode;
    let prints: Vec<Object> = slots.iter().filter(|_| subscribed).map(prints).collect();

    let mut statement = db.prepare(
        "SELECT min(e.at) AS at, max(e.input), max(e.output), max(e.cacheRead), max(e.cacheWrite), max(e.scope)
        FROM events e JOIN files f ON f.id = e.file WHERE f.provider = ? AND f.active = 1 AND e.at IS NOT NULL
          AND (f.provider != 'opencode' OR e.scope IN ('opencode-go', 'opencode')) GROUP BY e.key ORDER BY at",
    )?;
    let mut replies = statement.query([provider.name()])?;
    let mut next = switches.iter().peekable();
    let mut live: Option<(&Switch, Option<usize>)> = None;
    while let Some(reply) = replies.next()? {
        let at: f64 = reply.get(0)?;
        let counts = counts_at(reply, 1)?;
        let scope: Option<String> = reply.get(5)?;
        while let Some(switch) = next.next_if(|switch| switch.at <= at) {
            live = Some((switch, slot_of(switch, slots, &keys)));
        }
        let known = !history
            .unknown
            .iter()
            .any(|(from, to)| at > *from && at < *to);
        let slot = live.and_then(|(switch, slot)| {
            let slot = slot.filter(|_| known)?;
            if !subscribed {
                return Some(slot);
            }
            // the slot held this subscription's key at the switch, and holds the same one now
            let scope = scope?;
            let recorded = text(switch.subscriptions.as_ref()?.get(&scope))?;
            (text(prints[slot].get(&scope)) == Some(recorded)).then_some(slot)
        });
        match slot {
            Some(slot) => local.slots[slot] += counts,
            None => local.unattributed += counts,
        }
        local.total += counts;
        local.since.get_or_insert(at);
    }
    drop(replies);
    drop(statement);
    if provider == ProviderId::Claude {
        let mut days = db.prepare(
            "SELECT strftime('%Y-%m-%d', e.at / 1000, 'unixepoch') AS day, sum(e.lineInput), sum(e.lineOutput), sum(e.lineCacheRead), sum(e.lineCacheWrite)
            FROM events e JOIN files f ON f.id = e.file WHERE f.provider = ? AND f.active = 1 AND e.at IS NOT NULL GROUP BY day",
        )?;
        let days = days.query_map([provider.name()], |row| {
            let day: Option<String> = row.get(0)?;
            Ok((day.unwrap_or_default(), counts_at(row, 1)?))
        })?;
        local.days = days.collect::<rusqlite::Result<_>>()?;
    }
    db.execute_batch("COMMIT")?;
    Ok(local)
}

/// what Claude Code's own `/stats` shows: each log line counted, kept after the logs are deleted
pub struct ClaudeStats {
    pub counts: Counts,
    /// the last UTC day it covers; later days come from the logs
    pub through: String,
    pub first_use: Option<f64>,
}

/// a value Claude Code never writes means the file isn't its stats: no figure rather than a wrong one
fn model_usage(usage: &Value) -> Option<Counts> {
    let field = |key: &str| usage.get(key).map_or(Some(0), whole);
    Some(Counts {
        input: field("inputTokens")?,
        output: field("outputTokens")?,
        cache_read: field("cacheReadInputTokens")?,
        cache_write: field("cacheCreationInputTokens")?,
    })
}

/// Claude Code's own stats, or None when there are none or they can't be read
pub fn claude_stats() -> Option<ClaudeStats> {
    let file = open_regular(&env::join(claude_dir(), "stats-cache.json")).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_RECORD + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_RECORD {
        return None;
    }
    let stats = json::parse(&String::from_utf8_lossy(&bytes))?;
    let through = text(stats.get("lastComputedDate"))?;
    if through.len() != 10 || through.parse::<Date>().is_err() {
        return None;
    }
    let models = stats
        .get("modelUsage")?
        .as_object()
        .filter(|models| !models.is_empty())?;
    let mut counts = Counts::default();
    for usage in models.values() {
        counts += model_usage(usage)?;
    }
    let first = time(stats.get("firstSessionDate"));
    Some(ClaudeStats {
        counts,
        through: through.into(),
        first_use: Some(first).filter(|first| first.is_finite()),
    })
}
