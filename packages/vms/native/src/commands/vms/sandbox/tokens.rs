use super::rows;
use crate::commands::images::refs::is_account_image_name;
use crate::core::args::{Opt, Values, flag, parse, text};
use crate::core::client::{Api, SHORT, encode};
use crate::core::config;
use crate::core::credentials;
use crate::core::output::{Error, Result, print, print_json, println, table};
use crate::core::units::{memory_mb, now_ms, parse_seconds, parse_time, positive_int, quoted};
use reqwest::Method;
use serde_json::{Map, Value, json};

const HELP: &str = include_str!("tokens.txt");
const NETWORK_MODES: [&str; 3] = ["none", "registries", "open"];
const OPTIONS: &[Opt] = &[
    text("project").multiple(),
    text("scope").multiple(),
    text("label").multiple(),
    text("region").multiple(),
    text("max-sandboxes"),
    text("max-vcpus"),
    text("max-memory"),
    text("max-ttl"),
    text("network").multiple(),
    text("names").multiple(),
    text("name-prefix"),
    text("image").multiple(),
    text("expires"),
    text("org"),
    flag("json"),
    flag("help").short('h'),
];

fn usage(message: impl Into<String>) -> Error {
    Error::usage("kyora vms tokens", message)
}

/// API tokens with a scope of their own, for programs
pub async fn tokens(args: &[String]) -> Result<i32> {
    let parsed = parse(args, OPTIONS, true).map_err(usage)?;
    let (values, positionals) = (parsed.values, parsed.positionals);
    let mut words = positionals.iter().map(String::as_str);
    let (verb, name) = (words.next(), words.next().unwrap_or_default());
    if values.has("help") || verb == Some("help") {
        print(HELP);
        return Ok(0);
    }
    let asked = || usage(HELP.trim_end());
    let verb = verb
        .filter(|verb| matches!(*verb, "create" | "ls" | "revoke"))
        .filter(|verb| (*verb == "ls") == name.is_empty())
        .ok_or_else(asked)?;
    if words.next().is_some_and(|extra| !extra.is_empty()) {
        return Err(asked());
    }
    if verb != "create" && values.names().any(|name| !matches!(name, "org" | "json")) {
        return Err(usage(format!("{verb} takes only --org and --json")));
    }
    let mut config = config::load()?;
    let org = values.text("org").filter(|org| !org.is_empty());
    if org.is_some() && config.key_is_stored() {
        // an org's own token can't manage its tokens: the person's does
        let login = config.credentials.login(&config.url)?.stored;
        let personal = login
            .as_ref()
            .and_then(|login| credentials::text(login, "token"));
        config.key = Some(personal.map(str::to_owned).ok_or_else(|| {
            Error::failed(format!(
                "there is no personal login for {} here; run kyora vms login",
                config.url
            ))
        })?);
    }
    let api = Api::new(&config);
    let path = org.map_or_else(
        || "/v1/tokens".to_owned(),
        |org| format!("/v1/orgs/{}/tokens", encode(org)),
    );
    let as_json = values.has("json");
    match verb {
        "ls" => list(&api, path, as_json).await?,
        "revoke" => {
            api.request(
                "revoke API token",
                Method::DELETE,
                format!("{path}/{}", encode(name)),
            )
            .timeout(SHORT)
            .send()
            .await?;
            if as_json {
                print_json(&json!({ "revoked": name }));
            } else {
                println(format_args!("revoked {name}"));
            }
        }
        _ => {
            let created: Value = api
                .request("create API token", Method::POST, path)
                .body_json(token_spec(name, &values)?)
                .timeout(SHORT)
                .json()
                .await?;
            if as_json {
                print_json(&created);
            } else {
                println(super::shown(&created, "token"));
            }
        }
    }
    Ok(0)
}

