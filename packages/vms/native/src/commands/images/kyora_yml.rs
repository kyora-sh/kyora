//! `.github/kyora.yml`, the CI image a repository asks for, in the YAML subset that kyora's other
//! readers take too: `packages/vms/shared/ci-image-spec.vectors.json` has the cases they all pass.

use super::js;
use crate::core::units::quoted as json;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashSet;

pub const PATHS: [&str; 2] = [".github/kyora.yml", ".github/kyora.yaml"];
pub const MAX_BYTES: usize = 64 << 10;
const MAX_PACKAGES: usize = 512;
const MAX_LABELS: usize = 256;
const MAX_WARNINGS: usize = 64;
/// in code points
const WARNING_MAX: usize = 512;
/// mappings and lists inside each other
const MAX_DEPTH: usize = 32;

#[derive(Clone, Debug, PartialEq)]
enum Yaml {
    Null,
    Text(String),
    List(Vec<Yaml>),
    Mapping(Vec<(String, Yaml)>),
}

type Parsed<T> = Result<T, String>;

fn is_seq(text: &str) -> bool {
    text == "-" || text.starts_with("- ")
}

fn is_content(line: &str) -> bool {
    let text = js::trim(line);
    !text.is_empty() && !text.starts_with('#')
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

/// what follows a key: its colon, then spaces or the line's end
fn after_colon(text: &str) -> Option<&str> {
    let rest = text.trim_start_matches(' ').strip_prefix(':')?;
    (rest.is_empty() || rest.starts_with(' ')).then(|| rest.trim_start_matches(' '))
}

/// `key: rest` with a plain key
fn plain_key(text: &str) -> Option<(&str, &str)> {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let end = text
        .find(|c: char| !is_word(c) && !"./-".contains(c))
        .unwrap_or(text.len());
    let (key, rest) = text.split_at(end);
    let rest = after_colon(rest).filter(|_| key.starts_with(is_word))?;
    Some((key, rest))
}

fn is_quoted_key(text: &str) -> bool {
    let quote = |c: char| c == '"' || c == '\'';
    text.strip_prefix(quote)
        .and_then(|text| text.split_once(quote))
        .is_some_and(|(_, rest)| after_colon(rest).is_some())
}

/// calls `each` with every byte outside quotes, until it answers true: where that was
fn outside_quotes(text: &str, mut each: impl FnMut(usize, u8) -> bool) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut quote = None;
    let mut at = 0;
    while at < bytes.len() {
        let byte = bytes[at];
        match quote {
            Some(b'"') if byte == b'\\' => at += 1,
            Some(open) => {
                if byte == open {
                    quote = None;
                }
            }
            None if matches!(byte, b'"' | b'\'') => quote = Some(byte),
            None => {
                if each(at, byte) {
                    return Some(at);
                }
            }
        }
        at += 1;
    }
    None
}

/// `text` up to a comment: a # at the start or after a space
fn strip_comment(text: &str) -> &str {
    let bytes = text.as_bytes();
    let starts = |at: usize, byte| {
        byte == b'#' && (at == 0 || bytes[at - 1] == b' ' || bytes[at - 1] == b'\t')
    };
    outside_quotes(text, starts).map_or(text, |at| &text[..at])
}

/// brackets opened and not closed
fn depth(text: &str) -> isize {
    let mut open = 0;
    outside_quotes(text, |_, byte| {
        match byte {
            b'[' | b'{' => open += 1,
            b']' | b'}' => open -= 1,
            _ => {}
        }
        false
    });
    open
}

