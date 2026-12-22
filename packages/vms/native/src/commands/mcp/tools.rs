//! what the tools share: their list, the context of a call and its arguments

use super::{account, deploys, domains, machines, pages, storage};
use crate::commands::vms::sandbox::top_rows;
use crate::core::client::{Api, until_cancelled};
use crate::core::config::{self, Config, env};
use crate::core::names::{resolve_destructive, resolve_target, valid_name};
use crate::core::output::{Error, Result};
use crate::core::redact::remember;
use crate::core::units::parse_seconds;
use serde_json::{Map, Value, json};
use std::convert::Infallible;
use std::fmt::{self, Display, Formatter};
use std::future::pending;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::Duration;
use tokio::time::sleep;
use tokio_util::sync::CancellationToken;

/// what tools/list answers, and what the arguments are checked against
pub static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("tools.json")).expect("the tools are valid JSON")
});

/// why a call has no result
pub enum Refusal {
    /// arguments the schema let through that still make no sense, which the client hears as invalid params
    Input(String),
    Failed(Error),
}

impl Display for Refusal {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::Input(problem) => f.write_str(problem),
            Self::Failed(error) => error.fmt(f),
        }
    }
}

impl From<Error> for Refusal {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

pub type Answer<T = Value> = Result<T, Refusal>;

pub fn refuse<T>(problem: impl Into<String>) -> Answer<T> {
    Err(Refusal::Input(problem.into()))
}

/// what is computed from the arguments alone, whose failure is theirs
pub fn input<T>(computed: Result<T>) -> Answer<T> {
    computed.map_err(|error| Refusal::Input(error.to_string()))
}

/// what a call works with, loaded for each: a `kyora login` meanwhile is picked up
pub struct Context {
    pub api: Api,
    pub config: Config,
    /// where relative local paths start
    pub cwd: PathBuf,
    /// cancelled when the client cancels the call or goes away
    pub cancel: CancellationToken,
}

impl Context {
    pub fn load(cancel: CancellationToken) -> Result<Self> {
        let config = config::load()?;
        remember(config.key.as_deref());
        remember(env("KYORA_STORAGE_KEY").as_deref());
        if config.key.is_none() {
            return Err(Error::failed(format!(
                "not logged in to {}: run `kyora login` in a terminal (the next call picks it up), or set KYORA_TOKEN in the MCP server's environment",
                config.url
            )));
        }
        Ok(Self {
            api: Api::new(&config),
            config,
            cwd: std::env::current_dir()?,
            cancel,
        })
    }

    /// Ends `work` with the call, or when it takes longer than `limit`. It gets a token of its own for that, so that it can still clean up
    /// after itself.
    pub async fn within<T>(
        &self,
        limit: Duration,
        work: impl AsyncFnOnce(CancellationToken) -> Answer<T>,
    ) -> Answer<T> {
        let token = self.cancel.child_token();
        let timer = async {
            sleep(limit).await;
            token.cancel();
            pending::<Infallible>().await
        };
        let done = tokio::select! {
            done = work(token.clone()) => done,
            never = timer => match never {},
        };
        match done {
            Err(Refusal::Failed(Error::Interrupted)) if !self.cancel.is_cancelled() => {
                Err(Error::failed("The operation timed out.").into())
            }
            done => done,
        }
    }

