use super::die;
use crate::date::parse_time;
use crate::env;
use crate::error::{Error, Result};
use crate::identity::codex_principal;
use crate::json::{self, Object, Value, json};
use crate::providers::Provider;
use crate::quota::{codex_credentials, codex_lifetime};
use crate::store::{Slot, iso, list_slots, read_snapshot};
use crate::tokens::local::{claude_stats, local_tokens};
use crate::tokens::prices;
use crate::tokens::report::{Options, report};
use crate::tokens::{Counts, fixed};
use crate::types::{ProviderId, scrub};
use std::collections::{HashMap, HashSet};

pub struct Flags {
    pub local: bool,
    pub detailed: bool,
    /// --since, --until, --prices and --project
    pub window: [Option<String>; 4],
}

/// token counts of which some sources state only the total, or nothing
#[derive(Clone, Copy)]
struct Known {
    parts: Option<Counts>,
    total: Option<i64>,
}

impl From<Counts> for Known {
    fn from(counts: Counts) -> Self {
        Self {
            parts: Some(counts),
            total: Some(counts.total()),
        }
    }
}

impl Known {
    fn total(total: Option<i64>) -> Self {
        Self { parts: None, total }
    }

    /// a sum lacks what any part of it lacks
    fn add(&mut self, other: Self) {
        self.parts = self.parts.zip(other.parts).map(|(mut sum, counts)| {
            sum += counts;
            sum
        });
        self.total = self
            .total
            .zip(other.total)
            .map(|(a, b)| a.saturating_add(b));
    }

    fn json(&self) -> Value {
        let part = |of: fn(&Counts) -> i64| self.parts.as_ref().map(of);
        json!({
            "input": part(|counts| counts.input),
            "output": part(|counts| counts.output),
            "cacheRead": part(|counts| counts.cache_read),
            "cacheWrite": part(|counts| counts.cache_write),
            "total": self.total,
        })
    }
}

struct Row {
    slot: Option<String>,
    account: Option<String>,
    cloud_owned: bool,
    counts: Known,
    /// the slot whose login this one has too: it counts there
    duplicate_of: Option<String>,
    /// why an account total is missing
    note: Option<&'static str>,
}

impl Row {
    fn of(slot: &Slot, counts: Known) -> Self {
        Self {
            slot: Some(scrub(&slot.name)),
            account: Some(scrub(&slot.identity.describe())),
            cloud_owned: slot.is_cloud_owned(),
            counts,
            duplicate_of: None,
            note: None,
        }
    }

    fn json(&self) -> Value {
        Value::Object(json::object([
            ("slot", Some(self.slot.clone().into())),
            ("account", self.account.clone().map(Value::from)),
            ("cloudOwned", self.cloud_owned.then(|| true.into())),
            ("counts", Some(self.counts.json())),
            ("included", Some(self.duplicate_of.is_none().into())),
            ("duplicateOf", self.duplicate_of.clone().map(Value::from)),
            ("note", self.note.map(Value::from)),
        ]))
    }
}

/// what Claude Code's own /stats shows
struct Stats {
    counts: Counts,
    through: String,
    first_use: Option<f64>,
}

/// where a tool's counts come from
enum Source {
    Account,
    Local {
        /// the oldest reply still on this machine
        since: Option<f64>,
        stats: Option<Stats>,
    },
}

struct Tool {
    id: ProviderId,
    source: Source,
    rows: Vec<Row>,
    counts: Known,
    complete: bool,
    note: String,
}

impl Tool {
    fn is_account(&self) -> bool {
        matches!(self.source, Source::Account)
    }

    fn included(&self) -> impl Iterator<Item = &Row> {
        self.rows.iter().filter(|row| row.duplicate_of.is_none())
    }

    fn json(&self) -> Value {
        let (source, scope) = match self.source {
            Source::Account => ("account", "Account lifetime tokens reported by Codex"),
            Source::Local { .. } => ("local", "All retained records counted on this machine"),
        };
        let mut out = json::object([
            ("source", Some(source.into())),
            ("scope", Some(scope.into())),
            ("rows", Some(self.rows.iter().map(Row::json).collect())),
            ("counts", Some(self.counts.json())),
            ("complete", Some(self.complete.into())),
            ("note", Some(self.note.as_str().into())),
        ]);
        if let Source::Local { since, stats } = &self.source {
            let stats = stats.as_ref().map(|stats| {
                json!({
                    "counts": Known::from(stats.counts).json(),
                    "through": stats.through,
                    "firstUse": stats.first_use,
                })
            });
            out.extend(json::object([
                ("since", Some((*since).into())),
                ("claudeCode", stats),
            ]));
        }
        Value::Object(out)
    }
}

