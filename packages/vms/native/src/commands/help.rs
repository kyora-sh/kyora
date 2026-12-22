use super::groups::Group;
use crate::core::output::{self, Result};

pub fn kyora() -> Result<i32> {
    output::print(include_str!("help/kyora.txt"));
    Ok(0)
}

pub fn vms() -> Result<i32> {
    output::print(format_args!(
        "{}: {}",
        Group::Vms.command(),
        include_str!("help/vms.txt")
    ));
    Ok(0)
}

pub fn version() -> Result<i32> {
    output::println(env!("CARGO_PKG_VERSION"));
    Ok(0)
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_version_is_the_npm_packages() {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../../cli/package.json")).unwrap();
        assert_eq!(
            manifest["version"],
            env!("CARGO_PKG_VERSION"),
            "run bun .github/scripts/release.ts sdk-version-sync"
        );
    }
}
