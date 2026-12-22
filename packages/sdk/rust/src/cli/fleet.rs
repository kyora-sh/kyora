use super::patient;
use crate::{
    CallOptions, Client, Input, Result,
    http::{ResponseMode, read},
    wire::{ComputerRequest, ComputerResponse},
};
use bytes::Bytes;
use reqwest::header::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Debug)]
pub struct Support<'a>(&'a Client);
#[derive(Debug)]
pub struct Desktops<'a>(&'a Client);

/// a machine; members see its name, whether it is connected and what is free
#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub name: String,
    pub region: Option<String>,
    pub connected: bool,
    pub free: Option<Room>,
    pub capacity: Option<Room>,
    #[serde(default)]
    pub draining: bool,
    pub version: Option<String>,
    pub running: Option<u64>,
    pub last_seen_at: Option<String>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub vcpus: Option<f64>,
    pub allocated_vcpus: Option<f64>,
    pub cpu_limit: Option<f64>,
    pub max_memory_mb: Option<f64>,
    #[serde(default)]
    pub autoscale: bool,
    pub memory_mb: Option<f64>,
    pub disk_gb: Option<f64>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct MachineBuild {
    pub machine: String,
    pub accepted: bool,
    pub error: Option<Value>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    pub id: String,
    pub subject: String,
    pub category: String,
    pub status: String,
    pub created_at: String,
    #[serde(default)]
    pub messages: Vec<TicketMessage>,
    /// where the messages before these start
    pub next_message_before: Option<u64>,
}

#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketMessage {
    pub author_id: Option<String>,
    pub author_kind: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct CreateTicketRequest {
    pub subject: String,
    pub category: String,
    pub message: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopOptions {
    /// a link anyone who has it can open
    #[serde(skip_serializing_if = "Option::is_none")]
    pub share: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl_seconds: Option<u64>,
}

#[non_exhaustive]
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Desktop {
    pub url: String,
    pub login_url: Option<String>,
    pub expires_at: Option<String>,
    pub share: Option<DesktopShare>,
}

#[non_exhaustive]
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopShare {
    pub id: String,
    pub url: String,
    pub control: bool,
    pub expires_at: String,
}

redacted_debug!(Desktop, DesktopShare, Screenshot);

/// sizes in pixels; 0 when the server did not say
#[non_exhaustive]
#[derive(Clone)]
pub struct Screenshot {
    pub png: Bytes,
    pub width: u32,
    pub height: u32,
    pub screen_width: u32,
    pub screen_height: u32,
}

fn pixels(headers: &HeaderMap, name: &str) -> u32 {
    let value = headers.get(name).and_then(|value| value.to_str().ok());
    value.and_then(|text| text.parse().ok()).unwrap_or(0)
}

impl Client {
    pub fn support(&self) -> Support<'_> {
        Support(self)
    }
    pub fn desktops(&self) -> Desktops<'_> {
        Desktops(self)
    }

    pub async fn nodes(&self, call: CallOptions) -> Result<Vec<Node>> {
        #[derive(Deserialize)]
        struct List {
            #[serde(default)]
            nodes: Vec<Node>,
        }
        let list: List = self.json("listNodes", Input::default(), call).await?;
        Ok(list.nodes)
    }

    /// starts building a fleet image, on every machine unless one is named
    pub async fn build_fleet_image(
        &self,
        profile: &str,
        node: Option<&str>,
        call: CallOptions,
    ) -> Result<Vec<MachineBuild>> {
        #[derive(Deserialize)]
        struct List {
            builds: Vec<MachineBuild>,
        }
        let input = Input::default().json(match node {
            Some(node) => json!({"profile": profile, "node": node}),
            None => json!({"profile": profile, "all": true}),
        })?;
        let list: List = self.json("buildFleetImage", input, call).await?;
        Ok(list.builds)
    }

    /// one computer-use action in the sandbox's desktop
    pub async fn computer(
        &self,
        sandbox: &str,
        action: ComputerRequest,
        call: CallOptions,
    ) -> Result<ComputerResponse> {
        let input = Input::id(sandbox).json(action)?;
        self.json("computerAction", input, patient(call)).await
    }

    /// a screenshot or a zoom, as the PNG itself
    pub async fn screenshot(
        &self,
        sandbox: &str,
        action: ComputerRequest,
        call: CallOptions,
    ) -> Result<Screenshot> {
        const OP: &str = "computerAction";
        let mut input = Input::id(sandbox).json(action)?;
        input.headers = BTreeMap::from([("accept".into(), "image/png".into())]);
        let call = patient(call).bounded(None);
        self.request(
            OP,
            input,
            &call,
            ResponseMode::Standard,
            |response, _| async move {
                let headers = response.headers().clone();
                Ok(Screenshot {
                    png: read(OP, response).await?,
                    width: pixels(&headers, "x-kyora-image-width"),
                    height: pixels(&headers, "x-kyora-image-height"),
                    screen_width: pixels(&headers, "x-kyora-screen-width"),
                    screen_height: pixels(&headers, "x-kyora-screen-height"),
                })
            },
        )
        .await
    }
}

#[derive(Deserialize)]
struct OneTicket {
    ticket: Ticket,
}

impl Support<'_> {
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Ticket>> {
        #[derive(Deserialize)]
        struct List {
            tickets: Vec<Ticket>,
        }
        let list: List = self.0.json("listTickets", Input::default(), call).await?;
        Ok(list.tickets)
    }
    pub async fn create(&self, request: CreateTicketRequest, call: CallOptions) -> Result<Ticket> {
        let input = Input::default().json(request)?;
        let answer: OneTicket = self.0.json("createTicket", input, call).await?;
        Ok(answer.ticket)
    }
    /// `before`: the messages before this one, from `next_message_before`
    pub async fn get(&self, id: &str, before: Option<u64>, call: CallOptions) -> Result<Ticket> {
        let input = Input::id(id).query("before_message", before);
        let answer: OneTicket = self.0.json("getTicket", input, call).await?;
        Ok(answer.ticket)
    }
    pub async fn reply(&self, id: &str, message: &str, call: CallOptions) -> Result<Ticket> {
        let input = Input::id(id).json(json!({"message": message}))?;
        let answer: OneTicket = self.0.json("replyToTicket", input, call).await?;
        Ok(answer.ticket)
    }
}

impl Desktops<'_> {
    /// the sandbox's desktop link, made if there is none, with its viewer running
    pub async fn open(
        &self,
        sandbox: &str,
        options: DesktopOptions,
        call: CallOptions,
    ) -> Result<Desktop> {
        let input = Input::id(sandbox).json(options)?;
        self.0.json("openDesktop", input, patient(call)).await
    }
    pub async fn end(&self, sandbox: &str, call: CallOptions) -> Result<()> {
        let input = Input::id(sandbox);
        self.0.void("endDesktop", input, patient(call)).await
    }
}