/// Codex's account route: one lifetime total per account, read with each slot's stored token, which is never renewed here.
/// Slots of one login (the same ChatGPT account and user, whatever their emails say) count once; two users of one
/// workspace are two. A slot whose token names no user can't be told apart from another slot of its workspace: such slots
/// count once, and the total is partial
fn account_tokens(provider: &dyn Provider) -> Result<Tool> {
    let slots = list_slots(provider.id())?;
    let mut logins = Vec::new();
    for slot in &slots {
        let snapshot = read_snapshot(provider.id(), &slot.name)?;
        let auth = snapshot
            .as_ref()
            .and_then(|stored| stored.document("auth.json"));
        logins.push((snapshot, codex_principal(auth.as_ref())));
    }
    let nameless = logins.iter().filter_map(|(_, principal)| match principal {
        Some((account, None)) => Some(account.clone()),
        _ => None,
    });
    let nameless: HashSet<String> = nameless.collect();
    let mut accounts: HashMap<(String, Option<String>), usize> = HashMap::new();
    let mut rows: Vec<Row> = Vec::new();
    let mut ambiguous = false;
    for (slot, (snapshot, principal)) in slots.iter().zip(logins) {
        let auth = snapshot
            .as_ref()
            .and_then(|stored| stored.file("auth.json"));
        let credentials = codex_credentials(auth.unwrap_or_default());
        let key = principal
            .filter(|_| credentials.is_some())
            .map(|(account, user)| {
                let user = user.filter(|_| !nameless.contains(&account));
                (account, user)
            });
        let known = key.as_ref().and_then(|key| accounts.get(key)).copied();
        if known.is_some()
            && key
                .as_ref()
                .is_some_and(|(account, _)| nameless.contains(account))
        {
            ambiguous = true;
        }
        let total = credentials
            .as_ref()
            .and_then(|(token, account)| codex_lifetime(token, account));
        let expiry = snapshot.as_ref().and_then(|stored| provider.expiry(stored));
        let mut row = Row::of(slot, Known::total(total));
        if total.is_none() {
            row.note = Some(if credentials.is_none() {
                "no ChatGPT login in this slot, so no account total"
            } else if expiry.is_some_and(|expiry| expiry <= env::now()) {
                "its stored access token has expired; loading the slot refreshes it"
            } else {
                "Codex reported no total for this slot's token"
            });
        }
        match (known, key) {
            (Some(known), _) => {
                let first = &mut rows[known];
                row.duplicate_of = first.slot.clone();
                if total > first.counts.total {
                    first.counts.total = total;
                    first.note = None;
                }
            }
            (None, Some(key)) => {
                accounts.insert(key, rows.len());
            }
            (None, None) => {}
        }
        rows.push(row);
    }
    let mut counts = Known::from(Counts::default());
    let mut complete = !ambiguous;
    for row in rows.iter().filter(|row| row.duplicate_of.is_none()) {
        complete &= row.counts.total.is_some();
        counts.add(Known::total(Some(row.counts.total.unwrap_or(0))));
    }
    let none = if slots.is_empty() {
        "No Codex slots are saved. "
    } else {
        ""
    };
    let unsure = if ambiguous {
        "Some slots of one workspace name no user, so they could not be told apart and count once. "
    } else {
        ""
    };
    Ok(Tool {
        id: provider.id(),
        source: Source::Account,
        rows,
        counts,
        complete,
        note: format!(
            "{none}The account endpoint supplies only a total. Slots of the same account and user count once. {unsure}Unavailable accounts are excluded from the known total; use --local for local records."
        ),
    })
}

/// what a tool's local counts leave out
fn coverage(id: ProviderId) -> &'static str {
    match id {
        ProviderId::Opencode => {
            "Only Go and Zen messages are counted, each attributed to the slot that held its key. "
        }
        ProviderId::Agy => {
            "Only replies agy records in its conversations count; its side calls (safety monitors) are not recorded. "
        }
        ProviderId::Codex => {
            "Older sessions use cumulative token counter deltas, which can be estimates. Mixed sessions decide coverage per counter interval and flag what can't be shown covered as partial. Forks don't count their parent's history again. "
        }
        _ => "",
    }
}

