use crate::{ByteStream, CallOptions, Client, Input, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug)]
pub struct Projects<'a>(&'a Client);

impl Client {
    pub fn projects(&self) -> Projects<'_> {
        Projects(self)
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectRequest {
    /// owner/name
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub production_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub repo_full_name: String,
    pub production_branch: String,
    pub region: Option<String>,
    pub url: String,
    pub live_deployment: Option<String>,
    pub created_at: f64,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct CreateDeploymentRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
}

#[non_exhaustive]
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deployment {
    pub id: String,
    pub environment: String,
    pub sha: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub trigger: String,
    /// queued, building, starting, live, failed, canceled or retired
    pub state: String,
    pub sequence: u64,
    pub error: Option<DeploymentError>,
    pub created_at: f64,
    pub updated_at: f64,
    pub finished_at: Option<f64>,
    /// these are only there when one deployment is asked for
    pub url: Option<String>,
    #[serde(default)]
    pub events: Vec<DeploymentEvent>,
    pub logs_ready: Option<bool>,
    pub log_tail: Option<String>,
}
redacted_debug!(Deployment);

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DeploymentError {
    pub code: String,
    pub message: String,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DeploymentEvent {
    pub at: f64,
    pub kind: String,
    pub detail: Option<String>,
}

impl Projects<'_> {
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Project>> {
        #[derive(Deserialize)]
        struct List {
            projects: Vec<Project>,
        }
        let list: List = self.0.json("listProjects", Input::default(), call).await?;
        Ok(list.projects)
    }
    pub async fn create(
        &self,
        request: CreateProjectRequest,
        call: CallOptions,
    ) -> Result<Project> {
        let input = Input::default().json(request)?;
        self.0.json("createProject", input, call).await
    }
    pub async fn get(&self, id: &str, call: CallOptions) -> Result<Project> {
        self.0.json("getProject", Input::id(id), call).await
    }
    pub async fn delete(&self, id: &str, call: CallOptions) -> Result<Value> {
        self.0.json("deleteProject", Input::id(id), call).await
    }

    pub async fn deploy(
        &self,
        project: &str,
        request: CreateDeploymentRequest,
        call: CallOptions,
    ) -> Result<Deployment> {
        let input = Input::default().path("project", project).json(request)?;
        self.0.json("createDeployment", input, call).await
    }
    pub async fn deployments(&self, project: &str, call: CallOptions) -> Result<Vec<Deployment>> {
        #[derive(Deserialize)]
        struct List {
            deployments: Vec<Deployment>,
        }
        let input = Input::default().path("project", project);
        let list: List = self.0.json("listDeployments", input, call).await?;
        Ok(list.deployments)
    }
    pub async fn deployment(
        &self,
        project: &str,
        id: &str,
        call: CallOptions,
    ) -> Result<Deployment> {
        let input = Input::id(id).path("project", project);
        self.0.json("getDeployment", input, call).await
    }

    /// The log as text. With `follow` it is a line of JSON per event that goes on until the
    /// deployment is done, and it has no timeout of its own.
    pub async fn logs(
        &self,
        project: &str,
        id: &str,
        follow: bool,
        mut call: CallOptions,
    ) -> Result<ByteStream> {
        if !follow {
            call.timeout.get_or_insert(self.0.config.timeout);
        }
        let input = Input::id(id)
            .path("project", project)
            .query("follow", follow.then_some("1"));
        let (_, _, body) = self.0.stream("getDeploymentLogs", input, call).await?;
        Ok(body)
    }
}
