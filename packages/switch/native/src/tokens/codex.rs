use super::cache::File;
use super::logs::{Event, Session, rows};
use super::{Counts, time, whole, word};
use crate::error::Result;
use crate::json::{self, Object, Value, text};
use regex_lite::Regex;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// rollout files by rollout id: `rollout-<time>-<thread>.jsonl`, or `…-<thread>_<rollout>.jsonl` for a reverted thread.
/// A fork's parent is found here
pub type Rollouts = HashMap<String, PathBuf>;

static NAME: LazyLock<Regex> = LazyLock::new(|| {
    let uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    let name = format!(r"(?i)-({uuid})(?:_({uuid}))?\.jsonl$");
    Regex::new(&name).expect("a valid pattern")
});

/// the thread and the rollout a file's name gives
fn ids(path: &Path) -> Option<(String, Option<String>)> {
    let name = path.file_name()?.to_string_lossy();
    let found = NAME.captures(&name)?;
    let rollout = found.get(2).map(|rollout| rollout.as_str().to_lowercase());
    Some((found[1].to_lowercase(), rollout))
}

pub fn index(paths: &[PathBuf]) -> Rollouts {
    let mut index = Rollouts::new();
    for path in paths {
        match ids(path) {
            None => {}
            // a thread's own file is the one its id names; a reverted one stands in otherwise
            Some((thread, None)) => {
                index.insert(thread, path.clone());
            }
            Some((thread, Some(rollout))) => {
                index.insert(rollout, path.clone());
                index.entry(thread).or_insert_with(|| path.clone());
            }
        }
    }
    index
}

/// input_tokens includes the cached reads and writes, and output_tokens the reasoning
fn counts(usage: &Value) -> Counts {
    let field = |key: &str| usage.get(key);
    let read = field("cached_input_tokens");
    let write = field("cache_write_input_tokens");
    Counts::of(field("input_tokens"), field("output_tokens"), read, write).without_cache()
}

fn payload<'a>(row: &'a Object, key: &str) -> Option<&'a Value> {
    row.get("payload")?.get(key)
}

fn is(row: &Object, kind: &str) -> bool {
    text(row.get("type")) == Some(kind)
}

/// the usage a cumulative counter states
fn counter(row: &Object) -> Option<&Value> {
    if !is(row, "event_msg") || text(payload(row, "type")) != Some("token_count") {
        return None;
    }
    let usage = payload(row, "info")?.get("total_token_usage")?;
    (!usage.is_null()).then_some(usage)
}

/// the usage a completion record states
fn record(row: &Object) -> Option<&Value> {
    let usage = payload(row, "usage").filter(|usage| !usage.is_null());
    usage.filter(|_| is(row, "token_usage_record"))
}

fn lower(value: Option<&Value>) -> Option<String> {
    text(value).map(str::to_lowercase)
}

#[derive(Default)]
struct Origin {
    /// the thread this file is the rollout of
    own: Option<String>,
    /// the thread it was forked from
    parent: Option<String>,
    /// a fork that references its parent's file up to a byte offset instead of copying it
    base: Option<(String, i64)>,
    /// started by another thread, and that thread when it says
    subagent: bool,
    spawner: Option<String>,
    project: Option<String>,
}

fn origin(path: &Path, end: u64) -> Result<Origin> {
    for row in rows(path, end)? {
        let Some(row) = row? else {
            continue;
        };
        if !is(&row, "session_meta") {
            break;
        }
        let field = |key: &str| payload(&row, key);
        let base = field("history_base");
        let thread = lower(base.and_then(|base| base.get("thread_id")));
        let offset = base.and_then(|base| whole(base.get("end_byte_offset")?));
        let source = field("source").and_then(|source| source.get("subagent"));
        let source = source.filter(|source| !source.is_null() && **source != Value::Bool(false));
        let spawn = source.and_then(|source| source.get("thread_spawn"));
        return Ok(Origin {
            own: lower(field("id")),
            parent: lower(field("forked_from_id")),
            base: thread.zip(offset),
            subagent: source.is_some(),
            spawner: lower(spawn.and_then(|spawn| spawn.get("parent_thread_id"))),
            project: text(field("cwd")).map(str::to_owned),
        });
    }
    Ok(Origin::default())
}