fn machine_tokens(id: ProviderId) -> Result<Tool> {
    let slots = list_slots(id)?;
    let local = local_tokens(id, &slots)?;
    let stats = (id == ProviderId::Claude)
        .then(claude_stats)
        .flatten()
        .map(|stats| {
            let mut counts = stats.counts;
            for (_, lines) in local.days.iter().filter(|(day, _)| *day > stats.through) {
                counts += *lines;
            }
            Stats {
                counts,
                through: stats.through,
                first_use: stats.first_use,
            }
        });
    let mut rows: Vec<Row> = Vec::new();
    for (slot, counts) in slots.iter().zip(&local.slots) {
        rows.push(Row::of(slot, (*counts).into()));
    }
    rows.push(Row {
        slot: None,
        account: None,
        cloud_owned: false,
        counts: local.unattributed.into(),
        duplicate_of: None,
        note: None,
    });
    let skipped = match local.skipped {
        0 => String::new(),
        skipped => format!("{skipped} records/files were skipped or had incomplete coverage. "),
    };
    Ok(Tool {
        id,
        source: Source::Local {
            since: local.since,
            stats,
        },
        rows,
        counts: local.total.into(),
        complete: local.skipped == 0,
        note: format!(
            "Time attribution starts at recorded loads and saves. {skipped}{}Deleted logs and other machines are not included.",
            coverage(id)
        ),
    })
}

/// 112,222,018,069 → 112.2B: three significant figures read at a glance
fn compact(value: i64) -> String {
    for (size, unit) in [(1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")] {
        let scaled = value as f64 / size;
        if scaled >= 1.0 {
            return format!("{}{unit}", fixed(scaled, usize::from(scaled < 100.0)));
        }
    }
    value.to_string()
}

/// 260_312_000_000 → 260.3b, as Claude Code's /stats writes it
fn amount(value: i64) -> String {
    let mut scaled = value as f64 / 1e3;
    if scaled < 1.0 {
        return value.to_string();
    }
    let mut units = ["k", "m", "b", "t"].into_iter().peekable();
    // 999,950 rounds to 1000.0k: that is 1.0m
    while let Some(unit) = units.next() {
        let text = fixed(scaled, 1);
        if units.peek().is_none() || text.len() < "1000.0".len() {
            return format!("{text}{unit}");
        }
        scaled /= 1e3;
    }
    value.to_string()
}

const BAR: f64 = 24.0;

fn bar(value: i64, max: i64) -> String {
    let blocks = (value as f64 / max as f64 * BAR).floor() as usize;
    if blocks == 0 {
        "▏".into()
    } else {
        "█".repeat(blocks)
    }
}

fn pad_start(text: &str, to: usize) -> String {
    format!("{}{text}", " ".repeat(to.saturating_sub(env::width(text))))
}

type Bar<'a> = (&'a str, Option<i64>, Option<String>);

/// label, amount and a bar scaled to the largest, largest first
fn bars(entries: &[Bar]) -> Vec<String> {
    let mut known: Vec<(&str, i64)> = entries
        .iter()
        .filter_map(|(label, value, _)| Some((*label, value.filter(|value| *value > 0)?)))
        .collect();
    known.sort_by_key(|(_, value)| std::cmp::Reverse(*value));
    let width = entries
        .iter()
        .map(|(label, ..)| env::width(label))
        .fold(10, usize::max);
    let amounts = known.iter().map(|(_, value)| env::width(&compact(*value)));
    let amounts = amounts.max().unwrap_or(0);
    let line = |label: &str, amount: &str, end: &str| {
        format!(
            "  {}  {}  {end}",
            env::pad(label, width),
            pad_start(amount, amounts)
        )
    };
    let max = known.first().map_or(0, |(_, value)| *value);
    let drawn = known
        .iter()
        .map(|(label, value)| line(label, &compact(*value), &bar(*value, max)));
    let missing = entries.iter().filter(|(_, value, _)| value.is_none());
    let missing =
        missing.map(|(label, _, note)| line(label, "-", note.as_deref().unwrap_or("unavailable")));
    drawn.chain(missing).collect()
}

