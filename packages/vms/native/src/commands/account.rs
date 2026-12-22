use super::vms::{Ctx, options::is_org, usage};
use crate::core::browser;
use crate::core::client::{self, Api, ApiError, Kind, SHORT, api_error, encode, is_live};
use crate::core::config::{Config, DEFAULT_URL, check_url, dashboard_origin, is_cloud, origin_of};
use crate::core::credentials::{Login, active, login_origins, orgs, text, tokens_of};
use crate::core::output::{Error, Result, note, print_json, println};
use kyora_switch::json::number;
use reqwest::Method;
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};

const PERSONAL: [&str; 3] = ["personal", "-", "me"];

fn hostname() -> String {
    gethostname::gethostname().to_string_lossy().into_owned()
}

fn no_arguments(ctx: &Ctx, more: &str) -> Result<()> {
    if ctx.positionals.is_empty() {
        return Ok(());
    }
    Err(usage(format!(
        "{} takes no arguments, got {}{more}",
        ctx.verb,
        ctx.positionals.join(" ")
    )))
}

fn server(ctx: &Ctx) -> Result<String> {
    no_arguments(ctx, " (the server goes in --url)")?;
    match ctx.values.text("url").filter(|url| !url.is_empty()) {
        Some(url) => check_url(url, "--url"),
        None => Ok(ctx.config.url.clone()),
    }
}

struct Device {
    code: String,
    user_code: String,
    verify_url: String,
    interval: Duration,
    expires_in: f64,
}

struct Approved {
    token: String,
    login: String,
    expires_at: Option<String>,
    /// the org the token acts as, with its id and login
    org: Option<(String, String)>,
    actor: Option<String>,
}

enum Poll {
    Approved(Approved),
    Pending,
    SlowDown,
    Denied(String),
    Expired(String),
}

async fn device_start(api: &Api, org: Option<&str>) -> Result<Device> {
    let mut body = json!({ "client": "kyora-vms", "hostname": hostname() });
    if let Some(org) = org {
        body["org"] = org.into();
    }
    let response = api
        .request("login", Method::POST, "/v1/auth/device")
        .no_auth()
        .body_json(body)
        .timeout(SHORT)
        .send()
        .await?;
    let start: Value = client::body(response).await.unwrap_or_default();
    let field = |name: &str| start[name].as_str().map(str::to_owned);
    let (Some(code), Some(user_code), Some(verify_url)) =
        (field("deviceCode"), field("userCode"), field("verifyUrl"))
    else {
        return Err(ApiError::new(
            format!("login: {} did not start a device login", api.url),
            502,
            None,
        )
        .into());
    };
    let interval =
        Duration::from_secs_f64(start["interval"].as_f64().unwrap_or(5.0).clamp(1.0, 3600.0));
    Ok(Device {
        code,
        user_code,
        verify_url,
        interval,
        expires_in: start["expiresIn"].as_f64().unwrap_or(600.0).max(0.0),
    })
}

/// 428 while nobody has decided, 410 once denied or expired, 200 with the token
async fn device_poll(api: &Api, code: &str) -> Result<Poll> {
    let response = api
        .request("login", Method::POST, "/v1/auth/device/token")
        .no_auth()
        .body_json(json!({ "deviceCode": code }))
        .timeout(SHORT)
        .accept(&[410, 428, 429])
        .send()
        .await?;
    let status = response.status().as_u16();
    if matches!(status, 428 | 429) {
        let refusal = api_error("login", response, Kind::Platform, false, None).await;
        if refusal.is_final() {
            return Err(refusal.into());
        }
        return Ok(if status == 429 {
            Poll::SlowDown
        } else {
            Poll::Pending
        });
    }
    let body: Value = client::body(response).await.unwrap_or_default();
    let field = |name: &str| body[name].as_str().map(str::to_owned);
    if body["error"] == "slow_down" {
        if body["retryable"] == false {
            let mut refusal = ApiError::new(
                field("message").unwrap_or_else(|| "login polling refused".into()),
                status,
                Some("slow_down"),
            );
            refusal.retryable = Some(false);
            return Err(refusal.into());
        }
        return Ok(Poll::SlowDown);
    }
    if status == 410 {
        let message = field("message").unwrap_or_else(|| "the login was not approved".into());
        let denied = body["status"] == "denied" || body["error"] == "denied";
        return Ok(if denied {
            Poll::Denied(message)
        } else {
            Poll::Expired(message)
        });
    }
    let Some(token) = field("token").filter(|token| !token.is_empty()) else {
        return Err(ApiError::new(
            format!("login: {} approved the login but sent no token", api.url),
            502,
            None,
        )
        .into());
    };
    let org = body["org"]["id"]
        .as_str()
        .zip(body["org"]["login"].as_str())
        .map(|(id, login)| (id.to_owned(), login.to_owned()));
    Ok(Poll::Approved(Approved {
        token,
        login: field("login").unwrap_or_else(|| "?".into()),
        expires_at: field("expiresAt"),
        org,
        actor: field("actor"),
    }))
}

