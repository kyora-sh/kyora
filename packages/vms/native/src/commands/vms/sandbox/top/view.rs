use crate::commands::vms::sandbox::{padded, plain};
use crate::core::units::{fixed, json_number, parse_time};
use kyora_switch::json::{lossy, number};
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::HashMap;

const KEPT: usize = 180;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Sort {
    Cpu,
    Memory,
    Name,
    Net,
}

impl Sort {
    pub fn next(self) -> Self {
        match self {
            Self::Cpu => Self::Memory,
            Self::Memory => Self::Name,
            Self::Name => Self::Net,
            Self::Net => Self::Cpu,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Memory => "memory",
            Self::Name => "name",
            Self::Net => "net",
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Usage {
    cpu: Option<f64>,
    memory: Option<f64>,
    rx: Option<f64>,
    tx: Option<f64>,
}

/// a VM as the server describes it, with what its last two reports say of its use
pub struct Row {
    vm: Map<String, Value>,
    usage: Usage,
}

impl Row {
    fn get(&self, name: &str) -> &Value {
        self.vm.get(name).unwrap_or(&Value::Null)
    }

    fn number(&self, name: &str) -> f64 {
        self.get(name).as_f64().unwrap_or_default()
    }

    pub fn id(&self) -> &str {
        self.get("id").as_str().unwrap_or_default()
    }

    pub fn region(&self) -> &str {
        self.get("region").as_str().unwrap_or_default()
    }

    fn name(&self) -> &str {
        self.get("name").as_str().unwrap_or_else(|| self.id())
    }

    fn sample(&self) -> &Value {
        self.get("sample")
    }

    pub fn sampled_at(&self) -> Option<f64> {
        self.sample()["sampledAt"].as_f64()
    }

    fn guest(&self, name: &str) -> Option<f64> {
        self.sample()["guest"][name].as_f64()
    }

    fn disk(&self) -> String {
        let used = self
            .guest("diskUsedBytes")
            .or_else(|| self.sample()["diskUsedBytes"].as_f64());
        let total = self
            .guest("diskTotalBytes")
            .unwrap_or_else(|| self.number("diskGb") * 2_f64.powi(30));
        format!("{}/{}", bytes(used), bytes(Some(total)))
    }

    pub fn json(&self) -> Value {
        let mut row = self.vm.clone();
        for (name, value) in [
            ("cpuPercent", self.usage.cpu),
            ("memoryUsedMb", self.usage.memory),
            ("netRxPerSecond", self.usage.rx),
            ("netTxPerSecond", self.usage.tx),
        ] {
            row.insert(name.to_owned(), value.map_or(Value::Null, json_number));
        }
        Value::Object(row)
    }
}

pub struct State {
    pub account: String,
    pub rows: Vec<Row>,
    history: HashMap<String, Vec<Usage>>,
    pub sort: Sort,
    pub filter: String,
    pub region: Option<String>,
    pub selected: Option<String>,
    pub detail: bool,
    pub editing: bool,
    pub now: f64,
}

fn growth(after: Option<f64>, before: Option<f64>, seconds: f64) -> Option<f64> {
    let (after, before) = (after?, before?);
    (after >= before && seconds > 0.0).then_some((after - before) / seconds)
}

fn agree(a: &Value, b: &Value, names: &[&str]) -> bool {
    a.is_object() && b.is_object() && names.iter().all(|name| a[*name] == b[*name])
}

/// what a VM used between two reports: unknown where a counter started over or missed something
fn usage(vm: &Map<String, Value>, before: &Value) -> Usage {
    let null = Value::Null;
    let (a, b) = (vm.get("sample").unwrap_or(&null), before);
    let both = |name: &str| Some((a[name].as_f64()?, b[name].as_f64()?));
    let same = agree(a, b, &["startedAt", "lifetime", "generation", "resets"]);
    let sampled = both("sampledAt");
    let ordered = same && both("sequence").or(sampled).is_some_and(|(a, b)| a > b);
    let seconds = if ordered {
        both("wallSeconds")
            .map(|(a, b)| a - b)
            .or_else(|| sampled.map(|(a, b)| (a - b) / 1000.0))
            .unwrap_or_default()
    } else {
        0.0
    };
    let rate = |counter: &str, seconds: f64| {
        let known = same
            && !a["verifiedAt"][counter].is_null()
            && !b["verifiedAt"][counter].is_null()
            && !a["gaps"][counter].is_null()
            && a["gaps"][counter] == b["gaps"][counter];
        known
            .then(|| growth(a[counter].as_f64(), b[counter].as_f64(), seconds))
            .flatten()
    };
    let vcpus = vm.get("vcpus").and_then(Value::as_f64).unwrap_or_default();
    // memMbSeconds covers measured time only: the gap that grew in the interval is no part of it
    let measured = both("memoryGapMs")
        .filter(|(a, b)| a >= b)
        .map(|(a, b)| seconds - (a - b) / 1000.0)
        .filter(|measured| *measured > 0.0);
    Usage {
        cpu: rate("cpuUsec", seconds)
            .filter(|_| vcpus > 0.0)
            .map(|cpu| cpu / (vcpus * 1e6) * 100.0),
        memory: a["guest"]["memUsedMb"]
            .as_f64()
            .or_else(|| rate("memMbSeconds", measured?)),
        rx: rate("netRxBytes", seconds),
        tx: rate("netTxBytes", seconds),
    }
}

/// names in the order localeCompare gives them: marks, digits, letters, and case only between equals
fn by_locale(a: &str, b: &str) -> Ordering {
    let key = |c: char| {
        let class = if c.is_alphabetic() {
            2
        } else {
            u8::from(c.is_numeric())
        };
        // `_` is the first of all marks
        (class, c != '_', c.to_lowercase().next())
    };
    a.chars()
        .map(key)
        .cmp(b.chars().map(key))
        .then_with(|| b.cmp(a))
}

impl State {
    pub fn new(region: Option<&str>, now: f64) -> Self {
        Self {
            account: "loading".to_owned(),
            rows: Vec::new(),
            history: HashMap::new(),
            sort: Sort::Cpu,
            filter: String::new(),
            region: region.map(str::to_owned),
            selected: None,
            detail: false,
            editing: false,
            now,
        }
    }

    pub fn update(&mut self, account: &str, at: f64, vms: Vec<Map<String, Value>>) {
        let mut previous: HashMap<String, Row> = self
            .rows
            .drain(..)
            .map(|row| (row.id().to_owned(), row))
            .collect();
        let mut history = HashMap::new();
        for vm in vms {
            let id = vm.get("id").and_then(Value::as_str).unwrap_or_default();
            let id = id.to_owned();
            let sample = vm.get("sample").cloned().unwrap_or_default();
            let mut points = self.history.remove(&id).unwrap_or_default();
            let old = previous.remove(&id);
            let before = old.as_ref().map_or(Value::Null, |old| old.sample().clone());
            let repeated = agree(
                &sample,
                &before,
                &[
                    "sampledAt",
                    "sequence",
                    "startedAt",
                    "lifetime",
                    "generation",
                    "resets",
                ],
            );
            let row = match old {
                Some(mut old) if repeated => {
                    let was_guest = old.guest("memUsedMb").is_some();
                    old.vm.extend(vm);
                    let kept = old.usage.memory.filter(|_| !was_guest);
                    old.usage.memory = old.guest("memUsedMb").or(kept);
                    old
                }
                _ => Row {
                    usage: usage(&vm, &before),
                    vm,
                },
            };
            if !repeated && sample.is_object() {
                points.push(row.usage);
                points.drain(..points.len().saturating_sub(KEPT));
            }
            history.insert(id, points);
            self.rows.push(row);
        }
        self.history = history;
        account.clone_into(&mut self.account);
        self.now = at;
        self.select_a_shown_row();
    }

    pub fn select_a_shown_row(&mut self) {
        let shown = self.visible();
        if !shown.iter().any(|row| self.is_selected(row)) {
            self.selected = shown.first().map(|row| row.id().to_owned());
        }
    }

    pub fn is_selected(&self, row: &Row) -> bool {
        self.selected.as_deref() == Some(row.id())
    }

    /// the rows the filters let through, in the order asked for
    pub fn visible(&self) -> Vec<&Row> {
        let region = self.region.as_deref().filter(|region| !region.is_empty());
        let filter = self.filter.to_lowercase();
        let mut rows: Vec<&Row> = self
            .rows
            .iter()
            .filter(|row| region.is_none_or(|region| row.region() == region))
            .filter(|row| row.name().to_lowercase().contains(&filter))
            .collect();
        let value = |row: &Row| {
            let Usage {
                cpu,
                memory,
                rx,
                tx,
            } = row.usage;
            match self.sort {
                Sort::Cpu => cpu,
                Sort::Memory => memory,
                Sort::Net => (rx.is_some() || tx.is_some())
                    .then(|| rx.unwrap_or_default() + tx.unwrap_or_default()),
                Sort::Name => None,
            }
            .unwrap_or(-1.0)
        };
        rows.sort_by(|a, b| {
            value(b)
                .total_cmp(&value(a))
                .then_with(|| by_locale(a.name(), b.name()))
                .then_with(|| by_locale(a.id(), b.id()))
        });
        rows
    }
}

fn bounded(value: f64, max: f64) -> f64 {
    (value / max.max(1.0)).clamp(0.0, 1.0)
}

fn last(values: &[Option<f64>], width: usize) -> &[Option<f64>] {
    &values[values.len().saturating_sub(width)..]
}

fn sparkline(values: &[Option<f64>], width: usize) -> String {
    const BLOCKS: [char; 8] = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
    let line: String = last(values, width)
        .iter()
        .map(|value| value.map_or(' ', |value| BLOCKS[(bounded(value, 100.0) * 7.0) as usize]))
        .collect();
    format!("{line:>width$}")
}

fn bar(value: Option<f64>, max: f64, width: usize) -> String {
    let used = value.map_or(0, |value| {
        (bounded(value, max) * width as f64).round() as usize
    });
    "█".repeat(used) + &"░".repeat(width - used)
}

fn graph(values: &[Option<f64>], width: usize, height: usize, max: f64) -> Vec<String> {
    (0..height)
        .map(|y| {
            let line: String = last(values, width)
                .iter()
                .map(|value| match value {
                    Some(value) if bounded(*value, max) * height as f64 >= (height - y) as f64 => {
                        '█'
                    }
                    _ => ' ',
                })
                .collect();
            format!("{line:>width$}")
        })
        .collect()
}

/// text of the server's or the keyboard's, one cell for each character
fn label(text: &str) -> String {
    lossy(text)
        .encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(byte @ 0x20..=0x7e) => char::from(byte),
            _ => '?',
        })
        .collect()
}

fn truncate(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_owned();
    }
    let Some(kept) = width.checked_sub(1) else {
        return String::new();
    };
    text.chars().take(kept).chain(['…']).collect()
}