fn title(id: ProviderId) -> &'static str {
    match id {
        ProviderId::Claude => "Claude",
        ProviderId::Codex => "Codex",
        ProviderId::Opencode => "OpenCode",
        ProviderId::Muse => "Muse",
        ProviderId::Grok => "Grok Build",
        ProviderId::Agy => "Antigravity",
    }
}

/// one tool: its total, then what it's made of (kinds of tokens on this Mac, or accounts from the account route)
fn card(tool: &Tool, width: usize) -> Vec<String> {
    let scope = if tool.is_account() {
        let accounts = tool.included().count();
        format!(
            "lifetime · {accounts} account{}",
            if accounts == 1 { "" } else { "s" }
        )
    } else {
        "this Mac · all time".into()
    };
    let total = tool.counts.total.map_or("unavailable".into(), |total| {
        format!("{} tokens", compact(total))
    });
    let partial = if tool.complete { "" } else { " · partial" };
    let mut lines = vec![format!(
        "{}{total}   {scope}{partial}",
        env::pad(title(tool.id), width)
    )];
    let slot = |row: &'_ Row| {
        row.counts
            .total
            .filter(|total| row.slot.is_some() && *total > 0)
    };
    if tool.is_account() {
        let rows = tool.included().map(|row| {
            let note = row.note.map(str::to_lowercase);
            (row.slot.as_deref().unwrap_or("?"), row.counts.total, note)
        });
        lines.extend(bars(&rows.collect::<Vec<Bar>>()));
        return lines;
    }
    let part = |of: fn(&Counts) -> i64| tool.counts.parts.as_ref().map(of);
    lines.extend(bars(&[
        ("cache read", part(|counts| counts.cache_read), None),
        ("cache write", part(|counts| counts.cache_write), None),
        ("output", part(|counts| counts.output), None),
        ("input", part(|counts| counts.input), None),
    ]));
    // the split by account, once switches made with this build have attributed anything
    let named = |row: &'_ Row| slot(row).is_some();
    if tool.rows.iter().any(named) {
        let rows = tool
            .rows
            .iter()
            .filter(|row| row.slot.is_none() || named(row));
        let rows = rows.map(|row| {
            (
                row.slot.as_deref().unwrap_or("earlier"),
                row.counts.total,
                None,
            )
        });
        lines.extend([String::new(), "  by account".into()]);
        lines.extend(bars(&rows.collect::<Vec<Bar>>()));
    }
    lines
}

fn breakdown(counts: &Counts) -> [String; 4] {
    [
        format!("input {}", amount(counts.input)),
        format!("output {}", amount(counts.output)),
        format!("cache read {}", amount(counts.cache_read)),
        format!("cache write {}", amount(counts.cache_write)),
    ]
}

/// what Claude's total covers, and what Claude Code's own /stats says instead
fn claude_notes(tool: &Tool) -> Vec<String> {
    let Source::Local { since, stats } = &tool.source else {
        return Vec::new();
    };
    let day = |at: f64| iso(at)[..10].to_owned();
    let mut notes = Vec::new();
    if let Some(since) = since.map(day) {
        let first = stats.as_ref().and_then(|stats| stats.first_use);
        let first = first.filter(|first| *first != 0.0).map(day);
        let missing = first.filter(|first| *first < since).map_or_else(String::new, |first| {
            format!(" Claude Code deletes logs older than cleanupPeriodDays, so usage from {first} until then is missing here.")
        });
        notes.push(format!(
            "claude counts the logs Claude Code still keeps, from {since}.{missing}"
        ));
    }
    if let Some(stats) = stats {
        let total = amount(stats.counts.total());
        let parts = breakdown(&stats.counts).join(", ");
        notes.push(format!("Claude Code's /stats says {total} ({parts}): it counts a reply once per content block it logged, and keeps deleted days."));
    }
    notes
}

fn notes_of(tools: &[Tool]) -> Vec<String> {
    let claude = tools.iter().find(|tool| tool.id == ProviderId::Claude);
    claude.map(claude_notes).unwrap_or_default()
}

/// a tool's total; an account total no account reported is unknown, not zero
fn stated(tool: &Tool) -> Option<i64> {
    let unknown = tool.is_account()
        && tool.included().next().is_some()
        && tool.included().all(|row| row.counts.total.is_none());
    tool.counts.total.filter(|_| !unknown)
}

