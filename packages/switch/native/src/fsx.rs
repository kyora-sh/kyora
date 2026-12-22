use crate::env;
use crate::error::{Error, Result};
use crate::json::{self, Object};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

pub const PRIVATE_FILE: u32 = 0o600;

/// a regular file's text, or None when there is none
pub fn read_text(path: &Path) -> Result<Option<String>> {
    if !fs::metadata(path).is_ok_and(|info| info.is_file()) {
        return Ok(None);
    }
    let bytes = fs::read(path).map_err(|error| Error::io(&error, "open", path))?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// a JSON file's object; a value of another kind counts as none
pub fn read_json(path: &Path) -> Result<Option<Object>> {
    let Some(text) = read_text(path)? else {
        return Ok(None);
    };
    match json::parse(&text) {
        None => Err(not_json(path)),
        Some(_) => Ok(json::parse_object(&text)),
    }
}

/// a path beside another: the same name with an ending
pub fn beside(path: &Path, ending: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(ending);
    name.into()
}

/// a resolved path without the `\\?\` that Windows puts before it, as Node has it
pub fn plain_path(real: PathBuf) -> PathBuf {
    let Some(path) = real.to_str().and_then(|path| path.strip_prefix(r"\\?\")) else {
        return real;
    };
    match path.strip_prefix(r"UNC\") {
        Some(share) => format!(r"\\{share}").into(),
        None => path.into(),
    }
}

pub fn not_json(path: &Path) -> Error {
    Error::new(format!("{} is not valid JSON", path.display()))
}

pub fn make_dir(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(path)
        .map_err(|error| Error::io(&error, "mkdir", path))
}

/// options for a file only its owner can read
#[cfg(unix)]
pub fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, PRIVATE_FILE);
    options
}

#[cfg(not(unix))]
pub fn private_options() -> OpenOptions {
    OpenOptions::new()
}

#[cfg(unix)]
fn copy_mode(temp: &Path, path: &Path, mode: Option<u32>) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let existing = || Some(fs::metadata(path).ok()?.permissions().mode() & 0o777);
    let mode = mode.or_else(existing).unwrap_or(PRIVATE_FILE);
    fs::set_permissions(temp, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn copy_mode(_temp: &Path, _path: &Path, _mode: Option<u32>) -> std::io::Result<()> {
    Ok(())
}

/// keeps a file to its owner alone
pub fn private(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::Permissions::from_mode(PRIVATE_FILE);
        fs::set_permissions(path, mode).map_err(|error| Error::io(&error, "chmod", path))?;
    }
    let _ = path;
    Ok(())
}

/// opens a regular file to read: never waits on a FIFO and never follows a link
pub fn open_regular(path: &Path) -> Result<File> {
    let file = open_unlinked(OpenOptions::new().read(true), path)?;
    if file.metadata().is_ok_and(|info| info.is_file()) {
        return Ok(file);
    }
    Err(Error::coded("ENOTREG", "not a regular file"))
}

/// opens a file, but neither waits on a FIFO nor follows a link
pub fn open_unlinked(options: &mut OpenOptions, path: &Path) -> Result<File> {
    #[cfg(unix)]
    {
        use nix::fcntl::OFlag;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlag::O_NONBLOCK | OFlag::O_NOFOLLOW).bits());
    }
    if cfg!(windows) && path.is_symlink() {
        return Err(Error::coded("ELOOP", "not a regular file"));
    }
    options
        .open(path)
        .map_err(|error| Error::io(&error, "open", path))
}

/// replaces a file in one step, so a running CLI never reads a half-written one; without a `mode` the
/// file keeps the one it has
pub fn write_atomic(path: &Path, contents: &str, mode: Option<u32>) -> Result<()> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        make_dir(parent)?;
    }
    let temp = beside(path, &format!(".kyora-switch.{}.tmp", env::uuid()));
    let mut file = private_options()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|error| Error::io(&error, "open", &temp))?;
    let replaced = file
        .write_all(contents.as_bytes())
        .map_err(|error| Error::io(&error, "write", &temp))
        .and_then(|()| {
            drop(file);
            copy_mode(&temp, path, mode).map_err(|error| Error::io(&error, "chmod", &temp))
        })
        .and_then(|()| fs::rename(&temp, path).map_err(|error| Error::rename(&error, &temp, path)));
    if replaced.is_err() {
        let _ = fs::remove_file(&temp);
    }
    replaced
}

/// deletes a file; one that is not there is no error
pub fn remove_file(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(Error::io(&error, "rm", path)),
        _ => Ok(()),
    }
}

/// deletes a directory and everything in it, or a file in its place; one that is not there is no error
pub fn remove_dir(path: &Path) -> Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == ErrorKind::NotADirectory => remove_file(path),
        Err(error) if error.kind() != ErrorKind::NotFound => Err(Error::io(&error, "rm", path)),
        _ => Ok(()),
    }
}

/// the names in a directory, sorted
pub fn names(path: &Path) -> Result<Vec<String>> {
    let entries = fs::read_dir(path).map_err(|error| Error::io(&error, "scandir", path))?;
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .collect();
    names.sort();
    Ok(names)
}

pub fn is_dir(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|info| info.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolved_paths_print_as_in_typescript() {
        for (real, plain) in [
            (r"\\?\C:\code\app", r"C:\code\app"),
            (r"\\?\UNC\server\share\app", r"\\server\share\app"),
            (r"C:\code", r"C:\code"),
            ("/code/app", "/code/app"),
        ] {
            assert_eq!(plain_path(real.into()), Path::new(plain));
        }
    }
}
