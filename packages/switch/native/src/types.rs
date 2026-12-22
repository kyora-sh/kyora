use crate::env;
use crate::json::{self, Object, Value};
use regex_lite::Regex;
use std::collections::BTreeMap;
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProviderId {
    Claude,
    Codex,
    Opencode,
    Muse,
    Grok,
    Agy,
}

impl ProviderId {
    pub const ALL: [Self; 6] = [
        Self::Claude,
        Self::Codex,
        Self::Opencode,
        Self::Muse,
        Self::Grok,
        Self::Agy,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Opencode => "opencode",
            Self::Muse => "muse",
            Self::Grok => "grok",
            Self::Agy => "agy",
        }
    }

    pub fn of(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|id| id.name() == name)
    }
}

/// what private mode prints in place of an account's email and org
pub const MASK: &str = "•••";

/// who a login is: `account`, `name` (a display name when there is no account), `id` (a stable id,
/// never shown), `org` and `plan`, beside whatever another version stored
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Identity(pub Object);

impl Identity {
    pub fn new<const N: usize>(fields: [(&str, Option<String>); N]) -> Self {
        Self(json::object(
            fields.map(|(key, value)| (key, value.map(Value::from))),
        ))
    }

    fn field(&self, name: &str) -> Option<&str> {
        self.0.get(name)?.as_str()
    }

    pub fn account(&self) -> Option<&str> {
        self.field("account")
    }

    pub fn name(&self) -> Option<&str> {
        self.field("name")
    }

    pub fn id(&self) -> Option<&str> {
        self.field("id")
    }

    pub fn org(&self) -> Option<&str> {
        self.field("org")
    }

    pub fn plan(&self) -> Option<&str> {
        self.field("plan")
    }

    /// what a login is matched to a slot by, after its grant
    pub fn key(&self) -> Option<&str> {
        self.id().or(self.account())
    }

    pub fn describe(&self) -> String {
        let filled =
            |value: Option<&str>| value.filter(|value| !value.is_empty()).map(str::to_owned);
        let first = if env::private() {
            MASK
        } else {
            self.account().or(self.name()).unwrap_or("unknown account")
        };
        let org = filled(self.org()).filter(|_| !env::private());
        let parts: Vec<String> = [Some(first.to_owned()), org, filled(self.plan())]
            .into_iter()
            .flatten()
            .collect();
        parts.join(" · ")
    }

    /// an identity as --json shows it
    pub fn shown(&self) -> Self {
        if !env::private() {
            return self.clone();
        }
        let plan = self.plan().filter(|plan| !plan.is_empty());
        Self::new([
            ("account", Some(MASK.into())),
            ("plan", plan.map(str::to_owned)),
        ])
    }
}

/// a login as its CLI stores it: every file by its name in the slot
#[derive(Clone, Debug, PartialEq)]
pub struct Snapshot {
    pub provider: ProviderId,
    pub identity: Identity,
    pub files: BTreeMap<String, String>,
    pub captured_at: f64,
}

impl Snapshot {
    pub fn new<const N: usize>(
        provider: ProviderId,
        identity: Identity,
        files: [(&str, String); N],
    ) -> Self {
        Self {
            provider,
            identity,
            files: files.map(|(name, text)| (name.to_owned(), text)).into(),
            captured_at: env::now(),
        }
    }

    pub fn file(&self, name: &str) -> Option<&str> {
        self.files.get(name).map(String::as_str)
    }

    /// a file's JSON, when it is there and is an object
    pub fn document(&self, name: &str) -> Option<Object> {
        json::parse_object(self.file(name)?)
    }

    pub fn with_file(&self, name: &str, text: String) -> Self {
        let mut next = self.clone();
        next.files.insert(name.into(), text);
        next
    }
}

static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"[^\s@"'<>(),;]+@[^\s@"'<>(),;]+\.[A-Za-z]{2,}"#).expect("a valid pattern")
});
static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
        .expect("a valid pattern")
});

/// free text in private mode: without the account's email and org, and without anything shaped like
/// an email or an account id
pub fn scrub_for(text: &str, identity: Option<&Identity>) -> String {
    if !env::private() {
        return text.into();
    }
    let mut out = text.to_owned();
    if let Some(identity) = identity {
        for value in [identity.account(), identity.name(), identity.org()] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                out = out.replace(value, MASK);
            }
        }
    }
    let out = EMAIL.replace_all(&out, MASK);
    UUID.replace_all(&out, MASK).into_owned()
}

pub fn scrub(text: &str) -> String {
    scrub_for(text, None)
}
