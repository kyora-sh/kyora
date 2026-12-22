use crate::{CallOptions, Client, Error, Input, Result, RetryOptions};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug)]
pub struct DeviceLogin(Client);
#[derive(Debug)]
pub struct Orgs<'a>(&'a Client);

impl Client {
    /// its calls carry no token
    pub fn device_login(&self) -> DeviceLogin {
        let mut client = self.clone();
        client.config.token = None;
        DeviceLogin(client)
    }
    pub fn orgs(&self) -> Orgs<'_> {
        Orgs(self)
    }
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct DeviceLoginRequest {
    /// the program that asks, as the approval page names it
    pub client: String,
    pub hostname: String,
    /// the token is to act as this org; whoever approves must be in it
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org: Option<String>,
}

#[non_exhaustive]
#[derive(Clone)]
pub struct DeviceStart {
    pub device_code: String,
    pub user_code: String,
    pub verify_url: String,
    /// seconds between polls
    pub interval: f64,
    /// seconds until the code is void
    pub expires_in: f64,
}

#[non_exhaustive]
#[derive(Clone, Debug, PartialEq)]
pub enum DevicePoll {
    Pending,
    SlowDown,
    Approved(DeviceGrant),
    Denied { message: String },
    Expired { message: String },
}

#[non_exhaustive]
#[derive(Clone, PartialEq)]
pub struct DeviceGrant {
    pub token: String,
    pub login: Option<String>,
    pub expires_at: Option<String>,
    pub org: Option<OrgRef>,
    pub actor: Option<String>,
}

answers! {
    #[derive(Debug, PartialEq)]
    pub struct OrgRef {
        pub id: String,
        pub login: String,
    }

    #[derive(Debug)]
    pub struct Org {
        pub id: String,
        pub login: String,
        pub name: Option<String>,
        pub role: Option<String>,
        pub vms_access: bool,
    }

    pub struct OrgToken {
        pub token: String,
        pub org: OrgRef,
        pub actor: String,
        pub expires_at: Option<String>,
    }
}

redacted_debug!(DeviceStart, DeviceGrant, OrgToken);

impl DeviceLogin {
    pub async fn start(
        &self,
        request: DeviceLoginRequest,
        call: CallOptions,
    ) -> Result<DeviceStart> {
        const OP: &str = "startDeviceLogin";
        let input = Input::default().json(request)?;
        let answer: Value = self.0.json(OP, input, call).await?;
        DeviceStart::read(&answer).ok_or_else(|| Error::bad(OP, 200))
    }

    /// Asks once. The caller waits between polls, so nothing is retried in here.
    pub async fn poll(&self, device_code: &str, mut call: CallOptions) -> Result<DevicePoll> {
        const OP: &str = "pollDeviceLogin";
        call.retry = Some(RetryOptions::DISABLED);
        let input = Input::default().json(json!({"deviceCode": device_code}))?;
        let answer: Value = match self.0.json(OP, input, call).await {
            Ok(answer) => answer,
            Err(error) => return waiting(error),
        };
        if answer["error"] == "slow_down" {
            let text = answer.to_string();
            let error = Error::response(&self.0, OP, 200, None, text.as_bytes());
            return match error.refused {
                true => Err(error),
                false => Ok(DevicePoll::SlowDown),
            };
        }
        let grant = DeviceGrant::read(&answer).ok_or_else(|| Error::bad(OP, 200))?;
        Ok(DevicePoll::Approved(grant))
    }
}

impl DeviceStart {
    fn read(answer: &Value) -> Option<Self> {
        let text = |name| answer[name].as_str().map(str::to_owned);
        Some(Self {
            device_code: text("deviceCode")?,
            user_code: text("userCode")?,
            verify_url: text("verifyUrl")?,
            interval: answer["interval"].as_f64().unwrap_or(5.0),
            expires_in: answer["expiresIn"].as_f64().unwrap_or(600.0),
        })
    }
}

impl DeviceGrant {
    /// Only the token has to be there: a login does not fail over the rest.
    fn read(answer: &Value) -> Option<Self> {
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let org = &answer["org"];
        let org = text(&org["id"]).zip(text(&org["login"]));
        Some(Self {
            token: text(&answer["token"]).filter(|token| !token.is_empty())?,
            login: text(&answer["login"]),
            expires_at: text(&answer["expiresAt"]),
            org: org.map(|(id, login)| OrgRef { id, login }),
            actor: text(&answer["actor"]),
        })
    }
}

fn waiting(error: Error) -> Result<DevicePoll> {
    let body = error.body().unwrap_or(&Value::Null);
    let slow = body["error"] == "slow_down";
    match error.status {
        410 if !slow => {
            let message = body["message"]
                .as_str()
                .unwrap_or("the login was not approved")
                .to_owned();
            Ok(if body["status"] == "denied" || body["error"] == "denied" {
                DevicePoll::Denied { message }
            } else {
                DevicePoll::Expired { message }
            })
        }
        410 | 428 | 429 if error.refused => Err(error),
        410 | 429 => Ok(DevicePoll::SlowDown),
        428 => Ok(DevicePoll::Pending),
        _ => Err(error),
    }
}

impl Orgs<'_> {
    /// the orgs of the person behind the token
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Org>> {
        #[derive(Deserialize)]
        struct List {
            #[serde(default, deserialize_with = "crate::answers::loose")]
            orgs: Vec<Org>,
        }
        let list: List = self.0.json("listOrgs", Input::default(), call).await?;
        Ok(list.orgs)
    }

    /// a token that acts as the org, for the person behind this one
    pub async fn token(&self, org: &str, name: &str, call: CallOptions) -> Result<OrgToken> {
        let input = Input::default()
            .path("org", org)
            .json(json!({"name": name}))?;
        self.0.json("issueOrgToken", input, call).await
    }
}