/// the quoted scalar that `text` starts with, and what follows it
fn quoted(text: &str) -> Parsed<(String, &str)> {
    let unclosed = || "a quoted string is not closed".to_owned();
    if let Some(body) = text.strip_prefix('\'') {
        let mut out = String::new();
        let mut rest = body;
        loop {
            let (part, after) = rest.split_once('\'').ok_or_else(unclosed)?;
            out.push_str(part);
            let Some(more) = after.strip_prefix('\'') else {
                return Ok((out, after));
            };
            out.push('\'');
            rest = more;
        }
    }
    let mut units: Vec<u16> = Vec::new();
    let mut chars = text.char_indices().skip(1);
    while let Some((at, c)) = chars.next() {
        let unit = match c {
            '"' => {
                let out = String::from_utf16(&units)
                    .map_err(|_| "an unpaired surrogate in a quoted string".to_owned())?;
                return Ok((out, &text[at + 1..]));
            }
            '\\' => {
                let escape = chars.next().map(|(_, escape)| escape);
                match escape {
                    Some('\\' | '"' | '/') => escape.unwrap_or_default() as u16,
                    Some('n') => 0x0a,
                    Some('t') => 0x09,
                    Some('r') => 0x0d,
                    Some('0') => 0x00,
                    Some('b') => 0x08,
                    Some('f') => 0x0c,
                    Some('u') => {
                        let digits = text.get(at + 2..at + 6);
                        let unit = digits
                            .filter(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()))
                            .and_then(|digits| u16::from_str_radix(digits, 16).ok())
                            .ok_or("unknown escape \\u in a quoted string")?;
                        chars.nth(3);
                        unit
                    }
                    escape => {
                        let escape = escape.map(String::from).unwrap_or_default();
                        return Err(format!("unknown escape \\{escape} in a quoted string"));
                    }
                }
            }
            c => {
                units.extend_from_slice(c.encode_utf16(&mut [0; 2]));
                continue;
            }
        };
        units.push(unit);
    }
    Err(unclosed())
}

/// a plain scalar: ~ and null are null, everything else is text
fn plain(text: &str) -> Parsed<Yaml> {
    if matches!(text, "" | "~" | "null" | "Null" | "NULL") {
        return Ok(Yaml::Null);
    }
    match text.chars().next() {
        Some('&' | '*' | '!') => Err("anchors, aliases and tags are not supported".into()),
        Some(first @ ('%' | '@' | '`')) => Err(format!("a plain value can't start with {first}")),
        _ => Ok(Yaml::Text(text.to_owned())),
    }
}

fn scalar(text: &str) -> Parsed<Yaml> {
    if text.starts_with(['"', '\'']) {
        let (value, rest) = quoted(text)?;
        return if js::trim(rest).is_empty() {
            Ok(Yaml::Text(value))
        } else {
            Err("text after a quoted string".into())
        };
    }
    plain(text)
}

/// `[a, b]` and `{k: v}`, nested, on what may have been several lines
struct Flow<'a> {
    rest: &'a str,
    level: usize,
}

impl<'a> Flow<'a> {
    fn parse(text: &'a str) -> Parsed<Yaml> {
        let mut flow = Self {
            rest: text,
            level: 0,
        };
        let value = flow.value(&[])?;
        flow.space();
        if flow.rest.is_empty() {
            Ok(value)
        } else {
            Err("text after a closing bracket".into())
        }
    }

    fn space(&mut self) {
        self.rest = self.rest.trim_start_matches([' ', '\t']);
    }

    fn eat(&mut self, c: char) -> bool {
        let rest = self.rest.strip_prefix(c);
        self.rest = rest.unwrap_or(self.rest);
        rest.is_some()
    }

    fn word(&mut self, stops: &[char]) -> &'a str {
        let end = self.rest.find(stops).unwrap_or(self.rest.len());
        let (word, rest) = self.rest.split_at(end);
        self.rest = rest;
        js::trim(word)
    }

    fn enter(&mut self) -> Parsed<()> {
        self.level += 1;
        if self.level > MAX_DEPTH {
            return Err(format!("nested deeper than {MAX_DEPTH}"));
        }
        Ok(())
    }

    fn value(&mut self, stops: &[char]) -> Parsed<Yaml> {
        self.space();
        if self.eat('[') {
            self.enter()?;
            return self.list();
        }
        if self.eat('{') {
            self.enter()?;
            return self.mapping();
        }
        if self.rest.starts_with(['"', '\'']) {
            let (value, rest) = quoted(self.rest)?;
            self.rest = rest;
            return Ok(Yaml::Text(value));
        }
        let raw = self.word(stops);
        if raw.contains(['[', ']', '{', '}']) {
            return Err("brackets inside a plain value in a [ ] or { }".into());
        }
        plain(raw)
    }

    fn list(&mut self) -> Parsed<Yaml> {
        let mut items = Vec::new();
        loop {
            self.space();
            if self.eat(']') {
                self.level -= 1;
                return Ok(Yaml::List(items));
            }
            if self.rest.starts_with(',') {
                return Err("an empty item in a [ ] list".into());
            }
            items.push(self.value(&[',', ']'])?);
            self.space();
            if !self.eat(',') && !self.rest.starts_with(']') {
                return Err("expected , or ] in a [ ] list".into());
            }
        }
    }

    fn mapping(&mut self) -> Parsed<Yaml> {
        let mut entries = Vec::new();
        let mut seen = HashSet::new();
        loop {
            self.space();
            if self.eat('}') {
                self.level -= 1;
                return Ok(Yaml::Mapping(entries));
            }
            let key = if self.rest.starts_with(['"', '\'']) {
                let (key, rest) = quoted(self.rest)?;
                self.rest = rest;
                key
            } else {
                self.word(&[':', ',', '}']).to_owned()
            };
            self.space();
            if key.is_empty() || !self.rest.starts_with(':') {
                return Err("expected key: value in a { } mapping".into());
            }
            check_key(&key, &mut seen)?;
            self.eat(':');
            self.space();
            let value = if self.rest.starts_with([',', '}']) {
                Yaml::Null
            } else {
                self.value(&[',', '}'])?
            };
            entries.push((key, value));
            self.space();
            if !self.eat(',') && !self.rest.starts_with('}') {
                return Err("expected , or } in a { } mapping".into());
            }
        }
    }
}

