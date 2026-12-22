use super::Counts;
use super::cache::{self, Scan};
use super::local::counts_at;
use super::prices::{Price, PriceList};
use crate::env;
use crate::error::Result;
use crate::fsx::plain_path;
use crate::history::sha256;
use crate::json::{self, Object, Value, json};
use crate::quota::round;
use crate::store::iso;
use crate::types::ProviderId;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// the version both CLIs report
static VERSION: LazyLock<String> = LazyLock::new(|| {
    let package = json::parse(include_str!("../../../cli/package.json")).unwrap_or_default();
    let version = package.get("version").and_then(Value::as_str);
    version.unwrap_or_default().to_owned()
});

/// token counts as the report states them
#[derive(Clone, Copy, Default)]
pub struct Tokens(pub Counts);

impl Tokens {
    fn fields(&self) -> Object {
        let Counts {
            input,
            output,
            cache_read,
            cache_write,
        } = self.0;
        json::object([
            ("input_tokens", Some(input.into())),
            ("output_tokens", Some(output.into())),
            ("cache_read_tokens", Some(cache_read.into())),
            ("cache_write_tokens", Some(cache_write.into())),
            ("total_tokens", Some(self.0.total().into())),
        ])
    }

    /// these counts between the fields before them and the ones after
    fn within<const A: usize, const B: usize>(
        &self,
        before: [(&str, Value); A],
        after: [(&str, Option<Value>); B],
    ) -> Value {
        let mut out = json::object(before.map(|(key, value)| (key, Some(value))));
        out.extend(self.fields());
        out.extend(json::object(after));
        Value::Object(out)
    }
}

pub struct Options<'a> {
    pub since: f64,
    pub until: f64,
    pub providers: &'a [ProviderId],
    /// only sessions whose working directory is this one or inside it
    pub project: Option<&'a str>,
    pub prices: Option<&'a PriceList>,
}

/// who served a model: its name says it for the known families, else the harness's own
fn provider_of(harness: ProviderId, model: Option<&str>, scope: Option<&str>) -> String {
    let name = model.unwrap_or_default().to_lowercase();
    if let Some((vendor, _)) = name.split_once('/') {
        return vendor.into();
    }
    let starts = |families: &[&str]| families.iter().any(|family| name.starts_with(family));
    let numbered = name
        .strip_prefix('o')
        .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()));
    let known = if starts(&["claude"]) {
        "anthropic"
    } else if numbered || starts(&["gpt", "codex", "chatgpt"]) {
        "openai"
    } else if starts(&["gemini", "gemma"]) {
        "google"
    } else if starts(&["grok"]) {
        "xai"
    } else if starts(&["llama", "muse"]) {
        "meta"
    } else {
        match harness {
            ProviderId::Claude => "anthropic",
            ProviderId::Codex => "openai",
            ProviderId::Grok => "xai",
            ProviderId::Agy => "google",
            ProviderId::Muse => "meta",
            ProviderId::Opencode => scope
                .filter(|scope| !scope.is_empty())
                .unwrap_or("opencode"),
        }
    };
    known.into()
}

/// an id that names a session without saying anything about it
fn opaque(harness: ProviderId, id: &str) -> String {
    sha256(&format!("{}\0{id}", harness.name()))[..16].into()
}

/// where a path leads, or the path itself when nothing is there
fn real(path: &Path) -> PathBuf {
    if let Ok(real) = std::fs::canonicalize(path) {
        return plain_path(real);
    }
    let here = std::env::current_dir().unwrap_or_default();
    let path = env::join(here, &path.to_string_lossy());
    // on Windows a folder has a short name too: the folders that are still there get their real one
    let resolved = path.ancestors().filter(|_| cfg!(windows)).find_map(|dir| {
        let real = plain_path(std::fs::canonicalize(dir).ok()?);
        Some(real.join(path.strip_prefix(dir).ok()?))
    });
    resolved.unwrap_or(path)
}