/// the grand total (with more than one tool), then one line per tool: its total and what it is made of, names and amounts
/// in shared columns
fn summary(tools: &[Tool], overall: &Known, complete: bool) -> Vec<String> {
    let mut lines: Vec<(Vec<String>, Vec<String>)> = Vec::new();
    let partial = |complete: bool| (!complete).then(|| "partial".to_owned());
    if tools.len() != 1 {
        // a tool that reports only a total leaves the grand total's parts to the others
        let mut parts = Counts::default();
        for counts in tools.iter().filter_map(|tool| tool.counts.parts) {
            parts += counts;
        }
        let without = tools.iter().filter(|tool| tool.counts.parts.is_none());
        let without: Vec<&str> = without.map(|tool| tool.id.name()).collect();
        let without =
            (!without.is_empty()).then(|| format!("parts leave out {}", without.join(", ")));
        let total = overall.total.map_or("unknown".into(), amount);
        let mut cells = vec!["total".into(), total];
        cells.extend(breakdown(&parts));
        lines.push((
            cells,
            without.into_iter().chain(partial(complete)).collect(),
        ));
    }
    for tool in tools {
        let total = stated(tool);
        let mut cells = vec![
            tool.id.name().into(),
            total.map_or("unknown".into(), amount),
        ];
        match (total, &tool.counts.parts) {
            (None, _) => cells.push("unavailable".into()),
            (_, Some(parts)) => cells.extend(breakdown(parts)),
            (_, None) => cells.push("account lifetime total, no breakdown".into()),
        }
        lines.push((cells, partial(tool.complete).into_iter().collect()));
    }
    // a row's last cell is not padded, so it never sets a column's width
    let width = |at: usize| {
        let cells = lines
            .iter()
            .filter(|(cells, _)| at < 2 || at + 1 < cells.len());
        cells
            .map(|(cells, _)| env::width(&cells[at]))
            .max()
            .unwrap_or(0)
    };
    let widths: Vec<usize> = (0..6).map(width).collect();
    let line = |(cells, remarks): &(Vec<String>, Vec<String>)| {
        let cells = cells.iter().enumerate().map(|(at, cell)| match at {
            1 => pad_start(cell, widths[1]),
            at if at + 1 < cells.len() => env::pad(cell, widths[at]),
            _ => cell.clone(),
        });
        let cells = cells.collect::<Vec<_>>().join("   ");
        if remarks.is_empty() {
            return cells;
        }
        format!("{cells}   ({})", remarks.join(", "))
    };
    let mut out: Vec<String> = lines.iter().map(line).collect();
    let notes = notes_of(tools);
    if !notes.is_empty() {
        out.push(String::new());
        out.extend(notes);
    }
    out
}

fn cards(tools: &[Tool], overall: &Known, complete: bool) -> Vec<String> {
    let names = tools.iter().map(|tool| env::width(title(tool.id)) + 1);
    let width = names.fold(9, usize::max);
    let mut out = Vec::new();
    for tool in tools {
        out.extend(card(tool, width));
        let notes = notes_of(std::slice::from_ref(tool));
        if !notes.is_empty() {
            out.push(String::new());
            out.extend(notes.iter().map(|note| format!("  {note}")));
        }
        out.push(String::new());
    }
    match overall.total.filter(|_| tools.len() > 1) {
        Some(total) => {
            let partial = if complete { "" } else { "   (partial)" };
            out.push(format!(
                "{}{} tokens{partial}",
                env::pad("Total", width),
                compact(total)
            ));
        }
        None => {
            out.pop();
        }
    }
    out
}

/// 1234567 → 1,234,567
fn grouped(value: i64) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

fn window(providers: &[&dyn Provider], asked: &Flags, as_json: bool) -> Result<()> {
    let [since, until, list, project] = asked.window.each_ref().map(Option::as_deref);
    let Some(since) = json::filled(since) else {
        return die("--until, --prices and --project need --since");
    };
    let now = env::now();
    let since = parse_time(since, now)?;
    let until = parse_time(until.unwrap_or("now"), now)?;
    if until <= since {
        return die("--until must be later than --since");
    }
    let prices =
        match list {
            None => None,
            Some("openrouter") => Some(prices::openrouter().map_err(|why| {
                Error::new(format!("could not read OpenRouter's model list: {why}"))
            })?),
            Some(other) => return die(format!("--prices takes openrouter, not \"{other}\"")),
        };
    let providers: Vec<ProviderId> = providers.iter().map(|provider| provider.id()).collect();
    let found = report(&Options {
        since,
        until,
        providers: &providers,
        project: json::filled(project),
        prices: prices.as_ref(),
    })?;
    if as_json {
        env::print_json(&found);
        return Ok(());
    }
    env::println(told(&found).join("\n"));
    Ok(())
}