/// polls until the person approves the code in their browser; the network having a moment is no reason to give up on a good code
async fn wait_for_approval(api: &Api, start: &Device) -> Result<Approved> {
    let expires = Instant::now() + Duration::from_secs_f64(start.expires_in);
    let expired = |why: &str| {
        Error::failed(format!(
            "the code {} ran out before it was approved{why}; run `kyora vms login` again",
            start.user_code
        ))
    };
    let mut interval = start.interval;
    loop {
        tokio::time::sleep(interval).await;
        let mut why = String::new();
        match device_poll(api, &start.code).await {
            Ok(Poll::Approved(approved)) => return Ok(approved),
            Ok(Poll::Pending) => {}
            Ok(Poll::SlowDown) => interval += Duration::from_secs(5),
            Ok(Poll::Denied(message)) => {
                return Err(Error::failed(format!("login denied: {message}")));
            }
            Ok(Poll::Expired(message)) => {
                return Err(Error::failed(format!("login failed: {message}")));
            }
            Err(Error::Api(error))
                if !error.is_final() && (error.status == 0 || error.status >= 500) =>
            {
                why = format!(" (last try: {})", error.message)
            }
            Err(error) => return Err(error),
        }
        if Instant::now() >= expires {
            return Err(expired(&why));
        }
    }
}