type SessionKey = (ProviderId, String);
/// the CLI that used a model, who served it, and its name
type ModelKey = (ProviderId, String, String);

/// what the logs say about a session
#[derive(Default)]
struct About {
    parent: Option<String>,
    subagent: bool,
    project: Option<String>,
    /// its first reply
    first: Option<f64>,
}

/// a reply as one log has it
struct Row {
    harness: ProviderId,
    key: String,
    at: Option<f64>,
    counts: Counts,
    model: Option<String>,
    scope: Option<String>,
    session: Option<String>,
}

#[derive(Default)]
struct Sum {
    tokens: Tokens,
    replies: i64,
}

impl Sum {
    fn add(&mut self, counts: Counts) {
        self.tokens.0 += counts;
        self.replies += 1;
    }
}

#[derive(Default)]
struct Hour {
    tokens: Tokens,
    sessions: HashSet<usize>,
    /// by the model's place in the report's
    models: IndexMap<usize, Tokens>,
}

struct Session {
    first: f64,
    last: f64,
    tokens: Tokens,
}

fn harness(name: String) -> ProviderId {
    ProviderId::of(&name).unwrap_or(ProviderId::Claude)
}

fn sessions(db: &Connection, list: &str) -> Result<HashMap<SessionKey, About>> {
    let mut sessions: HashMap<SessionKey, About> = HashMap::new();
    let mut known = db.prepare(&format!(
        "SELECT f.provider, s.id, max(s.parent), max(s.subagent), max(s.project)
        FROM sessions s JOIN files f ON f.id = s.file WHERE f.active = 1 AND f.provider IN ({list}) GROUP BY f.provider, s.id"
    ))?;
    let mut rows = known.query([])?;
    while let Some(row) = rows.next()? {
        let about = About {
            parent: row.get(2)?,
            subagent: row.get(3)?,
            project: row.get(4)?,
            first: None,
        };
        sessions.insert((harness(row.get(0)?), row.get(1)?), about);
    }
    let mut began = db.prepare(&format!(
        "SELECT f.provider, e.session, min(e.at) FROM events e JOIN files f ON f.id = e.file
        WHERE f.active = 1 AND f.provider IN ({list}) AND e.session IS NOT NULL GROUP BY f.provider, e.session"
    ))?;
    let mut rows = began.query([])?;
    while let Some(row) = rows.next()? {
        let key = (harness(row.get(0)?), row.get(1)?);
        sessions.entry(key).or_default().first = row.get(2)?;
    }
    Ok(sessions)
}

/// every reply in the window, by the time its own log line gives
struct Report<'a> {
    options: &'a Options<'a>,
    about: HashMap<SessionKey, About>,
    /// whether a working directory is in the project asked for
    inside: HashMap<String, bool>,
    project: Option<PathBuf>,
    totals: Sum,
    untimed: Sum,
    models: IndexMap<ModelKey, Sum>,
    hours: BTreeMap<i64, Hour>,
    sessions: IndexMap<SessionKey, Session>,
}

