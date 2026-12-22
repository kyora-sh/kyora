use crate::types::{Identity, ProviderId};

/// what the id of a unified login, or of a reference to one, starts with
const REFERENCE_PREFIX: &str = "agy:unified:";

fn unified(identity: &Identity) -> bool {
    identity
        .id()
        .is_some_and(|id| id.starts_with(REFERENCE_PREFIX))
}

/// a slot that names an account agy keeps the login of itself, and holds none
pub fn is_reference(provider: ProviderId, identity: &Identity) -> bool {
    provider == ProviderId::Agy && identity.account().is_none() && unified(identity)
}

/// agy's older and unified logins are never each other's slot, even when they share an account or a refresh token
pub fn same_form(a: &Identity, b: &Identity) -> bool {
    unified(a) == unified(b)
}
