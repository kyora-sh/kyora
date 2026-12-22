use crate::commands::vms::transfer::{file_error, file_id, local, open_unlinked};
use crate::core::client::encode;
use crate::core::output::{Error, Result};
use crate::core::units::format_bytes;
use std::fs::{Metadata, symlink_metadata};
use std::io::{ErrorKind, Read};
use std::path::{MAIN_SEPARATOR, Path, PathBuf};
use std::sync::Arc;

/// what tells one file from another, as `file_id` gives it
type FileId = (u64, u64);

const MAX_FILES: usize = 2000;
const MAX_BYTES: u64 = 500 * 1000 * 1000;

/// never uploaded: a repository's history, credentials and the Finder's litter
const SKIP: [&str; 10] = [
    ".git",
    ".ds_store",
    ".aws",
    ".ssh",
    ".kyora",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".gnupg",
    ".kube",
];

pub fn is_private(name: &str) -> bool {
    let name = name.to_lowercase();
    SKIP.contains(&&*name) || name == ".env" || name.starts_with(".env.")
}

const HTML: &str = "text/html; charset=utf-8";

/// a file's content type by its extension; anything unknown is plain bytes
pub fn content_type(key: &str) -> &'static str {
    let name = key.rsplit('/').next().unwrap_or_default();
    let extension = name.rsplit_once('.').map(|(_, end)| end.to_lowercase());
    match extension.as_deref().unwrap_or_default() {
        "html" | "htm" => HTML,
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "xml" => "application/xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        _ => "application/octet-stream",
    }
}

/// the directory that is published, as it was when it was listed
struct Root {
    path: PathBuf,
    id: FileId,
}

#[derive(Clone)]
enum Source {
    Made(String),
    Disk {
        path: PathBuf,
        id: FileId,
        root: Option<Arc<Root>>,
    },
}

#[derive(Clone)]
pub struct PageFile {
    /// where it is served, with `/` between directories
    pub key: String,
    pub kind: &'static str,
    pub size: u64,
    source: Source,
}

fn escaped(text: &str) -> String {
    let mut escaped = String::new();
    for c in text.chars() {
        if matches!(c, '&' | '<' | '>' | '"' | '\'') {
            escaped += &format!("&#{};", u32::from(c));
        } else {
            escaped.push(c);
        }
    }
    escaped
}

/// an index.html that leads to the one file next to it
fn redirect(name: &str) -> PageFile {
    let href = escaped(&format!("./{}", encode(name)));
    let name = escaped(name);
    let html = format!(
        "<!doctype html>\n<meta charset=\"utf-8\">\n<meta http-equiv=\"refresh\" content=\"0; url={href}\">\n<title>{name}</title>\n<a href=\"{href}\">{name}</a>\n"
    );
    PageFile {
        key: "index.html".into(),
        kind: HTML,
        size: html.len() as u64,
        source: Source::Made(html),
    }
}

/// what a publish of `source` uploads: a directory's tree without symlinks, or one file and an index.html that leads to it
pub fn page_files(source: &str) -> Result<Vec<PageFile>> {
    let path = local(source)?;
    let mut parts = path.components();
    if parts.any(|part| is_private(&part.as_os_str().to_string_lossy())) {
        return Err(Error::failed(
            "local configuration and credential files are not published",
        ));
    }
    let stats = symlink_metadata(&path)
        .map_err(|_| Error::failed(format!("no such file or directory: {source}")))?;
    if stats.is_file() {
        return single_file(source, path, &stats);
    }
    if !stats.is_dir() {
        return Err(Error::failed(format!(
            "{source} is neither a file nor a directory"
        )));
    }
    let top = path.canonicalize().map_err(file_error("realpath", &path))?;
    let at_top = symlink_metadata(&top).map_err(file_error("lstat", &top))?;
    if file_id(&at_top) != file_id(&stats) {
        return Err(Error::failed(format!(
            "{source} changed while it was being listed"
        )));
    }
    let root = Root {
        path,
        id: file_id(&stats),
    };
    let mut walk = Walk {
        source,
        top,
        root: Arc::new(root),
        files: Vec::new(),
        bytes: 0,
    };
    walk.tree(walk.root.path.clone())?;
    let mut files = walk.files;
    if files.is_empty() {
        return Err(Error::failed(format!("{source} has no files to publish")));
    }
    files.sort_by(|a, b| a.key.encode_utf16().cmp(b.key.encode_utf16()));
    Ok(files)
}

fn too_large(source: &str) -> Error {
    Error::failed(format!(
        "{source} is over {}; a page takes at most that",
        format_bytes(MAX_BYTES)
    ))
}