/// a report in a few lines
fn told(report: &Value) -> Vec<String> {
    let at = |path: &str| report.pointer(path).unwrap_or(&Value::Null);
    let word = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let number = |value: &Value| grouped(value.as_i64().unwrap_or(0));
    let total = |kind: &str| number(at(&format!("/totals/{kind}_tokens")));
    let scope = if at("/scope") == "project" {
        "one project"
    } else {
        "this machine"
    };
    let mut out = vec![
        format!(
            "{} to {} ({scope})",
            word(at("/window/since")),
            word(at("/window/until"))
        ),
        format!(
            "total {}: input {}, output {}, cache read {}, cache write {}",
            total("total"),
            total("input"),
            total("output"),
            total("cache_read"),
            total("cache_write")
        ),
        format!(
            "sessions: {} main, {} subagents",
            at("/sessions/main"),
            at("/sessions/subagents")
        ),
    ];
    if let Some(cost) = at("/totals/api_cost_usd").as_f64() {
        let whole = at("/totals/api_cost_complete") == true;
        let missing = if whole {
            ""
        } else {
            " (some models unpriced, see notes)"
        };
        out.push(format!(
            "API cost at OpenRouter prices: ${}{missing}",
            fixed(cost, 2)
        ));
    }
    out.push(String::new());
    let list = |path: &str| at(path).as_array().cloned().unwrap_or_default();
    for model in list("/by_model") {
        let harness = env::pad(&word(&model["harness"]), 9);
        let name = env::pad(&word(&model["model"]), 32);
        out.push(format!(
            "{harness}{name}{}",
            pad_start(&number(&model["total_tokens"]), 18)
        ));
    }
    let notes = list("/notes");
    if !notes.is_empty() {
        out.push(String::new());
        out.extend(notes.iter().map(word));
    }
    out
}

pub fn tokens(providers: &[&dyn Provider], as_json: bool, asked: &Flags) -> Result<()> {
    if asked.window.iter().any(Option::is_some) {
        return window(providers, asked, as_json);
    }
    let mut tools = Vec::new();
    let mut overall = Known::from(Counts::default());
    let mut complete = true;
    for provider in providers {
        let id = provider.id();
        let tool = if id == ProviderId::Codex && !asked.local {
            account_tokens(*provider)
        } else {
            machine_tokens(id)
        };
        let tool = tool.map_err(|error| Error::new(scrub(&error.message)))?;
        overall.add(tool.counts);
        complete &= tool.complete;
        tools.push(tool);
    }
    if as_json {
        let by_name: Object = tools
            .iter()
            .map(|tool| (tool.id.name().to_owned(), tool.json()))
            .collect();
        env::print_json(&json!({
            "providers": by_name,
            "overall": overall.json(),
            "complete": complete,
            "scope": "Sum of the reported provider totals; account and local coverage can differ",
        }));
        return Ok(());
    }
    let lines = if asked.detailed {
        cards(&tools, &overall, complete)
    } else {
        summary(&tools, &overall, complete)
    };
    env::println(lines.join("\n"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn amounts_are_short() {
        for (value, long, short) in [
            (0, "0", "0"),
            (999, "999", "999"),
            (1000, "1.0K", "1.0k"),
            (1250, "1.3K", "1.3k"),
            (99_960, "100.0K", "100.0k"),
            (112_222_018_069, "112B", "112.2b"),
            (999_949, "1000K", "999.9k"),
            (999_950, "1000K", "1.0m"),
            (999_950_000_000, "1000B", "1.0t"),
            (1_234_000_000_000_000, "1234T", "1234.0t"),
        ] {
            assert_eq!(
                (compact(value).as_str(), amount(value).as_str()),
                (long, short)
            );
        }
        assert_eq!(
            [0, 999, 1000, 1_234_567].map(grouped),
            ["0", "999", "1,000", "1,234,567"]
        );
    }
}