    /// ends a cancelled call before it goes on to its next step
    pub fn go_on(&self) -> Result<()> {
        if self.cancel.is_cancelled() {
            return Err(Error::Interrupted);
        }
        Ok(())
    }
}

/// a call's arguments, which have the types their schema says
pub struct Args(Map<String, Value>);

impl From<Map<String, Value>> for Args {
    fn from(args: Map<String, Value>) -> Self {
        Self(args)
    }
}

impl Args {
    pub fn has(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    pub fn value(&self, name: &str) -> Value {
        self.0.get(name).cloned().unwrap_or_default()
    }

    pub fn text(&self, name: &str) -> Option<&str> {
        self.0.get(name)?.as_str()
    }

    /// an argument the schema requires
    pub fn required(&self, name: &str) -> &str {
        self.text(name).unwrap_or_default()
    }

    pub fn is_on(&self, name: &str) -> bool {
        self.0.get(name) == Some(&Value::Bool(true))
    }

    pub fn whole(&self, name: &str) -> Option<u64> {
        self.0.get(name)?.as_f64().map(|number| number as u64)
    }

    pub fn texts(&self, name: &str) -> Vec<&str> {
        let list = self.0.get(name).and_then(Value::as_array);
        list.into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    }
}

/// `none`, or a duration, in seconds
pub fn lifetime(text: &str, name: &str) -> Result<u64> {
    if text == "none" {
        Ok(0)
    } else {
        parse_seconds(text, name)
    }
}

pub async fn run(name: &str, args: &Args, context: &Context) -> Answer {
    context.go_on()?;
    let api = &context.api;
    match name {
        "whoami" => account::whoami(context).await,
        "images_list" => account::get(api, "list images", "/v1/images").await,
        "regions_list" => account::get(api, "list regions", "/v1/regions").await,
        "session_status" => account::session_status(args, context).await,
        "usage_top" => {
            let wait = Duration::from_secs(args.whole("wait_seconds").unwrap_or(20));
            let rows = top_rows(api, args.text("region"), wait);
            let rows = until_cancelled(Some(&context.cancel), rows).await?;
            Ok(json!({ "vms": rows }))
        }
        "vms_list" => Ok(json!({ "sandboxes": api.list().await? })),
        "vms_rename" => {
            let name = input(valid_name(args.required("name")))?;
            let id = resolve_target(api, args.required("sandbox")).await?;
            context.go_on()?;
            Ok(api.update(&id, json!({ "name": name })).await?)
        }
        "vms_ttl" => {
            let seconds = input(lifetime(args.required("ttl"), "ttl"))?;
            let id = resolve_target(api, args.required("sandbox")).await?;
            context.go_on()?;
            Ok(api.update(&id, json!({ "ttlSeconds": seconds })).await?)
        }
        "vms_destroy" => {
            let (mut removed, mut gone) = (Vec::new(), Vec::new());
            for target in args.texts("sandboxes") {
                context.go_on()?;
                let id = resolve_destructive(api, target).await?;
                context.go_on()?;
                if api.destroy(&id).await? {
                    removed.push(id);
                } else {
                    gone.push(id);
                }
            }
            Ok(json!({ "removed": removed, "gone": gone }))
        }
        "projects_list" => Ok(deploys::projects(api).await?),
        "deploy" => deploys::deploy(args, context).await,
        "deployments_list" => deploys::list(args, api).await,
        "deployment_logs" => deploys::logs(args, api).await,
        "domains_add" => domains::add(args, api).await,
        "domains_list" => domains::list(api).await,
        "domains_status" => domains::status(args, api).await,
        "domains_remove" => domains::remove(args, api).await,
        "expose" => domains::expose(args, context).await,
        "ports_list" => domains::ports(args, api).await,
        "unexpose" => domains::unexpose(args, context).await,
        "vms_create" => machines::create(args, context).await,
        "vms_exec" => machines::exec(args, context).await,
        "vms_run" => machines::run(args, context).await,
        "vms_push" => machines::push(args, context).await,
        "vms_pull" => machines::pull(args, context).await,
        "storage_buckets" => storage::buckets(context).await,
        "storage_ls" => storage::list(args, context).await,
        "storage_put" => storage::put(args, context).await,
        "storage_get" => storage::get(args, context).await,
        "storage_rm" => storage::remove(args, context).await,
        "storage_presign" => storage::presign(args, context).await,
        "publish" => pages::publish(args, context).await,
        "pages_list" => pages::list(context).await,
        "pages_delete" => pages::delete(args, context).await,
        "pages_login_url" => pages::login_url(args, context).await,
        name => Err(Error::failed(format!("no tool {name}")).into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_list_has_every_tool_and_only_schemas_that_are_checked() {
        fn check(schema: &Value) {
            let known = [
                "type",
                "description",
                "properties",
                "required",
                "additionalProperties",
                "items",
                "enum",
                "minimum",
                "maximum",
                "minItems",
                "maxItems",
                "minLength",
            ];
            for (name, value) in schema.as_object().expect("a schema") {
                assert!(known.contains(&&**name), "{name}");
                match name.as_str() {
                    "properties" => value.as_object().unwrap().values().for_each(check),
                    "items" => check(value),
                    "additionalProperties" if value.is_object() => check(value),
                    _ => {}
                }
            }
        }
        assert_eq!(TOOLS.len(), 35);
        for tool in TOOLS.iter() {
            let keys: Vec<&String> = tool.as_object().unwrap().keys().collect();
            let expected = ["name", "title", "description", "inputSchema", "annotations"];
            assert_eq!(keys, expected);
            check(&tool["inputSchema"]);
        }
    }
}