fn check_key(key: &str, seen: &mut HashSet<String>) -> Parsed<()> {
    if key == "__proto__" {
        return Err("__proto__ is not a key".into());
    }
    if !seen.insert(key.to_owned()) {
        return Err(format!("duplicate key {}", json(key)));
    }
    Ok(())
}

struct Parser<'a> {
    lines: Vec<&'a str>,
    level: usize,
}

fn at_line(at: usize) -> impl Fn(String) -> String {
    move |message| format!("line {}: {message}", at + 1)
}

fn fail<T>(at: usize, message: impl Into<String>) -> Parsed<T> {
    Err(at_line(at)(message.into()))
}

impl<'a> Parser<'a> {
    /// the next content line at or after `at`
    fn next(&self, at: usize) -> Parsed<usize> {
        let skipped = self.lines[at.min(self.lines.len())..]
            .iter()
            .position(|line| is_content(line));
        let at = skipped.map_or(self.lines.len(), |skipped| at + skipped);
        if at < self.lines.len() && self.text(at).starts_with('\t') {
            return fail(at, "tabs can't indent");
        }
        Ok(at)
    }

    fn text(&self, at: usize) -> &'a str {
        self.lines[at].trim_start_matches(' ')
    }

    fn indent(&self, at: usize) -> usize {
        indent_of(self.lines[at])
    }

    fn node(&mut self, at: usize, indent: usize) -> Parsed<(Yaml, usize)> {
        self.level += 1;
        if self.level > MAX_DEPTH {
            return fail(at, format!("nested deeper than {MAX_DEPTH}"));
        }
        let node = if is_seq(self.text(at)) {
            self.seq(at, indent)?
        } else {
            self.mapping(at, indent)?
        };
        self.level -= 1;
        Ok(node)
    }

    fn mapping(&mut self, mut at: usize, indent: usize) -> Parsed<(Yaml, usize)> {
        let mut entries = Vec::new();
        let mut seen = HashSet::new();
        loop {
            at = self.next(at)?;
            if at >= self.lines.len() || self.indent(at) < indent {
                return Ok((Yaml::Mapping(entries), at));
            }
            if self.indent(at) > indent {
                return fail(at, "unexpected indentation");
            }
            let text = self.text(at);
            let (key, rest) = if text.starts_with(['"', '\'']) {
                let (key, rest) = quoted(text).map_err(at_line(at))?;
                match after_colon(rest) {
                    Some(rest) => (key, rest),
                    None => return fail(at, "expected key: value"),
                }
            } else {
                match plain_key(text) {
                    Some((key, rest)) => (key.to_owned(), rest),
                    None if is_seq(text) => {
                        return fail(at, "a list where a key: value was expected");
                    }
                    None => return fail(at, "expected key: value"),
                }
            };
            check_key(&key, &mut seen).map_err(at_line(at))?;
            let (value, next) = self.value(rest, at, indent, true)?;
            entries.push((key, value));
            at = next;
        }
    }

    fn seq(&mut self, mut at: usize, indent: usize) -> Parsed<(Yaml, usize)> {
        let mut items = Vec::new();
        loop {
            at = self.next(at)?;
            if at >= self.lines.len() || self.indent(at) < indent {
                return Ok((Yaml::List(items), at));
            }
            if self.indent(at) > indent {
                return fail(at, "unexpected indentation");
            }
            let text = self.text(at);
            if !is_seq(text) {
                return Ok((Yaml::List(items), at));
            }
            let rest = text[1..].trim_start_matches(' ');
            if is_seq(rest) {
                return fail(at, "nested lists are not supported");
            }
            if plain_key(rest).is_some() || is_quoted_key(rest) {
                return fail(at, "lists of mappings are not supported");
            }
            let (value, next) = self.value(rest, at, indent, false)?;
            items.push(value);
            at = next;
        }
    }

    /// what follows `key:` or `- ` on line `at`, and the line after it
    fn value(
        &mut self,
        rest: &'a str,
        at: usize,
        indent: usize,
        in_mapping: bool,
    ) -> Parsed<(Yaml, usize)> {
        let text = js::trim(strip_comment(rest));
        if text.is_empty() {
            let next = self.next(at + 1)?;
            if next < self.lines.len() {
                let deeper = self.indent(next);
                let own_list = in_mapping && deeper == indent && is_seq(self.text(next));
                if deeper > indent || own_list {
                    return self.node(next, deeper);
                }
            }
            return Ok((Yaml::Null, at + 1));
        }
        if text.starts_with('>') {
            return fail(at, "folded scalars (>) are not supported: use |");
        }
        if let Some(chomp) = text.strip_prefix('|') {
            if !matches!(chomp, "" | "-" | "+") {
                return fail(
                    at,
                    format!("a block scalar header is |, |- or |+, not {text}"),
                );
            }
            return self.block(at + 1, indent, chomp);
        }
        if text.starts_with(['[', '{']) {
            let mut parts = vec![text];
            let mut open = depth(text);
            let mut last = at;
            while open > 0 {
                last += 1;
                let Some(line) = self.lines.get(last) else {
                    return fail(at, format!("{} is not closed", &text[..1]));
                };
                let more = js::trim(strip_comment(line));
                open += depth(more);
                parts.push(more);
            }
            let value = Flow::parse(&parts.join(" ")).map_err(at_line(at))?;
            return Ok((value, last + 1));
        }
        Ok((scalar(text).map_err(at_line(at))?, at + 1))
    }

    /// a `|` block's text, and the line after it
    fn block(&self, from: usize, parent: usize, chomp: &str) -> Parsed<(Yaml, usize)> {
        let mut taken: Vec<&str> = Vec::new();
        let mut inner = None;
        let mut next = from;
        while let Some(line) = self.lines.get(next) {
            if !js::trim(line).is_empty() {
                let indent = indent_of(line);
                if indent <= parent {
                    break;
                }
                if indent < *inner.get_or_insert(indent) {
                    return fail(next, "less indented than the block's first line");
                }
            }
            taken.push(line);
            next += 1;
        }
        let Some(inner) = inner else {
            return Ok((Yaml::Text(String::new()), next));
        };
        let mut lines: Vec<&str> = taken
            .into_iter()
            .map(|line| {
                line.char_indices()
                    .nth(inner)
                    .map_or("", |(at, _)| &line[at..])
            })
            .collect();
        if chomp != "+" {
            while lines.last().is_some_and(|line| line.is_empty()) {
                lines.pop();
            }
        }
        let end = if chomp == "-" { "" } else { "\n" };
        Ok((Yaml::Text(format!("{}{end}", lines.join("\n"))), next))
    }
}