async fn list(api: &Api, path: String, as_json: bool) -> Result<()> {
    let answer: Value = api
        .request("list API tokens", Method::GET, path)
        .timeout(SHORT)
        .json()
        .await?;
    let tokens = rows(&answer, "tokens");
    if as_json {
        print_json(&json!({ "tokens": tokens }));
        return Ok(());
    }
    let mut cells = vec![
        ["ID", "NAME", "SCOPES", "EXPIRES", "STATUS"]
            .map(str::to_owned)
            .to_vec(),
    ];
    for token in &tokens {
        let scopes: Vec<String> = rows(token, "scopes").iter().map(super::plain).collect();
        let expires = token["expiresAt"].as_str();
        let status = if super::text(token, "revokedAt").is_some() {
            "revoked"
        } else if expires
            .and_then(parse_time)
            .is_some_and(|at| at <= now_ms())
        {
            "expired"
        } else {
            "active"
        };
        cells.push(vec![
            super::shown(token, "id"),
            super::shown(token, "name"),
            scopes.join(","),
            expires.unwrap_or("none").to_owned(),
            status.to_owned(),
        ]);
    }
    table(&cells);
    Ok(())
}

/// what a create asks for: the token's name, scopes, limits and end
fn token_spec(name: &str, values: &Values) -> Result<Value> {
    let words = |flag: &str| {
        values.list(flag).map(|given| {
            given
                .iter()
                .flat_map(|given| given.split(','))
                .map(str::trim)
                .filter(|word| !word.is_empty())
                .collect::<Vec<_>>()
        })
    };
    let given = |flag: &str| values.text(flag).filter(|text| !text.is_empty());

    let scopes = words("scope")
        .filter(|scopes| !scopes.is_empty())
        .ok_or_else(|| usage("create requires at least one --scope"))?;
    let mut labels = Map::new();
    for pair in values.list("label").unwrap_or_default() {
        let (key, value) = pair
            .split_once('=')
            .filter(|(key, _)| !key.is_empty())
            .ok_or_else(|| usage(format!("--label {}: expected KEY=VALUE", quoted(pair))))?;
        labels.insert(key.to_owned(), value.into());
    }
    let modes = words("network");
    if modes
        .iter()
        .flatten()
        .any(|mode| !NETWORK_MODES.contains(mode))
    {
        return Err(usage(format!(
            "--network takes {}",
            NETWORK_MODES.join(", ")
        )));
    }
    let images = words("image");
    let bad = images
        .iter()
        .flatten()
        .find(|image| !is_account_image_name(image.strip_suffix('*').unwrap_or(image)));
    if let Some(image) = bad {
        return Err(usage(format!(
            "--image {}: expected an image name or a name-* prefix",
            quoted(image)
        )));
    }

    let mut limits = Map::new();
    let mut limit = |name: &str, value: Option<Value>| {
        if let Some(value) = value {
            limits.insert(name.to_owned(), value);
        }
    };
    let whole = |flag: &str| {
        given(flag)
            .map(|text| positive_int(text, &format!("--{flag}")).map(Value::from))
            .transpose()
    };
    limit("projects", words("project").map(Value::from));
    limit("labels", values.has("label").then(|| labels.into()));
    limit("regions", words("region").map(Value::from));
    limit("maxSandboxes", whole("max-sandboxes")?);
    limit("maxVcpus", whole("max-vcpus")?);
    let memory = given("max-memory").map(memory_mb).transpose()?;
    limit("maxMemoryMb", memory.map(Value::from));
    let ttl = given("max-ttl").map(|ttl| parse_seconds(ttl, "--max-ttl"));
    limit("maxTtlSeconds", ttl.transpose()?.map(Value::from));
    limit("networkModes", modes.map(Value::from));
    limit("names", words("names").map(Value::from));
    limit("namePrefix", given("name-prefix").map(Value::from));
    limit("images", images.map(Value::from));
    Ok(json!({
        "name": name,
        "scopes": scopes,
        "constraints": limits,
        "expires": values.text("expires").unwrap_or("30d"),
    }))
}
