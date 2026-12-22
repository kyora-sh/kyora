use std::path::Path;

use super::paths;
use crate::core::output::Result;

/// a directory of this command's own, only this user's to read (a login may pass through), gone when it is dropped
pub struct TempDir(tempfile::TempDir);

impl TempDir {
    pub fn new(prefix: &str) -> Result<Self> {
        let mut builder = tempfile::Builder::new();
        builder.prefix(prefix);
        #[cfg(unix)]
        builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
        Ok(Self(builder.tempdir()?))
    }

    pub fn path(&self) -> &Path {
        self.0.path()
    }

    pub fn join(&self, rel: &str) -> String {
        paths::join(&self.path().to_string_lossy(), rel)
    }
}
