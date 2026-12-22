use super::is_word;
use crate::commands::images::js::trim;
use crate::commands::vms::sandbox::shown;
use crate::commands::vms::stream::{Exit, Lines, Stream, write_out};
use crate::commands::vms::transfer::{GitOptions, file_error, git};
use crate::core::args::{Opt, Parsed, flag, parse, text};
use crate::core::client::{Api, ApiError, Request, SHORT, detail, encode};
use crate::core::config;
use crate::core::output::{self, Error, FAILED, Result, note, print, print_json, println, prompt};
use kyora_switch::json::{compact, lossy, read};
use reqwest::{Method, Url};
use serde_json::{Value, json};
use std::io::{IsTerminal, stdin};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::time::Instant;

const HELP: &str = include_str!("deploys.txt");
/// how often a followed deployment's state is asked for
const POLL: Duration = Duration::from_secs(1);

const OPTIONS: &[Opt] = &[
    text("repo"),
    text("name"),
    text("branch"),
    text("region"),
    text("project"),
    text("ref"),
    text("sha"),
    text("env"),
    flag("prod"),
    flag("follow"),
    flag("yes"),
    flag("json"),
    flag("help").short('h'),
];

fn usage(message: impl Into<String>) -> Error {
    Error::failed(format!("{}\n{}", message.into(), HELP.trim_end()))
}

/// owner/name
fn is_repository(text: &str) -> bool {
    let fits = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-');
    let is_part = |part: &str| !part.is_empty() && part.bytes().all(fits);
    text.split_once('/')
        .is_some_and(|(owner, name)| is_part(owner) && is_part(name))
}