/// the YAML subset's value of `text`: a mapping at the top
fn parse_yml(text: &str) -> Parsed<Vec<(String, Yaml)>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut parser = Parser {
        lines: text.split('\n').collect(),
        level: 0,
    };
    let mut at = parser.next(0)?;
    let marker = |line: &&str| {
        let rest = line
            .strip_prefix("---")
            .map(|rest| rest.trim_start_matches(' '));
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('#'))
    };
    if parser.lines.get(at).is_some_and(marker) {
        at = parser.next(at + 1)?;
    }
    if at >= parser.lines.len() {
        return Ok(Vec::new());
    }
    if parser.indent(at) != 0 {
        return fail(at, "unexpected indentation");
    }
    if is_seq(parser.text(at)) {
        return fail(
            at,
            "the file must be a mapping (packages:, image:, labels:)",
        );
    }
    match parser.mapping(at, 0)? {
        (Yaml::Mapping(entries), _) => Ok(entries),
        _ => Ok(Vec::new()),
    }
}

/// what was ignored and why, and what CI ignores whole
#[derive(Default)]
struct Notes {
    warnings: Vec<String>,
    refused: Vec<String>,
}

impl Notes {
    /// a warning is made only while there is room for it
    fn warn(&mut self, make: impl FnOnce() -> String) {
        if self.warnings.len() > MAX_WARNINGS {
            return;
        }
        if self.warnings.len() == MAX_WARNINGS {
            self.warnings.push(format!(
                "at most {MAX_WARNINGS} warnings (the rest not shown)"
            ));
            return;
        }
        let mut text = make();
        if let Some((at, _)) = text.char_indices().nth(WARNING_MAX) {
            text.truncate(at);
            text.push_str("...");
        }
        self.warnings.push(text);
    }
}