/// The device flow. An org's token is kept beside the personal one and put in use; a personal login keeps the org tokens.
pub async fn login(ctx: &Ctx) -> Result<i32> {
    let config = &ctx.config;
    let url = server(ctx)?;
    let org = ctx.values.text("org");
    if org.is_some_and(|org| !is_org(org)) {
        return Err(usage("--org takes an org's handle, e.g. acme"));
    }
    // signing in needs no key, and must not send one that belongs to some other server
    let api = Api::with(&url, None);
    if api.kind().await? != Kind::Platform {
        return Err(Error::failed(format!(
            "{url} requires an API key (KYORA_VMS_KEY). To sign in to kyora cloud: kyora vms login --url {DEFAULT_URL}"
        )));
    }
    let start = device_start(&api, org).await?;
    note(format_args!("to sign in, open {}", start.verify_url));
    note(format_args!(
        "and check that it shows the code {} (good for {} min)",
        start.user_code,
        number((start.expires_in / 60.0).round().max(1.0))
    ));
    note(if browser::open(&start.verify_url) {
        "opened it in your browser; waiting for you to approve…"
    } else {
        "waiting for you to approve…"
    });
    let approved = wait_for_approval(&api, &start).await?;

    let found = config.credentials.login(&url)?;
    let person = if approved.org.is_some() {
        approved.actor.as_deref()
    } else {
        Some(approved.login.as_str())
    };
    let stored = found.stored.map(|login| {
        if is_cloud(&origin_of(&url)) {
            tokens_of(login, person)
        } else {
            login
        }
    });
    let mut kept = stored.as_ref().map(orgs).unwrap_or_default();
    let actor = approved.actor.as_deref().unwrap_or("?");
    let mut login = Login::new();
    if let Some((id, name)) = &approved.org {
        kept.insert(name.clone(), json!({ "token": approved.token, "id": id, "login": name, "actor": actor, "expiresAt": approved.expires_at }));
        let personal = |name: &str| stored.as_ref().and_then(|login| login.get(name)).cloned();
        login.insert(
            "token".into(),
            personal("token").unwrap_or_else(|| "".into()),
        );
        login.insert(
            "login".into(),
            personal("login").unwrap_or_else(|| actor.into()),
        );
        login.insert("url".into(), url.clone().into());
        login.insert(
            "expiresAt".into(),
            personal("expiresAt").unwrap_or_default(),
        );
        login.insert("orgs".into(), kept.into());
        login.insert("use".into(), name.clone().into());
    } else {
        login.insert("token".into(), approved.token.clone().into());
        login.insert("login".into(), approved.login.clone().into());
        login.insert("url".into(), url.clone().into());
        login.insert("expiresAt".into(), approved.expires_at.clone().into());
        if !kept.is_empty() {
            login.insert("orgs".into(), kept.into());
        }
    }
    config.credentials.save(&found.origin, login)?;

    if ctx.json {
        let mut printed = json!({ "url": url, "login": approved.login, "expiresAt": approved.expires_at, "credentials": config.credentials.to_string() });
        if let Some((id, name)) = &approved.org {
            printed["org"] = json!({ "id": id, "login": name });
            if let Some(actor) = &approved.actor {
                printed["actor"] = actor.clone().into();
            }
        }
        print_json(&printed);
    } else if let Some((_, name)) = &approved.org {
        println(format_args!(
            "logged in to {url} as {}, acting as the org {name}",
            approved.actor.as_deref().unwrap_or("you")
        ));
    } else {
        println(format_args!("logged in to {url} as {}", approved.login));
    }

    // a login is only the last resort, so say when something else still decides
    let next = config.credentials.login(&config.url)?.stored;
    if next
        .as_ref()
        .and_then(active)
        .is_none_or(|active| active.token != approved.token)
    {
        note(format_args!(
            "commands go to {} (KYORA_VMS_URL from {}), not here; set KYORA_VMS_URL={url} to use this login",
            config.url, config.url_source
        ));
    } else if let Some(source) = config
        .key_source
        .as_deref()
        .filter(|_| !config.key_is_stored())
    {
        note(format_args!(
            "the key from {source} still comes first; unset it to use this login"
        ));
    }
    Ok(0)
}

pub async fn logout(ctx: &Ctx) -> Result<i32> {
    let config = &ctx.config;
    let url = server(ctx)?;
    let origin = origin_of(&url);
    let removed = config.credentials.remove(&origin)?;
    if ctx.json {
        print_json(&json!({ "url": url, "removed": removed }));
    } else if removed {
        println(format_args!("logged out of {url}"));
        note(format_args!(
            "the token is gone from {} but stays valid until it expires; revoke it at {}/dashboard/vms/tokens",
            config.credentials,
            dashboard_origin(&origin)
        ));
    } else {
        println(format_args!("not logged in to {url}"));
    }
    if let Some(source) = config
        .key_source
        .as_deref()
        .filter(|_| !config.key_is_stored())
        && login_origins(&origin).contains(&origin_of(&config.url))
    {
        note(format_args!("commands still use the key from {source}"));
    }
    Ok(0)
}

pub async fn whoami(ctx: &Ctx) -> Result<i32> {
    no_arguments(ctx, "")?;
    let url = &ctx.config.url;
    if ctx.api.kind().await? != Kind::Platform {
        return Err(Error::failed(format!(
            "{url} requires an API key. Run `kyora vms health` to check the key"
        )));
    }
    let mut me: Value = ctx
        .api
        .request("whoami", Method::GET, "/v1/me")
        .timeout(SHORT)
        .json()
        .await?;
    if ctx.json {
        me["url"] = url.clone().into();
        me["source"] = ctx.config.key_source.clone().into();
        print_json(&me);
        return Ok(0);
    }
    let field = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    let role = |role: &Value| {
        field(role)
            .map(|role| format!(" ({role})"))
            .unwrap_or_default()
    };
    let login = field(&me["login"]).unwrap_or_default();
    if me["kind"] == "org" {
        let actor = &me["actor"];
        println(format_args!(
            "the org {login} at {url}, as {}{}",
            field(&actor["login"]).unwrap_or_else(|| "?".into()),
            role(&actor["role"])
        ));
    } else {
        println(format_args!("{login}{} at {url}", role(&me["role"])));
    }
    let name = field(&me["token"]["name"]).map(|name| format!("\"{name}\""));
    let source = format!(
        "from {}",
        ctx.config.key_source.as_deref().unwrap_or("null")
    );
    let expiry = field(&me["token"]["expiresAt"])
        .map(|at| format!("expires {}", at.chars().take(10).collect::<String>()));
    println(format_args!(
        "token: {}",
        [name, Some(source), expiry]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(", ")
    ));
    Ok(0)
}

