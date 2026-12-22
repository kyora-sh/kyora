use super::patient;
use crate::{ByteStream, CallOptions, Client, Input, Result, RetryOptions};
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Debug)]
pub struct Sessions<'a>(&'a Client);
#[derive(Debug)]
pub struct Credentials<'a>(&'a Client);

impl Client {
    pub fn sessions(&self) -> Sessions<'_> {
        Sessions(self)
    }
    pub fn credentials(&self) -> Credentials<'_> {
        Credentials(self)
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    pub name: String,
    pub agent: String,
    pub agent_session: String,
    pub repo: String,
    pub branch: String,
    pub base: String,
    pub ttl_seconds: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_children: Option<u64>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub name: String,
    pub agent: String,
    pub agent_session: String,
    pub repo: String,
    pub branch: String,
    pub base: String,
    pub sandbox_id: Option<String>,
    pub exec_id: Option<String>,
    /// cloud or local
    pub driver: String,
    /// starting, running, stopped or ended
    pub state: String,
    /// the credential slot its model calls use now
    pub slot: Option<String>,
    pub last_checkpoint: Option<Checkpoint>,
    pub children: Vec<String>,
    pub max_children: u64,
    pub ttl_seconds: u64,
    /// when its token stops working at the latest
    pub expires_at: Option<String>,
    pub created_at: String,
    pub ended_at: Option<String>,
    pub end_reason: Option<String>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Checkpoint {
    pub commit: Option<String>,
    pub at: String,
    pub stored: bool,
}

#[non_exhaustive]
#[derive(Clone, Deserialize)]
pub struct SessionCreated {
    pub session: Session,
    /// shown once
    pub token: String,
    pub broker: Broker,
    /// where the session's sandbox reports to
    pub api: String,
    pub limits: SessionLimits,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Broker {
    pub anthropic: String,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLimits {
    pub max_ttl_seconds: u64,
    pub max_children: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exec_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct SessionEnded {
    pub session: Session,
    pub destroyed: Vec<String>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub provider: String,
    pub name: String,
    pub kind: String,
    pub fingerprint: String,
    #[serde(default)]
    pub identity: Identity,
    pub version: u64,
    /// the broker may refresh and use it; false once handed back
    pub cloud_owned: bool,
    /// ok, cooling or revoked
    pub state: String,
    pub cooldown_until: Option<String>,
    pub last_error: Option<String>,
    pub uploaded_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
pub struct Identity {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PutCredentialRequest {
    pub kind: String,
    pub credential: String,
    pub fingerprint: String,
    pub identity: Identity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<u64>,
    /// over a login the broker owns: the version put there from here
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expect_version: Option<u64>,
    /// over a login the broker owns, whatever it did with it
    #[serde(skip_serializing_if = "Option::is_none")]
    pub force: Option<bool>,
}

#[non_exhaustive]
#[derive(Clone, Deserialize)]
pub struct CredentialReturned {
    pub credential: Credential,
    /// the login itself, as the broker last refreshed it
    pub value: String,
}

redacted_debug!(SessionCreated, PutCredentialRequest, CredentialReturned);

impl Sessions<'_> {
    pub async fn create(
        &self,
        request: CreateSessionRequest,
        call: CallOptions,
    ) -> Result<SessionCreated> {
        let input = Input::default().json(request)?;
        self.0.json("createSession", input, patient(call)).await
    }
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Session>> {
        #[derive(Deserialize)]
        struct List {
            sessions: Vec<Session>,
        }
        let input = Input::default();
        let list: List = self.0.json("listSessions", input, patient(call)).await?;
        Ok(list.sessions)
    }
    pub async fn get(&self, id: &str, call: CallOptions) -> Result<Session> {
        let input = Input::id(id);
        self.0.json("getSession", input, patient(call)).await
    }
    pub async fn update(
        &self,
        id: &str,
        change: UpdateSessionRequest,
        call: CallOptions,
    ) -> Result<Session> {
        let input = Input::id(id).json(change)?;
        self.0.json("updateSession", input, patient(call)).await
    }
    /// Its token stops working, its children go, and with `destroy` its sandbox.
    pub async fn end(
        &self,
        id: &str,
        destroy: bool,
        reason: &str,
        call: CallOptions,
    ) -> Result<SessionEnded> {
        let input = Input::id(id).json(json!({"destroy": destroy, "reason": reason}))?;
        self.0.json("endSession", input, patient(call)).await
    }
    /// the last checkpoint the session's sandbox reported, as the tar it sent
    pub async fn checkpoint(&self, id: &str, call: CallOptions) -> Result<ByteStream> {
        let (_, _, body) = self.0.stream("getCheckpoint", Input::id(id), call).await?;
        Ok(body)
    }
}

fn slot(provider: &str, name: &str) -> Input {
    Input::default()
        .path("provider", provider)
        .path("name", name)
}

impl Credentials<'_> {
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Credential>> {
        #[derive(Deserialize)]
        struct List {
            credentials: Vec<Credential>,
        }
        let input = Input::default();
        let list: List = self.0.json("listCredentials", input, patient(call)).await?;
        Ok(list.credentials)
    }
    /// Sent once: what broke off may have been stored, and `expect_version` is then out of date.
    pub async fn put(
        &self,
        provider: &str,
        name: &str,
        request: PutCredentialRequest,
        mut call: CallOptions,
    ) -> Result<Credential> {
        call.retry = Some(RetryOptions::DISABLED);
        let input = slot(provider, name).json(request)?;
        self.0.json("putCredential", input, patient(call)).await
    }
    pub async fn delete(&self, provider: &str, name: &str, call: CallOptions) -> Result<()> {
        let input = slot(provider, name);
        self.0.void("deleteCredential", input, patient(call)).await
    }
    /// takes the login back: the broker stops using it
    pub async fn take_back(
        &self,
        provider: &str,
        name: &str,
        call: CallOptions,
    ) -> Result<CredentialReturned> {
        let input = slot(provider, name);
        self.0.json("returnCredential", input, patient(call)).await
    }
}