pub fn is_package(text: &str) -> bool {
    let is_word = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let bytes = text.as_bytes();
    bytes.len() > 1
        && is_word(bytes[0])
        && bytes
            .iter()
            .all(|byte| is_word(*byte) || b".+-".contains(byte))
}

/// an account image's name, `name@N` or id
fn is_image(text: &str) -> bool {
    use super::refs::{is_account_image_name, is_image_id, is_image_ref};
    is_account_image_name(text) || is_image_id(text) || (is_image_ref(text) && !text.contains(':'))
}

pub fn sorted_unique(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut items: Vec<String> = items.into_iter().collect();
    items.sort();
    items.dedup();
    items
}

fn packages_of(value: Option<&Yaml>, at: &str, notes: &mut Notes) -> Vec<String> {
    let items = match value {
        None | Some(Yaml::Null) => return Vec::new(),
        Some(Yaml::List(items)) => items,
        Some(_) => {
            notes.warn(|| format!("{at}: must be a list of package names"));
            return Vec::new();
        }
    };
    let mut out = Vec::new();
    let mut capped = false;
    for (index, item) in items.iter().enumerate() {
        match item {
            Yaml::Text(name) if !is_package(name) => {
                notes.warn(|| format!("{at}: not a package name: {}", json(name)));
            }
            Yaml::Text(name) if out.len() < MAX_PACKAGES => out.push(name.clone()),
            Yaml::Text(_) => capped = true,
            _ => notes.warn(|| format!("{at}[{index}]: must be a package name")),
        }
    }
    if capped {
        notes.warn(|| format!("{at}: at most {MAX_PACKAGES} packages (the rest ignored)"));
    }
    out
}

/// what to build an image from
#[derive(Clone, Debug, Serialize)]
pub struct Spec {
    pub packages: Vec<String>,
    /// run as root with bash -euo pipefail
    pub setup: Option<String>,
}

/// an image to build, an account image's name or id, or neither
#[derive(Debug, Default, Serialize)]
struct Choice {
    spec: Option<Spec>,
    #[serde(rename = "ref")]
    named: Option<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct KyoraYml {
    #[serde(flatten)]
    image: Choice,
    /// what the job's VM installs when its image doesn't have them
    packages: Vec<String>,
    /// per runs-on label, the top level's packages included
    labels: Map<String, Value>,
    pub warnings: Vec<String>,
}

enum ImageField {
    Named(String),
    Built(Spec),
}

fn image_of(value: Option<&Yaml>, at: &str, notes: &mut Notes) -> Option<ImageField> {
    let entries = match value {
        None | Some(Yaml::Null) => return None,
        Some(Yaml::Text(name)) if is_image(name) => return Some(ImageField::Named(name.clone())),
        Some(Yaml::Text(name)) => {
            notes.warn(|| format!("{at}: not an image name or id: {}", json(name)));
            return None;
        }
        Some(Yaml::List(_)) => {
            notes.warn(|| {
                format!("{at}: must be an image name, or a mapping of packages and setup")
            });
            return None;
        }
        Some(Yaml::Mapping(entries)) => entries,
    };
    if get(entries, "dockerfile").is_some() {
        notes.warn(|| format!("{at}.dockerfile is not supported yet; use {at}.setup"));
        notes.refused.push(format!("{at}.dockerfile"));
        return None;
    }
    unknown_keys(entries, &["packages", "setup"], Some(at), notes);
    let setup = match get(entries, "setup") {
        None | Some(Yaml::Null) => None,
        Some(Yaml::Text(setup)) if !js::trim(setup).is_empty() => Some(setup.clone()),
        Some(_) => {
            notes.warn(|| format!("{at}.setup: must be a script"));
            None
        }
    };
    let packages = packages_of(get(entries, "packages"), &format!("{at}.packages"), notes);
    Some(ImageField::Built(Spec { packages, setup }))
}

fn get<'a>(entries: &'a [(String, Yaml)], name: &str) -> Option<&'a Yaml> {
    let entry = entries.iter().find(|(key, _)| key == name);
    entry.map(|(_, value)| value)
}