/// a rollout's cumulative counter at a byte offset, following its own history base; None when none can be found
fn counter_at(
    file: &mut File,
    index: &Rollouts,
    rollout: &str,
    end: i64,
    depth: u8,
) -> Option<Counts> {
    let last = || -> Option<(Option<Counts>, Origin)> {
        let path = index.get(rollout).filter(|_| depth <= 8)?;
        let end = end as u64;
        if fs::metadata(path).ok()?.len() < end {
            return None;
        }
        let mut last = None;
        for row in rows(path, end).ok()? {
            last = row.ok()?.as_ref().and_then(counter).map(counts).or(last);
        }
        Some((last, origin(path, end).unwrap_or_default()))
    };
    match last() {
        None => {
            file.unresolved.insert(rollout.into());
            None
        }
        Some((Some(last), _)) => Some(last),
        Some((
            None,
            Origin {
                base: Some((rollout, end)),
                ..
            },
        )) => counter_at(file, index, &rollout, end, depth + 1),
        Some((None, _)) => Some(Counts::default()),
    }
}

/// where the history a fork's file copied from its parent ends
enum Copied {
    /// not a fork: everything in the file is its own
    Nothing,
    /// before this row, the first one that applies the fork's own settings
    Before(usize),
    /// unknown: the copy is the burst of rows written with the fork, within a second of each other
    Burst,
}

fn copied(path: &Path, end: u64, from: &Origin) -> Result<Copied> {
    if from.parent.is_none() || from.base.is_some() {
        return Ok(Copied::Nothing);
    }
    let own = |row: &Object| {
        is(row, "event_msg")
            && text(payload(row, "type")) == Some("thread_settings_applied")
            && lower(payload(row, "thread_id")) == from.own
    };
    let mut at = 0;
    for row in rows(path, end)? {
        let Some(row) = row? else {
            continue;
        };
        if own(&row) {
            return Ok(Copied::Before(at));
        }
        at += 1;
    }
    Ok(Copied::Burst)
}

struct Item {
    record: bool,
    event: Event,
    cumulative: Option<Counts>,
}

/// a counter with no records of its own yet; `late`: records had begun before it
#[derive(Clone, Copy)]
struct Open {
    item: usize,
    late: bool,
}

fn matches(counter: &Event, record: &Event) -> bool {
    let (a, b) = (&counter.counts, &record.counts);
    a == b
        || (counter.at == record.at
            && a.output == b.output
            && a.cache_read == b.cache_read
            && a.total() == b.total())
}

/// the records since the last counter
#[derive(Default)]
struct Gap {
    records: BTreeMap<String, usize>,
    total: Option<Counts>,
}

impl Gap {
    /// whether they add up to a counter
    fn covers(&self, items: &[Item], counter: usize) -> bool {
        let counter = &items[counter];
        let mut sum = Counts::default();
        for record in self.records.values() {
            sum += items[*record].event.counts;
        }
        let one = self
            .records
            .values()
            .next()
            .filter(|_| self.records.len() == 1);
        let whole = sum == counter.event.counts
            || one.is_some_and(|record| matches(&counter.event, &items[*record].event));
        whole
            && self
                .total
                .is_none_or(|total| counter.cumulative == Some(total))
    }
}

/// which counter deltas the completion records already count, interval by interval: a counter's interval is the records
/// since the counter before it, or, when it had none, the records right after it that add up to it. A covered delta is
/// dropped for its records; an uncovered one is an older Codex's estimate and counts. Records that don't add up to their
/// counter, or that come after a later one, make the file partial: the count can't be shown to be whole
fn cover(items: &[Item], file: &mut File) -> Vec<usize> {
    if !items.iter().any(|item| item.record) {
        return (0..items.len()).collect();
    }
    let mut out: Vec<usize> = Vec::new();
    let mut uncovered: Vec<usize> = Vec::new();
    let mut open: Option<Open> = None;
    let mut gap = Gap::default();
    let mut records = false;
    let mut last = f64::NEG_INFINITY;
    let settle = |open: &mut Option<Open>,
                  out: &mut Vec<usize>,
                  uncovered: &mut Vec<usize>,
                  file: &mut File| {
        if let Some(open) = open.take() {
            if open.late {
                file.skip();
            }
            out.push(open.item);
            uncovered.push(open.item);
        }
    };
    for (at, item) in items.iter().enumerate() {
        let event = &item.event;
        if item.record {
            out.push(at);
            records = true;
            if event.at < last {
                // a record from an earlier interval: it covers the uncovered counter it matches
                file.skip();
                let earlier = |counter: usize| {
                    let counter = &items[counter].event;
                    matches(counter, event) && counter.at <= event.at
                };
                let known = uncovered
                    .iter()
                    .rev()
                    .find(|counter| earlier(**counter) && out.contains(counter));
                if let Some(known) = known.copied() {
                    out.retain(|counter| *counter != known);
                } else if open.is_some_and(|open| earlier(open.item)) {
                    open = None;
                }
                continue;
            }
            gap.records.insert(event.key.clone(), at);
            gap.total = item.cumulative;
            continue;
        }
        last = event.at;
        if gap.records.is_empty() {
            settle(&mut open, &mut out, &mut uncovered, file);
            open = Some(Open {
                item: at,
                late: records,
            });
            continue;
        }
        let gap = std::mem::take(&mut gap);
        if open.is_some_and(|open| gap.covers(items, open.item)) {
            // the records after the open counter were its own: covered, and this counter is open now
            open = Some(Open {
                item: at,
                late: true,
            });
            continue;
        }
        // Codex's order: the records before this counter are its own
        if !gap.covers(items, at) {
            file.skip();
        }
        settle(&mut open, &mut out, &mut uncovered, file);
    }
    if open.is_some_and(|open| gap.records.is_empty() || !gap.covers(items, open.item)) {
        settle(&mut open, &mut out, &mut uncovered, file);
    }
    out
}