fn cell(text: &str, width: usize) -> String {
    padded(&truncate(text, width), width)
}

/// marked with `~` where the host measured, not the guest
fn usage_cell(text: &str, width: usize, by_host: bool) -> String {
    if by_host {
        truncate(text, width - 1) + "~"
    } else {
        truncate(text, width)
    }
}

fn bytes(value: Option<f64>) -> String {
    let Some(mut value) = value else {
        return "?".to_owned();
    };
    let mut unit = 0;
    while value >= 1024.0 && unit < 4 {
        value /= 1024.0;
        unit += 1;
    }
    let digits = i32::from(value < 10.0 && unit > 0);
    format!(
        "{}{}",
        fixed(value, digits),
        ["B", "K", "M", "G", "T"][unit]
    )
}

fn memory(mb: Option<f64>) -> String {
    bytes(mb.map(|mb| mb * 1_048_576.0))
}

fn percent(value: Option<f64>) -> String {
    value.map_or_else(|| "?".to_owned(), |value| format!("{}%", fixed(value, 1)))
}

fn uptime(sample: &Value) -> String {
    let started = sample["startedAt"].as_str().and_then(parse_time);
    let up = started
        .zip(sample["receivedAt"].as_f64())
        .map(|(started, received)| (received - started as f64) / 1000.0)
        .filter(|seconds| *seconds >= 0.0);
    up.map_or_else(
        || "?".to_owned(),
        |seconds| {
            let seconds = seconds as u64;
            format!("{}h{}m", seconds / 3600, seconds % 3600 / 60)
        },
    )
}