fn unknown_keys(entries: &[(String, Yaml)], known: &[&str], at: Option<&str>, notes: &mut Notes) {
    for (key, _) in entries
        .iter()
        .filter(|(key, _)| !known.contains(&key.as_str()))
    {
        let at = at.map(|at| format!("{at}: ")).unwrap_or_default();
        notes.warn(|| format!("{at}unknown key {} (ignored)", json(key)));
    }
}

/// an image by name wins; else one built from the image's mapping, or from the packages alone
fn choose(image: Option<&ImageField>, packages: &[String]) -> Choice {
    let (own, setup) = match image {
        Some(ImageField::Named(name)) => {
            return Choice {
                spec: None,
                named: Some(name.clone()),
            };
        }
        Some(ImageField::Built(spec)) => (spec.packages.as_slice(), spec.setup.clone()),
        None if packages.is_empty() => return Choice::default(),
        None => (&[][..], None),
    };
    let packages = sorted_unique(packages.iter().chain(own).cloned());
    Choice {
        spec: Some(Spec { packages, setup }),
        named: None,
    }
}

/// What CI makes of the file, and what it ignores whole: `kyora.yml`, an image's `dockerfile`, or the first label past the most there
/// may be. A file that doesn't parse is no image, with the reason as a warning.
pub fn parse(text: &str) -> (KyoraYml, Vec<String>) {
    if text.len() > MAX_BYTES {
        return too_large();
    }
    let mut notes = Notes::default();
    let mut yml = match parse_yml(text) {
        Ok(root) => read(&root, &mut notes),
        Err(why) => return unreadable(&why),
    };
    yml.warnings = notes.warnings;
    (yml, notes.refused)
}

pub fn too_large() -> (KyoraYml, Vec<String>) {
    unreadable(&format!("larger than {} KiB", MAX_BYTES >> 10))
}

/// what CI makes of a file it can't read
pub fn unreadable(why: &str) -> (KyoraYml, Vec<String>) {
    let mut notes = Notes::default();
    notes.warn(|| format!("kyora.yml: {why}"));
    let yml = KyoraYml {
        warnings: notes.warnings,
        ..KyoraYml::default()
    };
    (yml, vec!["kyora.yml".into()])
}

