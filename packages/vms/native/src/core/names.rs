use super::client::Api;
use super::output::{Error, Result};
use serde_json::Value;

const ADJECTIVES: &str = "brisk calm clever cozy crisp eager fair fast fresh gentle glad golden green happy jolly keen kind lively lucky merry nimble quiet rapid rosy shy silver sleek smart sunny swift tidy warm wild witty young zippy";
const NOUNS: &str = "badger bear bee bison crane deer dove duck eagle elk falcon finch fox frog gecko hare hawk heron koala lark lynx moth mouse newt otter owl panda pony quail raven robin seal snail sparrow swan tiger trout turtle whale wolf wren yak zebra";

pub fn friendly_name() -> String {
    let random = uuid::Uuid::new_v4();
    let pick = |words: &'static str, at: usize| {
        let words: Vec<&str> = words.split(' ').collect();
        words[usize::from(u16::from_be_bytes([
            random.as_bytes()[at],
            random.as_bytes()[at + 1],
        ])) % words.len()]
    };
    format!("{}-{}", pick(ADJECTIVES, 0), pick(NOUNS, 2))
}

fn is_name(text: &str) -> bool {
    (1..=32).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub fn valid_name(name: &str) -> Result<&str> {
    if is_name(name) {
        Ok(name)
    } else {
        Err(Error::failed(
            "name must be 1-32 characters of a-z, 0-9 and -",
        ))
    }
}

pub fn id_of(sandbox: &Value) -> &str {
    sandbox["id"].as_str().unwrap_or_default()
}

pub fn label_of(sandbox: &Value) -> &str {
    sandbox["name"].as_str().unwrap_or(id_of(sandbox))
}

fn is_token(text: &str, length: usize) -> bool {
    text.len() == length
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_region(text: &str) -> bool {
    (2..=24).contains(&text.len())
        && text.starts_with(|first: char| first.is_ascii_lowercase())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

/// every form of id a server has given out: `sb_<16 hex>`, and with or without a region a machine's and a random part, or 26 of base32
pub fn is_full_id(input: &str) -> bool {
    let Some(rest) = input.strip_prefix("sb_") else {
        return false;
    };
    let lower = |text: &str| {
        text.bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    let tail = |text: &str| {
        (text.len() == 26
            && text
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'2'..=b'7')))
            || text.split_at_checked(6).is_some_and(|(machine, random)| {
                lower(machine)
                    && random
                        .strip_prefix('_')
                        .is_some_and(|random| is_token(random, 16))
            })
    };
    (rest.len() == 16
        && rest
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
        || tail(rest)
        || rest
            .split_once('_')
            .is_some_and(|(region, rest)| is_region(region) && tail(rest))
}

/// an id's older form, which a listing may not show
fn is_legacy_id(input: &str) -> bool {
    input
        .strip_prefix("sb_")
        .is_some_and(|rest| is_token(rest, 16))
}

const EMPTY: &str = "sandbox name or id must not be empty";

pub fn resolve_listed<'a>(sandboxes: &'a [Value], input: &str) -> Result<&'a Value> {
    if input.is_empty() {
        return Err(Error::failed(EMPTY));
    }
    if let Some(exact) = sandboxes
        .iter()
        .find(|sandbox| id_of(sandbox) == input || sandbox["name"] == input)
    {
        return Ok(exact);
    }
    let candidates: Vec<&Value> = sandboxes
        .iter()
        .filter(|sandbox| id_of(sandbox).starts_with(input))
        .collect();
    match candidates[..] {
        [] => Err(Error::failed(format!(
            "no sandbox named {input}; run kyora vms ls"
        ))),
        [only] => Ok(only),
        _ => {
            let lines: Vec<String> = candidates
                .iter()
                .map(|sandbox| format!("  {}  {}", label_of(sandbox), id_of(sandbox)))
                .collect();
            Err(Error::failed(format!(
                "ambiguous sandbox prefix {input}:\n{}",
                lines.join("\n")
            )))
        }
    }
}

/// the id of the sandbox a request answered with; another request made without one would go to another path
pub fn known_id(action: &str, sandbox: &Value) -> Result<String> {
    let id = id_of(sandbox);
    if id.is_empty() {
        let message = format!("{action}: the answer could not be read (no id)");
        return Err(Error::failed(message));
    }
    Ok(id.to_owned())
}

/// a sandbox's id from its name, id or a unique prefix; names resolve only on the server, so a stale list cannot bring one back
pub async fn resolve_target(api: &Api, input: &str) -> Result<String> {
    if input.is_empty() {
        return Err(Error::failed(EMPTY));
    }
    if is_full_id(input) {
        return Ok(input.to_owned());
    }
    if is_name(input) {
        return known_id(&format!("get {input}"), &api.get(input).await?);
    }
    let sandboxes = api.list().await?;
    if is_legacy_id(input)
        && !sandboxes
            .iter()
            .any(|sandbox| id_of(sandbox).starts_with(input))
    {
        return Ok(input.to_owned());
    }
    known_id("list sandboxes", resolve_listed(&sandboxes, input)?)
}

/// the same for a command that ends something: the server resolves it, so an incomplete list never picks the wrong one
pub async fn resolve_destructive(api: &Api, input: &str) -> Result<String> {
    if input.is_empty() {
        return Err(Error::failed(EMPTY));
    }
    if is_full_id(input) {
        return Ok(input.to_owned());
    }
    if is_legacy_id(input) {
        match api.get(input).await {
            Ok(sandbox) if id_of(&sandbox) == input => return Ok(input.to_owned()),
            Err(error) if error.status() != Some(404) => return Err(error),
            _ => {}
        }
    }
    known_id(&format!("resolve {input}"), &api.resolve(input).await?)
}

/// ids cut to the shortest that still tells them apart
pub fn short_ids(sandboxes: &[Value]) -> Vec<&str> {
    let ids: Vec<&str> = sandboxes.iter().map(id_of).collect();
    let unique = |id: &str, length: usize| {
        !ids.iter()
            .any(|other| *other != id && other.starts_with(&id[..length]))
    };
    ids.iter()
        .map(|id| {
            &id[..(id.len().min(11)..id.len())
                .find(|length| unique(id, *length))
                .unwrap_or(id.len())]
        })
        .collect()
}

/// `--` can escape a sandbox name as well as mark a remote command
pub fn sandbox_args(
    verb: &str,
    mut positionals: Vec<String>,
    tail: Option<Vec<String>>,
) -> (Vec<String>, Option<Vec<String>>) {
    let Some(mut tail) = tail else {
        return (positionals, None);
    };
    match verb {
        "create" | "attach" | "ls" | "rm" | "rename" | "ttl" | "network" | "push" | "pull"
        | "screenshot" | "share" | "desktop" | "snapshot" | "snapshots" | "restore" => {
            positionals.append(&mut tail);
            (positionals, None)
        }
        "exec" | "shell" | "computer" if positionals.is_empty() => {
            let mut args = tail.split_off(tail.len().min(if verb == "computer" { 2 } else { 1 }));
            if args.first().is_some_and(|arg| arg == "--") {
                args.remove(0);
            }
            let args = (verb != "shell" || !args.is_empty()).then_some(args);
            (tail, args)
        }
        _ => (positionals, Some(tail)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn full_ids_are_told_from_names_and_prefixes() {
        for id in [
            "sb_0123456789abcdef",
            "sb_eu_d5kp1j_9tCCYByo0bb5kkED",
            "sb_d5kp1j_9tCC-Byo0bb5k_ED",
            "sb_abcdefghijklmnopqrstuvwxyz",
            "sb_us-east_abcdefghijklmnopqrstuvwx23",
        ] {
            assert!(is_full_id(id), "{id}");
        }
        for input in [
            "sb_0123456789abcde",
            "quiet-otter",
            "sb_",
            "sb_EU_d5kp1j_9tCCYByo0bb5kkED",
            "sb_eu_d5kp1j_9tCC",
            "sb_0123456789ABCDEF",
        ] {
            assert!(!is_full_id(input), "{input}");
        }
        let sandboxes = [
            "sb_0123456789abcdef",
            "sb_0123456789zzzzzz",
            "sb_fedcba9876543210",
        ]
        .map(|id| json!({ "id": id }));
        assert_eq!(
            short_ids(&sandboxes),
            ["sb_0123456789a", "sb_0123456789z", "sb_fedcba98"]
        );
    }

    #[test]
    fn a_double_dash_escapes_a_name_or_starts_a_command() {
        let list = |text: &str| {
            text.split_whitespace()
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        for (verb, positionals, tail, expected) in [
            ("rm", "a", Some("-b c"), ("a -b c", None)),
            ("run", "", Some("make all"), ("", Some("make all"))),
            ("exec", "a", Some("ls"), ("a", Some("ls"))),
            ("exec", "", Some("-a -- ls -l"), ("-a", Some("ls -l"))),
            ("exec", "", Some("-a"), ("-a", Some(""))),
            ("shell", "", Some("-a"), ("-a", None)),
            (
                "computer",
                "",
                Some("-a type -- -n"),
                ("-a type", Some("-n")),
            ),
            ("exec", "a ls", None, ("a ls", None)),
        ] {
            let (names, command) = sandbox_args(verb, list(positionals), tail.map(list));
            assert_eq!(
                (names, command),
                (list(expected.0), expected.1.map(list)),
                "{verb} {positionals} -- {tail:?}"
            );
        }
    }
}