fn is_sha(text: &str) -> bool {
    text.len() == 40 && (text.bytes()).all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn parsed(group: &str, args: &[String]) -> Result<Parsed> {
    let parsed = parse(args, OPTIONS, true).map_err(usage)?;
    let values = &parsed.values;
    if values.has("help") {
        return Ok(parsed);
    }
    let words: Vec<&str> = parsed.positionals.iter().map(String::as_str).collect();
    let at_most_one_project = |words: &[&str]| match words {
        [] => true,
        [project] => is_word(project),
        _ => false,
    };
    let need = |fits: bool, message: &str| if fits { Ok(()) } else { Err(usage(message)) };
    let allowed: &[&str] = match (group, words.as_slice()) {
        ("projects", ["create", rest @ ..]) => {
            let fits = rest.is_empty() && values.text("repo").is_some_and(is_repository);
            need(fits, "projects create requires --repo owner/name")?;
            &["repo", "name", "branch", "region"]
        }
        ("projects", ["ls", rest @ ..]) => {
            need(rest.is_empty(), "projects ls takes no arguments")?;
            &[]
        }
        ("projects", ["show", rest @ ..]) => {
            let message = "projects show takes an optional project name or id";
            need(at_most_one_project(rest), message)?;
            &["project"]
        }
        ("projects", ["rm", rest @ ..]) => {
            let fits = !rest.is_empty() && at_most_one_project(rest);
            need(fits, "projects rm requires a project name or id")?;
            &["yes"]
        }
        ("projects", _) => return Err(usage("choose projects create, ls, show or rm")),
        ("link", rest) => {
            let message = "link takes an optional project name or id";
            need(at_most_one_project(rest), message)?;
            &["project"]
        }
        ("deploy", rest) => {
            need(rest.is_empty(), "deploy takes no positional arguments")?;
            need(
                values.text("env").is_none_or(|name| name == "production"),
                "environments other than production are not yet available",
            )?;
            need(
                !(values.has("ref") && values.has("sha")),
                "choose either --ref or --sha",
            )?;
            need(
                values.text("sha").is_none_or(is_sha),
                "--sha requires a full commit SHA",
            )?;
            &["prod", "env", "ref", "sha", "project", "follow"]
        }
        (_, ["ls", rest @ ..]) => {
            need(
                rest.is_empty(),
                "deployments ls takes no positional arguments",
            )?;
            &["project"]
        }
        (_, ["logs", rest @ ..]) => {
            let is_deployment = |id: &str| id.strip_prefix("dpl_").is_some_and(is_word);
            need(
                rest.len() <= 1 && rest.iter().all(|id| is_deployment(id)),
                "deployments logs takes an optional deployment id",
            )?;
            &["project", "follow"]
        }
        _ => return Err(usage("choose deployments ls or logs")),
    };
    for name in values.names() {
        if !["json", "help"].contains(&name) && !allowed.contains(&name) {
            return Err(usage(format!("--{name} is not valid for this command")));
        }
        if values.text(name).is_some_and(|text| trim(text).is_empty()) {
            return Err(usage(format!("--{name} must not be empty")));
        }
    }
    let project = values.text("project");
    need(
        project.is_none_or(is_word),
        "--project requires a project name or id",
    )?;
    Ok(parsed)
}

async fn git_line(cwd: &Path, args: &[&str]) -> Result<Option<String>> {
    let done = git(args, cwd, GitOptions::default()).await?;
    Ok(done.ok.then(|| trim(&done.stdout).to_owned()))
}

/// why a checkout gives no project
pub enum Unlinked {
    /// what to do about it, which the commands say with their help text
    Usage(&'static str),
    Failed(Error),
}

impl From<Unlinked> for Error {
    fn from(unlinked: Unlinked) -> Self {
        match unlinked {
            Unlinked::Usage(message) => usage(message),
            Unlinked::Failed(error) => error,
        }
    }
}

async fn repository_root() -> Result<PathBuf, Unlinked> {
    let root = async {
        let cwd = std::env::current_dir()?;
        git_line(&cwd, &["rev-parse", "--show-toplevel"]).await
    };
    let root = root.await.map_err(Unlinked::Failed)?;
    root.map(PathBuf::from).ok_or(Unlinked::Usage(
        "this directory is not in a git repository; run kyora link from a checkout, or use --project",
    ))
}

/// the owner/name a GitHub remote stands for
fn github_repository(remote: &str) -> Option<String> {
    const SCP: &str = "git@github.com:";
    let scp = remote
        .get(..SCP.len())
        .filter(|start| start.eq_ignore_ascii_case(SCP))
        .map(|_| &remote[SCP.len()..])
        .map(|path| path.strip_suffix('/').unwrap_or(path))
        .filter(|path| {
            path.split_once('/').is_some_and(|(owner, name)| {
                !owner.is_empty() && !name.is_empty() && !name.contains('/')
            })
        });
    let path = match scp {
        Some(path) => path.to_owned(),
        None => {
            let url = Url::parse(remote).ok()?;
            let is_empty = |part: Option<&str>| part.is_none_or(str::is_empty);
            let is_github = matches!(url.scheme(), "https" | "ssh")
                && (url.host_str()).is_some_and(|host| host.eq_ignore_ascii_case("github.com"))
                && is_empty(url.query())
                && is_empty(url.fragment());
            if !is_github {
                return None;
            }
            let path = url.path();
            let path = path.strip_prefix('/').unwrap_or(path);
            path.strip_suffix('/').unwrap_or(path).to_owned()
        }
    };
    let bare = path.len().checked_sub(4).filter(|at| {
        path.get(*at..)
            .is_some_and(|end| end.eq_ignore_ascii_case(".git"))
    });
    let path = &path[..bare.unwrap_or(path.len())];
    is_repository(path).then(|| path.to_owned())
}

/// the project given, or the one this checkout is linked to
async fn resolve_project(project: Option<&str>) -> Result<String> {
    match project {
        Some(project) => Ok(project.to_owned()),
        None => Ok(linked_project().await?),
    }
}

/// the project this checkout is linked to
pub async fn linked_project() -> Result<String, Unlinked> {
    let link = repository_root().await?.join(".kyora").join("project.json");
    let linked = match tokio::fs::read(&link).await {
        Ok(text) => read(&text).unwrap_or(Value::Null),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(Unlinked::Usage(
                "no project linked to this checkout; run kyora link or use --project",
            ));
        }
        Err(_) => Value::Null,
    };
    linked["project"]
        .as_str()
        .filter(|project| is_word(project))
        .map(str::to_owned)
        .ok_or(Unlinked::Usage(
            "invalid .kyora/project.json; run kyora link again",
        ))
}

/// what an answer lists under `name`; an answer without the list doesn't say that there is nothing
pub fn listed<'a>(answer: &'a Value, name: &str) -> Result<&'a [Value]> {
    let list = answer[name].as_array().map(Vec::as_slice);
    list.ok_or_else(|| Error::failed(format!("projects: the answer has no {name}")))
}

fn line(project: &Value) -> String {
    ["id", "name", "repoFullName", "url"]
        .map(|name| shown(project, name))
        .join("  ")
}

/// what a refused command prints: with --json the server's own answer
fn report(error: &ApiError, json: bool, follow: bool) {
    match &error.body {
        Some(body) if json && !body.is_null() => {
            if follow {
                output::json(body);
            } else {
                print_json(body);
            }
        }
        body => {
            note(&error.message);
            let url = body.as_ref().and_then(|body| body["installUrl"].as_str());
            if let Some(url) = url.filter(|_| error.is("not_installed")) {
                note(url);
            }
        }
    }
}