impl Report<'_> {
    fn in_project(&mut self, directory: Option<String>) -> bool {
        let Some(project) = &self.project else {
            return true;
        };
        directory.is_some_and(|directory| {
            let inside = || real(Path::new(&directory)).starts_with(project);
            *self.inside.entry(directory.clone()).or_insert_with(inside)
        })
    }

    /// counts one reply from every log line that states it. One logged in more than one file (a copied subagent log, a
    /// fork, a resumed session) counts once, for the session that logged it first
    fn count(&mut self, rows: Vec<Row>) {
        let first = |row: &Row| {
            let session = (row.harness, row.session.clone()?);
            self.about.get(&session)?.first
        };
        let rank = |row: &Row| {
            let last = "\u{ffff}".to_owned();
            let at = [row.at, first(row)].map(|at| at.unwrap_or(f64::INFINITY));
            (at, row.session.clone().unwrap_or(last))
        };
        let owner = rows
            .iter()
            .map(|row| (rank(row), row))
            .reduce(|owner, row| {
                let order = row.0.partial_cmp(&owner.0);
                if order == Some(std::cmp::Ordering::Less) {
                    row
                } else {
                    owner
                }
            });
        let Some((_, owner)) = owner else {
            return;
        };
        let (harness, session) = (owner.harness, owner.session.clone());
        let mut counts = Counts::default();
        for row in &rows {
            counts.input = counts.input.max(row.counts.input);
            counts.output = counts.output.max(row.counts.output);
            counts.cache_read = counts.cache_read.max(row.counts.cache_read);
            counts.cache_write = counts.cache_write.max(row.counts.cache_write);
        }
        let at = rows.iter().filter_map(|row| row.at).reduce(f64::min);
        let model = rows.iter().find_map(|row| row.model.clone());
        let scope = rows.iter().find_map(|row| row.scope.clone());

        let about = session
            .clone()
            .and_then(|session| self.about.get(&(harness, session)));
        let directory = about.and_then(|about| about.project.clone());
        if !self.in_project(directory) {
            return;
        }
        let Some(at) = at else {
            self.untimed.add(counts);
            return;
        };
        if at < self.options.since || at >= self.options.until {
            return;
        }
        self.totals.add(counts);
        let provider = provider_of(harness, model.as_deref(), scope.as_deref());
        let model =
            self.models
                .entry((harness, provider, model.unwrap_or_else(|| "unknown".into())));
        let place = model.index();
        model.or_default().add(counts);
        let session = session.unwrap_or_else(|| "unknown".into());
        let session = self.sessions.entry((harness, session));
        let hour = self
            .hours
            .entry((at / 3_600_000.0).floor() as i64)
            .or_default();
        hour.tokens.0 += counts;
        hour.models.entry(place).or_default().0 += counts;
        hour.sessions.insert(session.index());
        let session = session.or_insert(Session {
            first: at,
            last: at,
            tokens: Tokens::default(),
        });
        session.first = session.first.min(at);
        session.last = session.last.max(at);
        session.tokens.0 += counts;
    }
}

/// what the tokens cost, and the models whose tokens have no price
struct Costs<'a> {
    /// by the model's place in the report's
    prices: Vec<Option<&'a Price>>,
    unpriced: IndexSet<usize>,
}

fn cents(value: f64) -> f64 {
    round(value * 1e9) / 1e9
}

impl Costs<'_> {
    fn of(&self, model: usize, tokens: &Tokens) -> Option<f64> {
        self.prices[model]?.cost(tokens)
    }

    fn sum<'t>(&mut self, models: impl Iterator<Item = (usize, &'t Tokens)>) -> f64 {
        let mut total = 0.0;
        for (model, tokens) in models {
            match self.of(model, tokens) {
                Some(cost) => total += cost,
                None if tokens.0.total() > 0 => {
                    self.unpriced.insert(model);
                }
                None => {}
            }
        }
        cents(total)
    }
}

