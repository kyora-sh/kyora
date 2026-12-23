/// what `kyora <group> …` runs
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Group {
    Help,
    Version,
    Vms,
    Account,
    Deploys,
    Support,
    Top,
    Pages,
    Mcp,
    Sessions,
    Images,
    Switch,
    Update,
    UpdateCheck,
}

pub struct Spelling {
    pub name: &'static str,
    pub group: Group,
    /// said on stderr when this spelling is used: how a renamed group keeps its old name for a while
    pub deprecated: Option<&'static str>,
}

const fn spelling(name: &'static str, group: Group) -> Spelling {
    Spelling {
        name,
        group,
        deprecated: None,
    }
}

/// Every spelling of every group. The first one of a group is its name: usage hints and help headers print it.
const SPELLINGS: &[Spelling] = &[
    spelling("vm", Group::Vms),
    Spelling {
        name: "vms",
        group: Group::Vms,
        deprecated: Some(
            "kyora vms is deprecated and will be removed in a later version; use kyora vm",
        ),
    },
    spelling("login", Group::Account),
    spelling("logout", Group::Account),
    spelling("whoami", Group::Account),
    spelling("org", Group::Account),
    spelling("projects", Group::Deploys),
    spelling("link", Group::Deploys),
    spelling("deploy", Group::Deploys),
    spelling("deployments", Group::Deploys),
    spelling("support", Group::Support),
    spelling("top", Group::Top),
    spelling("publish", Group::Pages),
    spelling("pages", Group::Pages),
    spelling("mcp", Group::Mcp),
    spelling("session", Group::Sessions),
    spelling("detach", Group::Sessions),
    spelling("back", Group::Sessions),
    spelling("image", Group::Images),
    spelling("images", Group::Images),
    spelling("switch", Group::Switch),
    spelling("update", Group::Update),
    spelling(crate::core::update::CHECK, Group::UpdateCheck),
    spelling("help", Group::Help),
    spelling("--help", Group::Help),
    spelling("-h", Group::Help),
    spelling("", Group::Help),
    spelling("--version", Group::Version),
    spelling("-v", Group::Version),
];

/// programs that are one group under a name of their own: `kyora-vms <args…>` is `kyora vm <args…>`
const PROGRAMS: &[(&str, Group)] = &[("kyora-vms", Group::Vms)];

pub fn find(name: &str) -> Option<&'static Spelling> {
    SPELLINGS.iter().find(|spelling| spelling.name == name)
}

pub fn program(name: &str) -> Option<(&'static str, Group)> {
    PROGRAMS
        .iter()
        .copied()
        .find(|(program, _)| *program == name)
}

impl Group {
    pub fn name(self) -> &'static str {
        SPELLINGS
            .iter()
            .find(|spelling| spelling.group == self)
            .map_or("", |spelling| spelling.name)
    }

    /// as a person types it: `kyora vm`
    pub fn command(self) -> String {
        format!("kyora {}", self.name())
    }
}