pub async fn main(group: &str, args: &[String]) -> Result<i32> {
    let api = Api::new(&config::load()?);
    let parsed = parsed(group, args)?;
    if parsed.values.has("help") {
        print(HELP);
        return Ok(0);
    }
    let (json, follow) = (parsed.values.has("json"), parsed.values.has("follow"));
    let run = Run { api, parsed, json };
    match run.command(group).await {
        Err(Error::Api(error)) => {
            report(&error, json, follow);
            Ok(FAILED)
        }
        done => done,
    }
}

struct Run {
    api: Api,
    parsed: Parsed,
    json: bool,
}

impl Run {
    fn value(&self, name: &str) -> Option<&str> {
        self.parsed.values.text(name)
    }

    fn request(&self, method: Method, path: &str) -> Request<'_> {
        self.api
            .request("projects", method, format!("/v1/projects{path}"))
            .no_hint()
    }

    async fn ask(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let mut request = self.request(method, path).timeout(SHORT);
        if let Some(body) = body {
            request = request.body_json(body);
        }
        let answer: Value = request.json().await?;
        if answer.is_null() {
            return Err(Error::failed("projects: the answer is empty"));
        }
        Ok(answer)
    }

    async fn get(&self, path: &str) -> Result<Value> {
        self.ask(Method::GET, path, None).await
    }

    async fn project(&self, id: &str) -> Result<Value> {
        self.get(&format!("/{}", encode(id))).await
    }

    async fn deployments(&self, project: &str) -> Result<Value> {
        let path = format!("/{}/deployments", encode(project));
        self.get(&path).await
    }

    async fn command(&self, group: &str) -> Result<i32> {
        let words: Vec<&str> = (self.parsed.positionals.iter())
            .map(String::as_str)
            .collect();
        let (action, target) = (words.first().copied(), words.get(1).copied());
        match (group, action) {
            ("projects", Some("create")) => self.create().await,
            ("projects", Some("ls")) => self.list().await,
            ("projects", Some("show")) => self.show(self.value("project").or(target)).await,
            ("projects", _) => self.remove(target.unwrap_or_default()).await,
            ("link", project) => self.link(self.value("project").or(project)).await,
            ("deploy", _) => self.deploy().await,
            (_, Some("ls")) => self.list_deployments().await,
            _ => self.logs(target).await,
        }
    }

    async fn create(&self) -> Result<i32> {
        let mut body = json!({ "repo": self.value("repo") });
        for (option, field) in [
            ("name", "name"),
            ("branch", "productionBranch"),
            ("region", "region"),
        ] {
            if let Some(value) = self.value(option) {
                body[field] = value.into();
            }
        }
        let project = self.ask(Method::POST, "", Some(body)).await?;
        if self.json {
            print_json(&project);
            return Ok(0);
        }
        println(line(&project));
        let deployments = self.deployments(&shown(&project, "id")).await?;
        if let Some(first) = listed(&deployments, "deployments")?.last() {
            println(format_args!("First deployment: {}", shown(first, "id")));
        }
        Ok(0)
    }

    async fn list(&self) -> Result<i32> {
        let answer = self.get("").await?;
        if self.json {
            print_json(&answer);
            return Ok(0);
        }
        let projects = listed(&answer, "projects")?;
        if projects.is_empty() {
            println("No projects.");
        }
        for project in projects {
            println(line(project));
        }
        Ok(0)
    }

    async fn show(&self, project: Option<&str>) -> Result<i32> {
        let project = self.project(&resolve_project(project).await?).await?;
        if self.json {
            print_json(&project);
            return Ok(0);
        }
        println(line(&project));
        let live = match &project["liveDeployment"] {
            Value::Null => "none".to_owned(),
            _ => shown(&project, "liveDeployment"),
        };
        println(format_args!(
            "Production branch: {}\nLive deployment: {live}",
            shown(&project, "productionBranch")
        ));
        Ok(0)
    }

    async fn remove(&self, project: &str) -> Result<i32> {
        if !self.parsed.values.has("yes") {
            if !stdin().is_terminal() {
                return Err(usage("projects rm requires --yes when stdin is not a TTY"));
            }
            let question = format!("Delete project {project} and its VMs and snapshots? [y/N] ");
            let answer = prompt(&question).await?.to_ascii_lowercase();
            if !matches!(answer.as_str(), "y" | "yes") {
                return Ok(1);
            }
        }
        let path = format!("/{}", encode(project));
        let request = self.request(Method::DELETE, &path).timeout(SHORT);
        let answer: Value = request.json().await?;
        if self.json {
            print_json(&answer);
        } else {
            println(format_args!("Deleting project {project}."));
        }
        Ok(0)
    }

    async fn link(&self, project: Option<&str>) -> Result<i32> {
        let root = repository_root().await?;
        let project = match project {
            Some(project) => self.project(project).await?,
            None => self.origin_project(&root).await?,
        };
        let dir = root.join(".kyora");
        let path = dir.join("project.json");
        let mut link = json!({});
        for (field, name) in [("project", "id"), ("name", "name")] {
            if let Some(value) = project.get(name) {
                link[field] = value.clone();
            }
        }
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(file_error("mkdir", &dir))?;
        tokio::fs::write(&path, compact(&link) + "\n")
            .await
            .map_err(file_error("open", &path))?;
        if self.json {
            print_json(&project);
        } else {
            println(format_args!(
                "Linked {} ({}).",
                shown(&project, "name"),
                shown(&project, "id")
            ));
        }
        Ok(0)
    }

    /// the project of the repository that origin points to
    async fn origin_project(&self, root: &Path) -> Result<Value> {
        let remote = git_line(root, &["remote", "get-url", "origin"]).await?;
        let repo = remote.and_then(|remote| github_repository(&remote));
        let repo = repo.ok_or_else(|| {
            usage("origin must be a GitHub HTTPS or SSH URL; use kyora link N to select a project")
        })?;
        let answer = self.get("").await?;
        let is_match = |project: &&Value| {
            let name = project["repoFullName"].as_str().unwrap_or_default();
            name.to_lowercase() == repo.to_lowercase()
        };
        let matches: Vec<&Value> = (listed(&answer, "projects")?.iter())
            .filter(is_match)
            .collect();
        match matches[..] {
            [] => Err(usage(format!(
                "no project matches origin ({repo}); create one with kyora projects create --repo {repo}, or run kyora link N"
            ))),
            [project] => Ok(project.clone()),
            _ => {
                let names: Vec<String> = matches.iter().map(|one| shown(one, "name")).collect();
                Err(usage(format!(
                    "several projects match origin ({repo}): {}; run kyora link N",
                    names.join(", ")
                )))
            }
        }
    }

    async fn deploy(&self) -> Result<i32> {
        let project = resolve_project(self.value("project")).await?;
        let follow = self.parsed.values.has("follow");
        let mut body = json!({ "environment": "production" });
        for name in ["ref", "sha"] {
            if let Some(value) = self.value(name) {
                body[name] = value.into();
            }
        }
        let path = format!("/{}/deployments", encode(&project));
        let deployment = self.ask(Method::POST, &path, Some(body)).await?;
        let id = shown(&deployment, "id");
        match (self.json, follow) {
            (true, true) => output::json(&deployment),
            (true, false) => print_json(&deployment),
            _ => println(&id),
        }
        if follow {
            self.follow(&project, &id, true).await
        } else {
            Ok(0)
        }
    }

    async fn list_deployments(&self) -> Result<i32> {
        let project = resolve_project(self.value("project")).await?;
        let answer = self.deployments(&project).await?;
        if self.json {
            print_json(&answer);
            return Ok(0);
        }
        let deployments = listed(&answer, "deployments")?;
        if deployments.is_empty() {
            println("No deployments.");
        }
        for deployment in deployments {
            println(
                ["id", "state", "sha", "ref"]
                    .map(|name| shown(deployment, name))
                    .join("  "),
            );
        }
        Ok(0)
    }

    async fn logs(&self, id: Option<&str>) -> Result<i32> {
        let project = resolve_project(self.value("project")).await?;
        let id = match id {
            Some(id) => id.to_owned(),
            None => {
                let answer = self.deployments(&project).await?;
                let newest = listed(&answer, "deployments")?.first();
                newest
                    .and_then(|newest| newest["id"].as_str())
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| usage("this project has no deployments"))?
                    .to_owned()
            }
        };
        if self.parsed.values.has("follow") {
            return self.follow(&project, &id, false).await;
        }
        let path = format!("{}/logs", deployment_path(&project, &id));
        let answer = self.request(Method::GET, &path).timeout(SHORT);
        let text = answer.send().await?.bytes().await.map_err(cut_off)?;
        let text = String::from_utf8_lossy(&text);
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        if self.json {
            print_json(&text);
        } else {
            write_out(Stream::Stdout, text.as_bytes());
        }
        Ok(0)
    }

    /// Prints a deployment's log and each new state until its last command ends, whose code this is. With `must_be_live` it fails
    /// unless the deployment then serves.
    async fn follow(&self, project: &str, id: &str, must_be_live: bool) -> Result<i32> {
        let mut state = None;
        self.status(project, id, &mut state).await?;
        let path = format!("{}/logs?follow=1", deployment_path(project, id));
        let mut response = self.request(Method::GET, &path).send().await?;
        let mut lines = Lines::default();
        let mut exit = None;
        let mut poll_at = Instant::now() + POLL;
        while exit.is_none() {
            let chunk = tokio::select! {
                // a log that never pauses must not hold up the state
                biased;
                () = tokio::time::sleep_until(poll_at) => {
                    self.status(project, id, &mut state).await?;
                    poll_at = Instant::now() + POLL;
                    continue;
                }
                chunk = response.chunk() => chunk.map_err(cut_off)?,
            };
            let ended = chunk.is_none();
            lines.push(&chunk.unwrap_or_default());
            while let Some(line) = lines.next() {
                exit = self.consume(line)?.or(exit);
            }
            if ended {
                exit = self.consume(lines.rest())?.or(exit);
                if exit.is_none() {
                    return Err(Error::failed(
                        "deployment log stream ended before its exit event",
                    ));
                }
            }
        }
        drop(response);
        let deployment = self.status(project, id, &mut state).await?;
        let is_live = deployment["state"] == "live";
        if !self.json {
            if is_live {
                println(shown(&deployment, "url"));
            }
            if deployment["error"].is_object() {
                note(shown(&deployment["error"], "message"));
            }
        }
        let code = exit.as_ref().map_or(FAILED, Exit::code);
        Ok(if must_be_live && !is_live && code == 0 {
            FAILED
        } else {
            code
        })
    }

    /// the deployment as it is now, said when its state is another than `last`
    async fn status(&self, project: &str, id: &str, last: &mut Option<Value>) -> Result<Value> {
        let path = deployment_path(project, id);
        let deployment = self.get(&path).await?;
        let state = deployment.get("state").cloned();
        if state != *last {
            if self.json {
                output::json(&deployment);
            } else {
                note(format_args!("{id}: {}", shown(&deployment, "state")));
            }
            *last = state;
        }
        Ok(deployment)
    }

    /// prints one line of a followed log; the exit, when the line is one
    fn consume(&self, line: &[u8]) -> Result<Option<Exit>> {
        if trim(&String::from_utf8_lossy(line)).is_empty() {
            return Ok(None);
        }
        let event: Value = read(line).map_err(|error| {
            Error::failed(format!(
                "the deployment's log has a line that is not JSON ({error})"
            ))
        })?;
        let stream = match event["type"].as_str() {
            Some("stdout") => Some(Stream::Stdout),
            Some("stderr") => Some(Stream::Stderr),
            _ => None,
        };
        if self.json {
            output::json(&event);
        } else if let Some(stream) = stream {
            let data = event["data"].as_str().unwrap_or_default();
            write_out(stream, lossy(data).as_bytes());
        }
        Ok((event["type"] == "exit").then_some(Exit(event)))
    }
}