/// how fresh the whole table is: by the newest report of any VM's node
fn updated(rows: &[&Row], now: f64) -> String {
    rows.iter()
        .filter_map(|row| row.sampled_at())
        .reduce(f64::max)
        .map_or_else(
            || "waiting for reports".to_owned(),
            |newest| format!("updated {}s ago", ((now - newest) / 1000.0).max(0.0) as u64),
        )
}

type Shown<'a> = Box<dyn Fn(&Row) -> String + 'a>;

struct Column<'a> {
    title: &'static str,
    width: usize,
    value: Shown<'a>,
}

fn columns<'a>(state: &'a State, width: usize, interactive: bool) -> Vec<Column<'a>> {
    let (wide, medium, compact) = (width >= 125, width >= 100, width >= 75);
    // for a wide, a medium, a compact and a narrow terminal
    let pick = move |sizes: [usize; 4]| {
        sizes[if wide {
            0
        } else if medium {
            1
        } else if compact {
            2
        } else {
            3
        }]
    };
    let mut columns: Vec<Column> = Vec::new();
    let mut add = |title, sizes, value: Shown<'a>| {
        let width = pick(sizes);
        if width > 0 {
            columns.push(Column {
                title,
                width,
                value,
            });
        }
    };
    add(
        "NAME",
        [20, 16, 12, 14],
        Box::new(move |row| {
            let mark = if interactive && state.is_selected(row) {
                '>'
            } else {
                ' '
            };
            format!("{mark} {}", label(row.name()))
        }),
    );
    add("REGION", [7, 5, 4, 0], Box::new(|row| label(row.region())));
    add(
        "SIZE",
        [9, 8, 0, 0],
        Box::new(|row| {
            let size = memory(row.get("memoryMb").as_f64());
            format!("{}c/{size}", plain(row.get("vcpus")))
        }),
    );
    add(
        if compact { "CPU / HISTORY" } else { "CPU" },
        [20, 17, 14, 7],
        Box::new(move |row| {
            let cpu = percent(row.usage.cpu);
            if !compact {
                return cpu;
            }
            let history = state.series(row, |point| point.cpu);
            format!(
                "{} {}{}",
                bar(row.usage.cpu, 100.0, pick([6, 4, 3, 0])),
                cell(&cpu, pick([7, 7, 6, 0])),
                sparkline(&history, pick([6, 5, 4, 0]))
            )
        }),
    );
    add(
        "MEM",
        [19, 17, 13, 11],
        Box::new(move |row| {
            let size = row.number("memoryMb");
            let mut text = format!("{}/{}", memory(row.usage.memory), memory(Some(size)));
            if compact {
                let bar = bar(row.usage.memory, size, pick([5, 3, 2, 0]));
                text = format!("{bar} {text}");
            }
            let by_host = row.guest("memUsedMb").is_none();
            usage_cell(&text, pick([19, 17, 13, 11]), by_host)
        }),
    );
    add(
        "DISK",
        [11, 10, 9, 0],
        Box::new(move |row| {
            let by_host = row.guest("diskUsedBytes").is_none();
            usage_cell(&row.disk(), pick([11, 10, 9, 0]), by_host)
        }),
    );
    add("RX/s", [7, 6, 5, 7], Box::new(|row| bytes(row.usage.rx)));
    add("TX/s", [7, 6, 5, 7], Box::new(|row| bytes(row.usage.tx)));
    add("UPTIME", [7, 6, 5, 0], Box::new(|row| uptime(row.sample())));
    columns
}

