use crate::env;
use crate::error::Result;
use crate::fsx;
use crate::json::{self, Value};
use crate::renewal::{REFRESH_TOKEN_SPENT, duration};
use crate::store::root;
use crate::types::ProviderId;
use std::path::PathBuf;

/// how long `refresh` leaves a grant alone after its renewal failed
const BACKOFF_MS: f64 = 3_600_000.0;

/// a failed renewal of one grant: when, and why in words that never carry a secret
#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub at: f64,
    pub reason: String,
}

/// failed renewals by their grant's fingerprint, in the order they were first recorded
#[derive(Default)]
pub struct Failures(Vec<(String, Failure)>);

impl Failures {
    pub fn get(&self, grant: &str) -> Option<&Failure> {
        let found = self.0.iter().find(|(known, _)| known == grant)?;
        Some(&found.1)
    }
}

fn path_of(provider: ProviderId) -> PathBuf {
    env::join(root(), provider.name()).join(".renewal-failures.json")
}

pub fn read_failures(provider: ProviderId) -> Failures {
    let data = fsx::read_json(&path_of(provider)).ok().flatten();
    let entries = data.unwrap_or_default().into_iter();
    let known = entries.filter_map(|(grant, entry)| {
        let at = entry.get("at")?.as_f64()?;
        let reason = entry.get("reason")?.as_str()?.to_owned();
        Some((grant, Failure { at, reason }))
    });
    Failures(known.collect())
}

/// why `refresh` leaves this grant alone now: one whose refresh token was refused stays refused until the
/// slot is saved again, any other failure is retried after an hour, or at once by a refresh of this
/// provider alone (`explicit`)
pub fn held_back(provider: ProviderId, grant: Option<&str>, explicit: bool) -> Option<String> {
    let failures = read_failures(provider);
    let failure = failures.get(grant?)?;
    if failure.reason == REFRESH_TOKEN_SPENT {
        return Some(failure.reason.clone());
    }
    let age = env::now() - failure.at;
    if explicit || !(0.0..BACKOFF_MS).contains(&age) {
        return None;
    }
    Some(format!(
        "{} ({} ago; retried after an hour, or now by `{} {} refresh`)",
        failure.reason,
        duration(age),
        env::program(),
        provider.name()
    ))
}

/// records how a renewal of `grant` went: a failure keeps it held back, None clears it
pub fn record_renewal(
    provider: ProviderId,
    grant: Option<&str>,
    failure: Option<&str>,
) -> Result<()> {
    let Some(grant) = grant else {
        return Ok(());
    };
    let Failures(mut failures) = read_failures(provider);
    let known = failures.iter().position(|(other, _)| other == grant);
    match (failure, known) {
        (None, None) => return Ok(()),
        (None, Some(at)) => {
            failures.remove(at);
        }
        (Some(reason), known) => {
            let entry = Failure {
                at: env::now(),
                reason: reason.into(),
            };
            match known {
                Some(at) => failures[at].1 = entry,
                None => failures.push((grant.into(), entry)),
            }
        }
    }
    if failures.is_empty() {
        return fsx::remove_file(&path_of(provider));
    }
    let data: json::Object = failures
        .into_iter()
        .map(|(grant, Failure { at, reason })| (grant, json::json!({ "at": at, "reason": reason })))
        .collect();
    fsx::write_atomic(
        &path_of(provider),
        &format!("{}\n", json::pretty(&Value::Object(data))),
        Some(fsx::PRIVATE_FILE),
    )
}
