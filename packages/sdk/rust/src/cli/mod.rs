//! What the kyora CLI calls beyond the published API. Behind the `cli` feature; it may change in
//! any release. `Client::call` takes these operations by id too, for the answer as it came.

mod fleet;
mod login;
mod projects;
mod sessions;

pub use fleet::*;
pub use login::*;
pub use projects::*;
pub use sessions::*;

use crate::{
    CallOptions,
    http::{BodyKind, Operation},
};
use std::time::Duration;

/// for calls that wait on a sandbox or on the broker
const PATIENT: Duration = Duration::from_secs(120);

fn patient(mut call: CallOptions) -> CallOptions {
    call.timeout.get_or_insert(PATIENT);
    call
}

const fn op(id: &'static str, method: &'static str, path: &'static str) -> Operation {
    Operation {
        id,
        method,
        path,
        keyed: false,
        input: BodyKind::Json,
        content_types: &["application/json"],
        output: BodyKind::Json,
    }
}

const fn binary(id: &'static str, method: &'static str, path: &'static str) -> Operation {
    Operation {
        output: BodyKind::Binary,
        ..op(id, method, path)
    }
}

pub(crate) static OPERATIONS: &[Operation] = &[
    op("startDeviceLogin", "POST", "/v1/auth/device"),
    op("pollDeviceLogin", "POST", "/v1/auth/device/token"),
    op("listOrgs", "GET", "/v1/orgs"),
    op("issueOrgToken", "POST", "/v1/orgs/{org}/tokens"),
    op("listTickets", "GET", "/v1/support/tickets"),
    op("createTicket", "POST", "/v1/support/tickets"),
    op("getTicket", "GET", "/v1/support/tickets/{id}"),
    op("replyToTicket", "POST", "/v1/support/tickets/{id}/messages"),
    op("listNodes", "GET", "/v1/nodes"),
    op("buildFleetImage", "POST", "/v1/images/build"),
    op("openDesktop", "POST", "/v1/sandboxes/{id}/desktop"),
    op("endDesktop", "DELETE", "/v1/sandboxes/{id}/desktop"),
    op("listProjects", "GET", "/v1/projects"),
    op("createProject", "POST", "/v1/projects"),
    op("getProject", "GET", "/v1/projects/{id}"),
    op("deleteProject", "DELETE", "/v1/projects/{id}"),
    op(
        "listDeployments",
        "GET",
        "/v1/projects/{project}/deployments",
    ),
    op(
        "createDeployment",
        "POST",
        "/v1/projects/{project}/deployments",
    ),
    op(
        "getDeployment",
        "GET",
        "/v1/projects/{project}/deployments/{id}",
    ),
    binary(
        "getDeploymentLogs",
        "GET",
        "/v1/projects/{project}/deployments/{id}/logs",
    ),
    op("listSessions", "GET", "/v1/sessions"),
    op("createSession", "POST", "/v1/sessions"),
    op("getSession", "GET", "/v1/sessions/{id}"),
    op("updateSession", "PATCH", "/v1/sessions/{id}"),
    op("endSession", "POST", "/v1/sessions/{id}/end"),
    binary("getCheckpoint", "GET", "/v1/sessions/{id}/checkpoint"),
    op("listCredentials", "GET", "/v1/credentials"),
    op("putCredential", "PUT", "/v1/credentials/{provider}/{name}"),
    op(
        "deleteCredential",
        "DELETE",
        "/v1/credentials/{provider}/{name}",
    ),
    op(
        "returnCredential",
        "POST",
        "/v1/credentials/{provider}/{name}/return",
    ),
];