impl State {
    fn series(&self, row: &Row, value: fn(&Usage) -> Option<f64>) -> Vec<Option<f64>> {
        let points = self.history.get(row.id());
        points.into_iter().flatten().map(value).collect()
    }

    fn details(&self, row: &Row, width: usize) -> Vec<String> {
        let by_guest = row.guest("memUsedMb").is_some();
        let total = row.guest("memTotalMb").map_or_else(String::new, |total| {
            format!(" ({} guest total)", memory(Some(total)))
        });
        let mut lines = vec![format!(
            "{} | {} | {} | {}{total}",
            label(row.name()),
            label(row.id()),
            uptime(row.sample()),
            if by_guest {
                "memory: guest used"
            } else {
                "memory~: host interval average"
            }
        )];
        let (mark, source) = if row.guest("diskUsedBytes").is_some() {
            ("", "guest filesystems")
        } else {
            ("~", "host backing file")
        };
        lines.push(format!("disk{mark}: {} ({source})", row.disk()));
        let most = |values: &[Option<f64>]| values.iter().flatten().copied().fold(1.0, f64::max);
        let (rx, tx) = (
            self.series(row, |point| point.rx),
            self.series(row, |point| point.tx),
        );
        let (most_rx, most_tx) = (most(&rx), most(&tx));
        let size = row.number("memoryMb");
        for (title, values, max, top) in [
            (
                "CPU",
                self.series(row, |point| point.cpu),
                100.0,
                "100%".to_owned(),
            ),
            (
                "Memory",
                self.series(row, |point| point.memory),
                size,
                memory(Some(size)),
            ),
            ("Net RX", rx, most_rx, format!("{}/s", bytes(Some(most_rx)))),
            ("Net TX", tx, most_tx, format!("{}/s", bytes(Some(most_tx)))),
        ] {
            lines.push(format!("{title} ({top})"));
            lines.extend(graph(&values, width.saturating_sub(2).max(1), 2, max));
        }
        lines
    }