fn deployment_path(project: &str, id: &str) -> String {
    format!("/{}/deployments/{}", encode(project), encode(id))
}

pub fn cut_off(error: reqwest::Error) -> Error {
    let detail = detail(&error);
    Error::failed(format!("projects: the answer could not be read ({detail})"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_github_remote_names_its_repository() {
        for (remote, repo) in [
            ("https://github.com/OWNER/REPO.git", "OWNER/REPO"),
            ("https://user@GitHub.com:443/owner/repo/", "owner/repo"),
            ("ssh://git@github.com/owner/repo.GIT", "owner/repo"),
            ("GIT@github.com:owner/repo.git/", "owner/repo"),
            ("git@github.com:owner/.git", ""),
            ("https://github.com/owner/repo?", "owner/repo"),
            ("https://github.com/owner/repo?a=b", ""),
            ("https://github.com/owner/repo#readme", ""),
            ("https://github.com/owner/repo/tree", ""),
            ("https://github.com/owner/r%20o", ""),
            ("http://github.com/owner/repo", ""),
            ("https://example.com/owner/repo", ""),
            ("git@github.com:owner/repo/tree", ""),
            ("git@github.com:owner", ""),
            ("é", ""),
            ("", ""),
        ] {
            let found = github_repository(remote);
            assert_eq!(found.as_deref().unwrap_or_default(), repo, "{remote}");
        }
    }
}