pub async fn org(ctx: &Ctx) -> Result<i32> {
    match ctx.positionals() {
        [Some("ls" | "list"), None, None] => org_list(ctx).await,
        [Some("use"), Some(org), None] => {
            if !is_org(org) && !PERSONAL.contains(&org) {
                return Err(usage(
                    "org use takes an org's handle (kyora vms org ls), or personal",
                ));
            }
            org_use(&ctx.config, org, ctx.json).await
        }
        _ => Err(usage(
            "usage: kyora vms org ls, or kyora vms org use <org>|personal",
        )),
    }
}

/// when the key commands send doesn't come from the stored login, `org use` changes nothing they do
fn key_elsewhere(config: &Config) {
    if let Some(source) = config
        .key_source
        .as_deref()
        .filter(|_| !config.key_is_stored())
    {
        note(format_args!(
            "the key from {source} still comes first; unset it for org use to take effect"
        ));
    }
}

async fn orgs_of(api: &Api) -> Result<Vec<Value>> {
    let mut answer: Value = api
        .request("list orgs", Method::GET, "/v1/orgs")
        .timeout(SHORT)
        .json()
        .await?;
    Ok(answer["orgs"]
        .as_array_mut()
        .map(std::mem::take)
        .unwrap_or_default())
}

/// The person's orgs, marking the one in use. An org's token knows only its own org, so the stored personal token is asked first.
async fn org_list(ctx: &Ctx) -> Result<i32> {
    let config = &ctx.config;
    if ctx.api.kind().await? != Kind::Platform {
        return Err(Error::failed(format!(
            "{} does not support organizations. Use kyora cloud to manage organizations",
            config.url
        )));
    }
    let stored = config.credentials.login(&config.url)?.stored;
    let personal = stored
        .as_ref()
        .and_then(|login| text(login, "token"))
        .filter(|token| config.key_is_stored() && config.key.as_deref() != Some(token));
    let listed = match personal {
        Some(token) => match orgs_of(&Api::with(&config.url, Some(token))).await {
            // a personal login that expired still leaves the org in use to list
            Err(error) if error.status() == Some(401) => None,
            answer => Some(answer?),
        },
        None => None,
    };
    let listed = match listed {
        Some(listed) => listed,
        None => orgs_of(&ctx.api).await?,
    };
    let using = config.org.as_deref().filter(|_| config.key_is_stored());
    if ctx.json {
        print_json(&json!({ "orgs": listed, "using": using }));
        return Ok(0);
    }
    let mark = |used: bool| if used { "*" } else { " " };
    let login = stored
        .as_ref()
        .and_then(|login| text(login, "login"))
        .map(|login| format!("  {login}"))
        .unwrap_or_default();
    println(format_args!("{} personal{login}", mark(using.is_none())));
    for org in &listed {
        let name = org["login"].as_str().unwrap_or_default();
        let role = org["role"].as_str().unwrap_or("-");
        let access = if org["vmsAccess"] == true {
            ""
        } else {
            "  (no vms access)"
        };
        let full = org["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(|name| format!("  {name}"))
            .unwrap_or_default();
        println(format_args!(
            "{} {name}  {role}{access}{full}",
            mark(using == Some(name))
        ));
    }
    if listed.is_empty() {
        note("you aren't in any org");
    }
    key_elsewhere(config);
    Ok(0)
}

/// Acts as `name` from now on: with its stored token while that is good, else with one the personal token gets for it.
async fn org_use(config: &Config, name: &str, as_json: bool) -> Result<i32> {
    let url = &config.url;
    let found = config.credentials.login(url)?;
    let token = |login: &Option<Login>| {
        login
            .as_ref()
            .and_then(|login| text(login, "token"))
            .map(str::to_owned)
    };
    let mut stored = found.stored;
    let personal = token(&stored);
    if PERSONAL.contains(&name) {
        let Some(mut login) = stored.filter(|_| personal.is_some()) else {
            return Err(Error::failed(format!(
                "there is no personal login for {url} here; run kyora vms login"
            )));
        };
        login.shift_remove("use");
        let who = text(&login, "login").unwrap_or_default().to_owned();
        config.credentials.save(&found.origin, login)?;
        if as_json {
            print_json(&json!({ "using": null, "login": who }));
        } else {
            println(format_args!("acting as {who} (personal)"));
        }
        key_elsewhere(config);
        return Ok(0);
    }
    let handle = name.to_lowercase();
    let kept = stored
        .as_ref()
        .and_then(|login| orgs(login).get(&handle)?.as_object().cloned())
        .filter(|org| is_live(text(org, "expiresAt")));
    let entry = match kept {
        Some(entry) => entry,
        None => {
            let Some(personal) = personal else {
                return Err(Error::failed(format!(
                    "no token for the org {handle} here; run kyora vms login --org {handle}"
                )));
            };
            let entry = org_token(&Api::with(url, Some(&personal)), &handle).await?;
            // minting takes a request: a logout or another login meanwhile stands
            let latest = config.credentials.login(url)?;
            if latest.origin != found.origin || token(&latest.stored).as_ref() != Some(&personal) {
                return Err(Error::failed(format!(
                    "the login for {url} changed meanwhile; run kyora vms org use {handle} again"
                )));
            }
            stored = latest.stored;
            entry
        }
    };
    let used = text(&entry, "login").unwrap_or(&handle).to_owned();
    let mut login = stored.unwrap_or_default();
    let mut kept = orgs(&login);
    kept.insert(used.clone(), entry.clone().into());
    login.insert("orgs".into(), kept.into());
    login.insert("use".into(), used.clone().into());
    config.credentials.save(&found.origin, login)?;
    if as_json {
        let mut printed = Map::from_iter([("using".to_owned(), Value::from(used))]);
        printed.extend(
            ["id", "actor"]
                .into_iter()
                .filter_map(|name| Some((name.to_owned(), entry.get(name)?.clone()))),
        );
        printed.insert(
            "expiresAt".into(),
            entry.get("expiresAt").cloned().unwrap_or_default(),
        );
        print_json(&printed);
    } else {
        let actor = text(&entry, "actor")
            .map(|actor| format!(" (as {actor})"))
            .unwrap_or_default();
        println(format_args!("acting as the org {used}{actor}"));
    }
    key_elsewhere(config);
    Ok(0)
}

/// an org token for the person behind this personal token, as credentials.json keeps it
async fn org_token(personal: &Api, handle: &str) -> Result<Login> {
    let request = personal
        .request(
            format!("get a token for the org {handle}"),
            Method::POST,
            format!("/v1/orgs/{}/tokens", encode(handle)),
        )
        .body_json(json!({ "name": format!("kyora vms on {}", hostname()) }))
        .timeout(SHORT);
    let minted: Value = request.json().await.map_err(|error| match error.status() {
        Some(404) => Error::failed(format!("you aren't in an org called {handle} (kyora vms org ls lists yours)")),
        Some(401) => Error::failed(format!("the personal login for {} expired; run kyora vms login, or kyora vms login --org {handle}", personal.url)),
        _ => error,
    })?;
    let mut entry = Login::new();
    for (name, value) in [
        ("token", &minted["token"]),
        ("id", &minted["org"]["id"]),
        ("login", &minted["org"]["login"]),
        ("actor", &minted["actor"]),
        ("expiresAt", &minted["expiresAt"]),
    ] {
        entry.insert(name.into(), value.clone());
    }
    Ok(entry)
}
