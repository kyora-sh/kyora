use super::Provider;
use crate::env;
use crate::error::{Error, Result};
use crate::fsx::{self, PRIVATE_FILE, read_text, write_atomic};
use crate::identity::{codex_identity, jwt_payload, record};
use crate::json::{self, text};
use crate::quota::{Quota, codex_credentials, codex_usage};
use crate::types::{ProviderId, Snapshot};
use std::path::PathBuf;

const AUTH: &str = "auth.json";

pub struct Codex;

pub fn codex_dir() -> PathBuf {
    match env::var("CODEX_HOME") {
        Some(dir) => PathBuf::from(dir),
        None => env::join(env::home(), ".codex"),
    }
}

fn auth_path() -> PathBuf {
    env::join(codex_dir(), AUTH)
}

impl Provider for Codex {
    fn id(&self) -> ProviderId {
        ProviderId::Codex
    }

    fn label(&self) -> &'static str {
        "Codex"
    }

    fn process_name(&self) -> &'static str {
        "codex"
    }

    fn login_hint(&self) -> &'static str {
        "run `codex login`"
    }

    fn locations(&self) -> Vec<String> {
        vec![auth_path().display().to_string()]
    }

    fn capture(&self) -> Result<Option<Snapshot>> {
        let path = auth_path();
        let Some(auth) = read_text(&path)? else {
            return Ok(None);
        };
        let parsed = json::parse(&auth).ok_or_else(|| fsx::not_json(&path))?;
        let identity = codex_identity(parsed.as_object());
        Ok(Some(Snapshot::new(self.id(), identity, [(AUTH, auth)])))
    }

    fn forget(&self, _outgoing: &Snapshot) -> Result<()> {
        fsx::remove_file(&auth_path())
    }

    fn restore(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>> {
        let auth = snapshot
            .file(AUTH)
            .ok_or_else(|| Error::new("slot has no Codex credentials"))?;
        write_atomic(&auth_path(), auth, Some(PRIVATE_FILE))?;
        Ok(None)
    }

    fn quota(&self, snapshot: &Snapshot, _slot: Option<&str>) -> Result<Quota> {
        let credentials = codex_credentials(snapshot.file(AUTH).unwrap_or_default());
        let usage = credentials.and_then(|(token, account)| codex_usage(&token, &account));
        Ok(usage.into())
    }

    fn expiry(&self, snapshot: &Snapshot) -> Option<f64> {
        let (token, _) = codex_credentials(snapshot.file(AUTH)?)?;
        Some(jwt_payload(&token)?.get("exp")?.as_f64()? * 1000.0)
    }

    /// in the order kyora session's fingerprint uses
    fn grant(&self, snapshot: &Snapshot) -> Option<String> {
        let auth = snapshot.document(AUTH)?;
        let refresh = || text(record(Some(&auth), "tokens")?.get("refresh_token"));
        text(auth.get("OPENAI_API_KEY"))
            .or_else(refresh)
            .map(str::to_owned)
    }
}