/// what every CLI's logs on this machine say was used in a window
pub fn report(options: &Options) -> Result<Value> {
    let db = cache::open()?;
    let mut scan = Scan::default();
    for provider in options.providers {
        cache::scan(&db, *provider, &mut scan)?;
    }
    let names: Vec<String> = options
        .providers
        .iter()
        .map(|id| format!("'{}'", id.name()))
        .collect();
    let list = names.join(", ");
    let mut report = Report {
        options,
        about: sessions(&db, &list)?,
        inside: HashMap::new(),
        project: options.project.map(|project| real(Path::new(project))),
        totals: Sum::default(),
        untimed: Sum::default(),
        models: IndexMap::new(),
        hours: BTreeMap::new(),
        sessions: IndexMap::new(),
    };
    {
        // a reply's time is its earliest logged one: only replies whose earliest time is in the window, or that have
        // none, are read
        let mut replies = db.prepare(&format!(
            "WITH keys AS (SELECT e.key FROM events e JOIN files f ON f.id = e.file WHERE f.active = 1 AND f.provider IN ({list})
              GROUP BY e.key HAVING min(e.at) IS NULL OR (min(e.at) >= ?1 AND min(e.at) < ?2))
            SELECT f.provider, e.key, e.at, e.input, e.output, e.cacheRead, e.cacheWrite, e.model, e.scope, e.session
            FROM events e JOIN files f ON f.id = e.file
            WHERE f.active = 1 AND f.provider IN ({list}) AND e.key IN keys ORDER BY f.provider, e.key"
        ))?;
        let mut replies = replies.query([options.since, options.until])?;
        let mut group: Vec<Row> = Vec::new();
        while let Some(row) = replies.next()? {
            let row = Row {
                harness: harness(row.get(0)?),
                key: row.get(1)?,
                at: row.get(2)?,
                counts: counts_at(row, 3)?,
                model: row.get(7)?,
                scope: row.get(8)?,
                session: row.get(9)?,
            };
            if group
                .first()
                .is_some_and(|first| first.harness != row.harness || first.key != row.key)
            {
                report.count(std::mem::take(&mut group));
            }
            group.push(row);
        }
        report.count(group);
    }
    db.execute_batch("COMMIT")?;
    Ok(report.write(&scan))
}