/// what a counter adds to the one before it; one that went down started over, and everything on it is new
fn delta(current: Counts, previous: Counts) -> Counts {
    let restarted = current.input < previous.input
        || current.output < previous.output
        || current.cache_read < previous.cache_read
        || current.cache_write < previous.cache_write;
    if restarted {
        return current;
    }
    Counts {
        input: current.input - previous.input,
        output: current.output - previous.output,
        cache_read: current.cache_read - previous.cache_read,
        cache_write: current.cache_write - previous.cache_write,
    }
}

/// a rollout's usage. Completion records are exact, one per response; older Codex only wrote cumulative counters, counted
/// as the deltas between them. A fork's file starts with its parent's history, copied or referenced, which is not the
/// fork's usage: its counters only set where the fork's own start from. Where that boundary can only be estimated, the
/// file is partial
pub fn read(file: &mut File, path: &Path, end: u64, index: &Rollouts) -> Result<()> {
    let from = origin(path, end)?;
    let session = from
        .own
        .clone()
        .or_else(|| ids(path).map(|(thread, _)| thread));
    if let Some(session) = &session {
        let about = Session {
            parent: from.spawner.as_deref().or(from.parent.as_deref()),
            subagent: from.subagent,
            project: from.project.as_deref(),
        };
        file.session(session, &about)?;
    }
    let plan = copied(path, end, &from)?;
    if matches!(plan, Copied::Burst) {
        file.skip();
    }
    let mut previous = Counts::default();
    // whether it is known where its own counter starts
    let mut baseline = true;
    if let Some((rollout, end)) = &from.base {
        match counter_at(file, index, rollout, *end, 0) {
            Some(start) => previous = start,
            None => {
                baseline = false;
                file.skip();
            }
        }
    }
    let mut items = Vec::new();
    let mut model: Option<String> = None;
    let mut copying = !matches!(plan, Copied::Nothing);
    let mut burst: Option<f64> = None;
    let mut at = 0;
    for row in rows(path, end)? {
        let Some(row) = row? else {
            file.skip();
            continue;
        };
        let index = at;
        at += 1;
        if index == 0 && is(&row, "session_meta") {
            continue;
        }
        let written = time(row.get("timestamp"));
        if copying {
            copying = match plan {
                Copied::Before(own) => index < own,
                _ => (written - *burst.get_or_insert(written)).abs() <= 1000.0,
            };
        }
        if is(&row, "turn_context") {
            model = text(payload(&row, "model")).map(str::to_owned).or(model);
        }
        let event = |key: String, counts: Counts| Event {
            key: format!("codex:{key}"),
            at: written,
            counts,
            model: model.clone(),
            session: session.clone(),
            ..Event::default()
        };
        if let Some(usage) = record(&row) {
            let thread = lower(payload(&row, "thread_id"));
            let foreign = thread.is_some() && from.own.is_some() && thread != from.own;
            // a record of another thread, or one in the copied history, is the parent's usage
            if copying || foreign {
                continue;
            }
            let response = payload(&row, "response_id").filter(|response| !response.is_null());
            let key = match response {
                Some(response) => word(Some(response)),
                None => format!("{}:{index}", path.display()),
            };
            let total = payload(&row, "total_usage").filter(|total| !total.is_null());
            items.push(Item {
                record: true,
                event: event(key, counts(usage)),
                cumulative: total.map(counts),
            });
        } else if let Some(usage) = counter(&row) {
            let current = counts(usage);
            let start = std::mem::replace(&mut previous, current);
            // a filled context window zeroes every part, and the counter runs on from zero
            if current.total() == 0 {
                continue;
            }
            if copying || !baseline {
                baseline = true;
                continue;
            }
            let added = delta(current, start);
            if added.total() > 0 {
                let key = format!(
                    "legacy:{}:{}",
                    word(row.get("timestamp")),
                    json::compact(usage)
                );
                items.push(Item {
                    record: false,
                    event: event(key, added),
                    cumulative: Some(current),
                });
            }
        }
    }
    for item in cover(&items, file) {
        file.event(&items[item].event)?;
    }
    Ok(())
}