fn single_file(source: &str, path: PathBuf, stats: &Metadata) -> Result<Vec<PageFile>> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let mut files = vec![PageFile {
        key: name.to_string(),
        kind: content_type(&name),
        size: stats.len(),
        source: Source::Disk {
            path: path.clone(),
            id: file_id(stats),
            root: None,
        },
    }];
    if name != "index.html" {
        files.push(redirect(&name));
    }
    if files.iter().map(|file| file.size).sum::<u64>() > MAX_BYTES {
        return Err(too_large(source));
    }
    Ok(files)
}

/// the directories and files in `dir` that may be published, each with whether it is a directory
fn entries(dir: &Path) -> Result<Vec<(PathBuf, bool)>> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(file_error("scandir", dir))? {
        let entry = entry.map_err(file_error("scandir", dir))?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if is_private(&name) {
            continue;
        }
        let path = dir.join(&*name);
        let kind = entry.file_type().map_err(file_error("lstat", &path))?;
        if kind.is_dir() || kind.is_file() {
            found.push((path, kind.is_dir()));
        }
    }
    Ok(found)
}

struct Walk<'a> {
    source: &'a str,
    /// the directory's real path
    top: PathBuf,
    root: Arc<Root>,
    files: Vec<PageFile>,
    bytes: u64,
}

impl Walk<'_> {
    /// the tree below `dir` in the order it is listed; one directory is open at a time, however deep it goes
    fn tree(&mut self, dir: PathBuf) -> Result<()> {
        let mut left = vec![(dir, true)];
        while let Some((path, is_dir)) = left.pop() {
            if is_dir {
                let mut entries = entries(&path)?;
                entries.reverse();
                left.append(&mut entries);
            } else {
                self.file(path)?;
            }
        }
        Ok(())
    }

    fn file(&mut self, path: PathBuf) -> Result<()> {
        let source = self.source;
        let stats = symlink_metadata(&path).map_err(file_error("lstat", &path))?;
        let real = path.canonicalize().map_err(file_error("realpath", &path))?;
        let there = symlink_metadata(&real).map_err(file_error("lstat", &real))?;
        let is_inside = self.top.parent().is_some() && real.starts_with(&self.top);
        if !is_inside || file_id(&there) != file_id(&stats) {
            return Err(Error::failed(format!(
                "{} is not inside {source} any more",
                path.display()
            )));
        }
        let key = path.strip_prefix(&self.root.path).unwrap_or(&path);
        let key = key.to_string_lossy().replace(MAIN_SEPARATOR, "/");
        self.bytes += stats.len();
        self.files.push(PageFile {
            kind: content_type(&key),
            key,
            size: stats.len(),
            source: Source::Disk {
                path,
                id: file_id(&stats),
                root: Some(self.root.clone()),
            },
        });
        if self.files.len() > MAX_FILES {
            return Err(Error::failed(format!(
                "{source} has more than {MAX_FILES} files; a page takes at most {MAX_FILES}"
            )));
        }
        if self.bytes > MAX_BYTES {
            return Err(too_large(source));
        }
        Ok(())
    }
}

impl PageFile {
    /// The file's bytes, if it and every directory between it and the published one are still what was listed. It is read whole
    /// through one handle, and never past the size it had.
    pub fn read(&self) -> Result<Vec<u8>> {
        let (path, id, root) = match &self.source {
            Source::Made(text) => return Ok(text.clone().into_bytes()),
            Source::Disk { path, id, root } => (path, id, root),
        };
        let changed = || {
            Error::failed(format!(
                "{} changed while it was being published",
                path.display()
            ))
        };
        if let Some(root) = root {
            for dir in path.ancestors().skip(1) {
                let stats = symlink_metadata(dir).ok().filter(Metadata::is_dir);
                let stats = stats.ok_or_else(changed)?;
                if dir == root.path {
                    if file_id(&stats) != root.id {
                        return Err(changed());
                    }
                    break;
                }
            }
        }
        let mut file = open_unlinked(path).map_err(|_| changed())?;
        let now = file.metadata().map_err(file_error("fstat", path))?;
        if !now.is_file() || file_id(&now) != *id || now.len() != self.size {
            return Err(changed());
        }
        let mut bytes = vec![0; self.size as usize];
        match file.read_exact(&mut bytes) {
            Ok(()) => Ok(bytes),
            Err(error) if error.kind() == ErrorKind::UnexpectedEof => Err(changed()),
            Err(error) => Err(file_error("read", path)(error)),
        }
    }
}