fn read(root: &[(String, Yaml)], notes: &mut Notes) -> KyoraYml {
    unknown_keys(root, &["packages", "image", "labels"], None, notes);
    let packages = packages_of(get(root, "packages"), "packages", notes);
    let image = image_of(get(root, "image"), "image", notes);
    let mut labels = Map::new();
    let listed = match get(root, "labels") {
        None | Some(Yaml::Null) => &[][..],
        Some(Yaml::Mapping(entries)) => entries,
        Some(_) => {
            notes.warn(|| "labels: must be a mapping of runs-on labels".into());
            &[]
        }
    };
    for (at, (label, entry)) in listed.iter().enumerate() {
        if at == MAX_LABELS {
            notes.warn(|| format!("labels: at most {MAX_LABELS} labels (the rest ignored)"));
            notes.refused.push(format!("labels.{label}"));
            break;
        }
        let at = format!("labels.{label}");
        let entries = match entry {
            Yaml::Null => continue,
            Yaml::Mapping(entries) => entries,
            _ => {
                notes.warn(|| format!("{at}: must be a mapping of image and packages"));
                continue;
            }
        };
        unknown_keys(entries, &["image", "packages"], Some(&at), notes);
        let own = packages_of(get(entries, "packages"), &format!("{at}.packages"), notes);
        let packages: Vec<String> = packages.iter().cloned().chain(own).collect();
        let choice = match get(entries, "image") {
            Some(value) => choose(
                image_of(Some(value), &format!("{at}.image"), notes).as_ref(),
                &packages,
            ),
            None => choose(image.as_ref(), &packages),
        };
        let choice = serde_json::to_value(choice).unwrap_or_default();
        labels.insert(label.clone(), choice);
    }
    KyoraYml {
        image: choose(image.as_ref(), &packages),
        packages: sorted_unique(packages),
        labels: js::ordered(labels),
        warnings: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn warnings(text: &str) -> Vec<String> {
        parse(text).0.warnings
    }

    #[test]
    fn the_shared_vectors() {
        let file: Value = serde_json::from_str(include_str!(
            "../../../../shared/ci-image-spec.vectors.json"
        ))
        .unwrap();
        let vectors = file["vectors"].as_array().unwrap();
        assert!(vectors.len() > 40);
        for vector in vectors {
            let (parsed, _) = parse(vector["yml"].as_str().unwrap());
            let parsed = serde_json::to_value(parsed).unwrap();
            assert_eq!(parsed, vector["expect"], "{}", vector["name"]);
        }
    }

    #[test]
    fn what_ci_ignores_is_named() {
        let refused = |text: &str| parse(text).1;
        assert_eq!(
            refused("image:\n  dockerfile: ci.Dockerfile\n"),
            ["image.dockerfile"]
        );
        let label = "x".repeat(600);
        let labels = format!(
            "labels:\n  big:\n    image: {{dockerfile: ci.Dockerfile, packages: [jq]}}\n  {label}:\n    image: {{dockerfile: a}}\n"
        );
        let long = format!("labels.{label}.image.dockerfile");
        assert_eq!(refused(&labels), ["labels.big.image.dockerfile", &long]);
        assert_eq!(refused("packages: [jq\n"), ["kyora.yml"]);
        let many: String = (0..MAX_LABELS)
            .map(|at| format!("  l{at}: {{packages: [jq]}}\n"))
            .collect();
        let many = format!("labels:\n{many}  late: {{image: {{dockerfile: a}}}}\n");
        assert_eq!(refused(&many), ["labels.late"]);
        let soft = parse("packages: [jq, Bad_Name]\nflavour: x\nimage: {packages: [clang]}\n");
        assert_eq!((soft.0.warnings.len(), soft.1.len()), (2, 0));
    }

    #[test]
    fn warnings_and_nesting_are_bounded() {
        let packages = "X,".repeat(16300);
        let text = format!(
            "labels:\n  {}:\n    packages: [{packages}]\n",
            "l".repeat(32700)
        );
        let said = warnings(&text);
        assert_eq!(said.len(), 65);
        assert_eq!(said[0], format!("labels.{}...", "l".repeat(505)));
        assert_eq!(said[64], "at most 64 warnings (the rest not shown)");
        let brackets = format!("packages: {}{}\n", "[".repeat(30000), "]".repeat(30000));
        assert_eq!(
            warnings(&brackets),
            ["kyora.yml: line 1: nested deeper than 32"]
        );
        let deep: Vec<String> = (0..300).map(|at| format!("{}k:", " ".repeat(at))).collect();
        assert_eq!(
            warnings(&deep.join("\n")),
            ["kyora.yml: line 34: nested deeper than 32"]
        );
        let large = format!("packages: [jq]\n#{}\n", "x".repeat(MAX_BYTES));
        assert_eq!(warnings(&large), ["kyora.yml: larger than 64 KiB"]);
    }

    #[test]
    fn odd_text_is_an_error_and_never_a_panic() {
        for (text, said) in [
            ("a: \"\\", "unknown escape \\ in a quoted string"),
            ("a: \"\\u12\"", "unknown escape \\u in a quoted string"),
            ("a: \"\\ud800\"", "an unpaired surrogate in a quoted string"),
            ("a: 'b", "a quoted string is not closed"),
            ("a: [b}", "brackets inside a plain value in a [ ] or { }"),
            ("a: {b}", "expected key: value in a { } mapping"),
            ("\ta: b", "tabs can't indent"),
        ] {
            assert_eq!(warnings(text), [format!("kyora.yml: line 1: {said}")]);
        }
        let blank = "image:\n  setup: |\n    a\n\u{a0}\u{a0}\u{a0}\u{a0}\u{a0}\n    b\n";
        let (parsed, _) = parse(blank);
        let setup = parsed.image.spec.unwrap().setup.unwrap();
        assert_eq!(setup, "a\n\u{a0}\nb\n");
        assert!(warnings("image:\n  setup: ü\n  \u{3000}\nÄ: x\n")[0].contains("line 4"));
    }
}