    pub fn render(&self, width: usize, height: usize, interactive: bool, color: bool) -> String {
        let (width, height) = (width.max(1), height.max(1));
        let rows = self.visible();
        let sum = |name: &str| rows.iter().fold(0.0, |sum, row| sum + row.number(name));
        let mut lines = vec![format!(
            "kyora top | {} | region {} | {} VMs | {} vCPUs | {} RAM | {}",
            label(&self.account),
            label(self.region.as_deref().unwrap_or("all")),
            rows.len(),
            number(sum("vcpus")),
            memory(Some(sum("memoryMb"))),
            updated(&rows, self.now)
        )];
        let columns = columns(self, width, interactive);
        let joined = |cells: Vec<String>| cells.join(" ");
        lines.push(joined(
            columns
                .iter()
                .map(|column| cell(column.title, column.width))
                .collect(),
        ));
        let selected = rows.iter().position(|row| self.is_selected(row));
        let detailed = selected.filter(|_| interactive && self.detail && height >= 18);
        let taken = 2 + usize::from(interactive) + if detailed.is_some() { 14 } else { 0 };
        let room = height.saturating_sub(taken);
        let start = selected
            .filter(|_| interactive)
            .map_or(0, |index| (index + 1).saturating_sub(room));
        for row in rows.iter().skip(start).take(room) {
            let cells = columns
                .iter()
                .map(|column| cell(&(column.value)(row), column.width));
            let line = truncate(&joined(cells.collect()), width);
            lines.push(if color && interactive && self.is_selected(row) {
                format!("\x1b[7m{line}\x1b[0m")
            } else {
                line
            });
        }
        if rows.is_empty() && room > 0 {
            lines.push("No running VMs match the filters.".to_owned());
        }
        if let Some(index) = detailed {
            lines.extend(self.details(rows[index], width));
        }
        if interactive {
            lines.push(if self.editing {
                format!("Filter: /{} (Enter apply, Esc clear)", label(&self.filter))
            } else {
                format!(
                    "q quit | ↑↓ select | Enter detail | s sort:{} | / name | r region | ~ host fallback | heartbeat ~15s",
                    self.sort.name()
                )
            });
        }
        let lines: Vec<String> = lines
            .into_iter()
            .take(height)
            .map(|line| {
                if line.contains('\x1b') {
                    line
                } else {
                    truncate(&line, width)
                }
            })
            .collect();
        lines.join(if interactive { "\r\n" } else { "\n" })
    }
}