impl Report<'_> {
    fn write(self, scan: &Scan) -> Value {
        let Options {
            since,
            until,
            project,
            prices,
            ..
        } = *self.options;
        let priced = |((_, provider, model), _): (&ModelKey, &Sum)| {
            prices.filter(|_| model != "unknown")?.of(model, provider)
        };
        let mut costs = Costs {
            prices: self.models.iter().map(priced).collect(),
            unpriced: IndexSet::new(),
        };
        let price_of = |price: &Price| {
            json!({
                "input": price.input, "output": price.output, "cache_read": price.cache_read, "cache_write": price.cache_write,
                "openrouter_id": price.id, "source": "openrouter", "checked_at": prices.map(|prices| &prices.checked_at),
            })
        };
        let mut by_model: Vec<_> = self.models.iter().enumerate().collect();
        by_model.sort_by_key(|(_, (_, sum))| std::cmp::Reverse(sum.tokens.0.total()));
        let by_model: Vec<Value> = by_model
            .into_iter()
            .map(|(place, ((harness, provider, model), sum))| {
                let price = costs.prices[place].map(price_of);
                let cost = costs.of(place, &sum.tokens).map(cents);
                sum.tokens.within(
                    [
                        ("model", model.as_str().into()),
                        ("provider", provider.as_str().into()),
                        ("harness", harness.name().into()),
                        ("replies", sum.replies.into()),
                    ],
                    [
                        ("price_usd_per_mtok", prices.map(|_| price.into())),
                        ("api_cost_usd", prices.map(|_| cost.into())),
                    ],
                )
            })
            .collect();
        let mut by_hour = Vec::new();
        for (hour, used) in &self.hours {
            let models = used.models.iter().map(|(model, tokens)| (*model, tokens));
            let cost = prices.map(|_| costs.sum(models).into());
            by_hour.push(used.tokens.within(
                [("hour", iso(*hour as f64 * 3_600_000.0).into())],
                [
                    ("active_sessions", Some(used.sessions.len().into())),
                    ("api_cost_usd", cost),
                ],
            ));
        }
        let mut by_session: Vec<_> = self.sessions.iter().collect();
        by_session.sort_by(|(_, a), (_, b)| a.first.total_cmp(&b.first));
        let mut main = 0;
        let by_session: Vec<Value> = by_session
            .into_iter()
            .map(|(key, session)| {
                let (harness, id) = key;
                let about = self.about.get(key);
                let subagent = about.is_some_and(|about| about.subagent);
                main += usize::from(!subagent);
                let parent = about.and_then(|about| json::filled(about.parent.as_deref()));
                session.tokens.within(
                    [
                        ("id", opaque(*harness, id).into()),
                        ("harness", harness.name().into()),
                        ("kind", if subagent { "subagent" } else { "main" }.into()),
                        (
                            "parent",
                            parent.map(|parent| opaque(*harness, parent)).into(),
                        ),
                        ("first_message_at", iso(session.first).into()),
                        ("last_message_at", iso(session.last).into()),
                    ],
                    [],
                )
            })
            .collect();
        let models = self
            .models
            .values()
            .enumerate()
            .map(|(place, sum)| (place, &sum.tokens));
        let cost = prices.map(|_| costs.sum(models));
        let totals = self.totals.tokens.within(
            [],
            [
                ("replies", Some(self.totals.replies.into())),
                ("api_cost_usd", cost.map(Value::from)),
                (
                    "api_cost_complete",
                    cost.map(|_| costs.unpriced.is_empty().into()),
                ),
            ],
        );

        let mut notes = Vec::new();
        if self.untimed.replies > 0 {
            let Sum { tokens, replies } = &self.untimed;
            let tokens = tokens.0.total();
            notes.push(format!("{replies} replies ({tokens} tokens) have no time in their logs: stated under untimed, in no total"));
        }
        if scan.skipped > 0 {
            notes.push(format!("{} log lines or files could not be read whole (damaged, being written, or of an unknown layout): the totals may be short by them", scan.skipped));
        }
        if project.is_some() {
            notes.push("scoped to one project directory: sessions whose logs record no working directory (agy, Muse, some OpenCode and Grok logs) are left out".into());
        }
        if let Some(prices) = prices {
            notes.push(format!("prices: OpenRouter's public list at {}, per million tokens; a model maps to an OpenRouter id by its name without a release date or effort suffix, under its provider's prefix, exact ids only", prices.checked_at));
            notes.push("cache writes are priced at OpenRouter's input_cache_write; for Anthropic that is the 5-minute write, and Claude Code's 1-hour writes cost more".into());
            for model in &costs.unpriced {
                let Some(((harness, provider, model), sum)) = self.models.get_index(*model) else {
                    continue;
                };
                let (harness, tokens) = (harness.name(), sum.tokens.0.total());
                notes.push(format!("no public price for {model} ({provider}, {harness}): {tokens} tokens have a null cost and are left out of every api_cost_usd"));
            }
        }
        let harnesses: Vec<&str> = self.options.providers.iter().map(|id| id.name()).collect();
        let untimed = self
            .untimed
            .tokens
            .within([], [("replies", Some(self.untimed.replies.into()))]);
        let source = prices.map(|prices| json!({ "source": "openrouter", "url": prices.url, "checked_at": prices.checked_at }));
        Value::Object(json::object([
            (
                "tool",
                Some(json!({ "name": "kyora-switch", "version": *VERSION })),
            ),
            ("generated_at", Some(iso(env::now()).into())),
            (
                "window",
                Some(json!({ "since": iso(since), "until": iso(until) })),
            ),
            ("harnesses", Some(harnesses.into())),
            (
                "scope",
                Some(
                    if project.is_some() {
                        "project"
                    } else {
                        "machine"
                    }
                    .into(),
                ),
            ),
            (
                "sessions",
                Some(json!({ "main": main, "subagents": by_session.len() - main })),
            ),
            ("totals", Some(totals)),
            ("untimed", Some(untimed)),
            ("prices", source),
            ("by_model", Some(by_model.into())),
            ("by_hour", Some(by_hour.into())),
            ("by_session", Some(by_session.into())),
            (
                "files",
                Some(
                    json!({ "read": scan.read, "cached": scan.cached, "unreadable": scan.skipped }),
                ),
            ),
            ("notes", Some(notes.into())),
        ]))
    }
}
