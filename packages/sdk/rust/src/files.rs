use crate::{
    ByteStream, CallOptions, Client, Error, Input, Result, STREAM_TIMEOUT, Upload, UploadOptions,
    error::Reason,
    http::{ResponseMode, read},
    transfer::{AfterCancel, Destination},
    wire::PushFilesResponse,
};
use bytes::Bytes;
use std::{
    collections::HashSet,
    io::{self, Read},
    time::{SystemTime, UNIX_EPOCH},
};
use tar::{Archive, Builder, EntryType, Header};

#[derive(Debug)]
pub struct Files<'a>(&'a Client);
impl Client {
    pub fn files(&self) -> Files<'_> {
        Files(self)
    }
}

#[derive(Default)]
pub struct File {
    pub path: String,
    pub data: Vec<u8>,
    pub mode: Option<u32>,
}

#[non_exhaustive]
pub struct Entry {
    pub name: String,
    pub kind: &'static str,
    pub mode: u32,
    pub size: u64,
    pub mtime: u64,
    pub linkname: String,
    pub data: Vec<u8>,
    /// `name` and `linkname` as the archive has them, which need not be UTF-8
    #[cfg(feature = "bindings")]
    #[doc(hidden)]
    pub raw: [Vec<u8>; 2],
}

redacted_debug!(File, Entry);

fn pack(files: Vec<File>) -> io::Result<Vec<u8>> {
    let mut tar = Builder::new(Vec::new());
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut append = |name: &str, kind, mode: u32, data: &[u8]| {
        let mut header = Header::new_gnu();
        header.set_mode(mode & 0o7777);
        header.set_entry_type(kind);
        header.set_uid(1000);
        header.set_gid(1000);
        header.set_mtime(time);
        header.set_size(data.len() as u64);
        tar.append_data(&mut header, name, data)
    };
    let mut dirs = HashSet::new();
    for file in files {
        let parts: Vec<_> = file
            .path
            .split(['/', '\\'])
            .filter(|s| !matches!(*s, "" | "."))
            .collect();
        if parts.is_empty() || parts.contains(&"..") {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut name = String::new();
        for (index, part) in parts.iter().enumerate() {
            name.push_str(part);
            if index + 1 < parts.len() {
                name.push('/');
                if dirs.insert(name.clone()) {
                    append(&name, EntryType::Directory, 0o755, &[])?
                }
            }
        }
        append(
            &name,
            EntryType::Regular,
            file.mode.unwrap_or(0o644),
            &file.data,
        )?;
    }
    tar.into_inner()
}

fn unpack(bytes: &[u8]) -> io::Result<Vec<Entry>> {
    let mut archive = Archive::new(bytes);
    let mut entries = Vec::new();
    let mut end = 0;
    for item in archive.entries()? {
        let mut item = item?;
        end = item
            .raw_file_position()
            .checked_add(item.size())
            .and_then(|n| n.checked_next_multiple_of(512))
            .and_then(|n| usize::try_from(n).ok())
            .ok_or(io::ErrorKind::UnexpectedEof)?;
        let kind = match item.header().entry_type() {
            EntryType::Regular | EntryType::Continuous => "file",
            EntryType::Directory => "dir",
            EntryType::Symlink => "symlink",
            EntryType::Link => "hardlink",
            _ => "other",
        };
        let mut data = Vec::new();
        if kind == "file" {
            if item.size() > bytes.len() as u64 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            item.read_to_end(&mut data)?;
            if data.len() as u64 != item.size() {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
        }
        // one before 1970 is negative in both of its forms
        let mut mtime = (item.header().mtime()? as i64).max(0) as u64;
        if let Some(fields) = item.pax_extensions()? {
            for field in fields {
                let field = field?;
                if field.key() == Ok("mtime")
                    && let Ok(value) = field.value()
                    && let Ok(seconds) = value.parse::<f64>()
                {
                    if !seconds.is_finite() {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    mtime = seconds.floor() as u64;
                }
            }
        }
        let name = item.path_bytes();
        let linkname = item.link_name_bytes().unwrap_or_default();
        entries.push(Entry {
            name: String::from_utf8_lossy(&name)
                .trim_start_matches("./")
                .into(),
            kind,
            mode: item.header().mode()?,
            size: item.size(),
            mtime,
            linkname: String::from_utf8_lossy(&linkname).into_owned(),
            data,
            #[cfg(feature = "bindings")]
            raw: [name.to_vec(), linkname.to_vec()],
        });
    }
    if !bytes
        .get(end..)
        .is_some_and(|tail| tail.starts_with(&[0; 512]))
        || !bytes.ends_with(&[0; 512])
    {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(entries)
}

impl Files<'_> {
    pub async fn upload(
        &self,
        sandbox: &str,
        files: Vec<File>,
        mut options: UploadOptions,
    ) -> Result<PushFilesResponse> {
        if options.content_type.is_some() {
            return Err(Error::caller("upload packs files as application/x-tar"));
        }
        options.call = options.call.bounded(STREAM_TIMEOUT);
        let tar = pack(files).map_err(|_| Error::caller("invalid archive path or file"))?;
        self.upload_tar(sandbox, tar, options).await
    }
    pub async fn upload_tar(
        &self,
        sandbox: &str,
        archive: impl Into<Upload>,
        options: UploadOptions,
    ) -> Result<PushFilesResponse> {
        Destination::Files(sandbox)
            .upload(self.0, archive.into(), options, AfterCancel::Wait)
            .await
    }
    pub async fn download_tar(
        &self,
        sandbox: &str,
        paths: &[String],
        call: CallOptions,
    ) -> Result<ByteStream> {
        let input = Input::id(sandbox).query("path", paths.to_vec());
        Ok(self.0.stream("pullFiles", input, call).await?.2)
    }
    pub async fn download(
        &self,
        sandbox: &str,
        paths: &[String],
        call: CallOptions,
    ) -> Result<Vec<Entry>> {
        let input = Input::id(sandbox).query("path", paths.to_vec());
        self.0
            .request(
                "pullFiles",
                input,
                &call.bounded(STREAM_TIMEOUT),
                ResponseMode::Standard,
                |r, _attempt| async move {
                    #[cfg(feature = "bindings")]
                    self.0.decoded("pullFiles", &r, _attempt)?;
                    let status = r.status().as_u16();
                    let bytes = read("pullFiles", r).await?;
                    unpack(&bytes).map_err(|e| Error {
                        retryable: true,
                        ..Error::bad("pullFiles", status).because(Reason::Archive(e.kind()))
                    })
                },
            )
            .await
    }
    pub async fn read(&self, sandbox: &str, path: &str, call: CallOptions) -> Result<Bytes> {
        self.download(sandbox, &[path.into()], call)
            .await?
            .into_iter()
            .find(|e| e.kind == "file")
            .map(|e| Bytes::from(e.data))
            .ok_or_else(|| Error::new("pullFiles", "not_found", 404, "not a regular file"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tar_requires_a_marker_after_the_padded_payload() -> io::Result<()> {
        for size in [1, 512, 513] {
            let archive = pack(vec![File {
                path: "zero".into(),
                data: vec![0; size],
                ..Default::default()
            }])?;
            let end = 512 + size.next_multiple_of(512);
            assert_eq!(
                unpack(&archive[..end]).unwrap_err().kind(),
                io::ErrorKind::UnexpectedEof
            );
            assert!(unpack(&archive[..end + 511]).is_err());
            assert_eq!(unpack(&archive[..end + 512])?[0].data.len(), size);
        }
        Ok(())
    }

    #[cfg(feature = "bindings")]
    #[test]
    fn tar_names_keep_their_bytes() -> io::Result<()> {
        let mut tar = Builder::new(Vec::new());
        let mut header = Header::new_ustar();
        header.as_mut_bytes()[..5].copy_from_slice(b"././\xff");
        header.as_mut_bytes()[157..159].copy_from_slice(b"l\xfe");
        header.set_entry_type(EntryType::Symlink);
        header.set_mode(0o777);
        header.set_mtime(0);
        header.set_size(0);
        header.set_cksum();
        tar.append(&header, io::empty())?;
        let entries = unpack(&tar.into_inner()?)?;
        assert_eq!(entries[0].raw, [b"././\xff".to_vec(), b"l\xfe".to_vec()]);
        assert_eq!(entries[0].name, "\u{fffd}");
        Ok(())
    }

    #[test]
    fn tar_times_must_be_finite() -> io::Result<()> {
        for (time, read) in [("1.9", Some(1)), ("inf", None), ("nan", None)] {
            let mut tar = Builder::new(Vec::new());
            tar.append_pax_extensions([("mtime", time.as_bytes())])?;
            let mut header = Header::new_ustar();
            header.set_mode(0o644);
            header.set_size(0);
            tar.append_data(&mut header, "a", io::empty())?;
            let entries = unpack(&tar.into_inner()?);
            assert_eq!(entries.ok().map(|all| all[0].mtime), read, "{time}");
        }
        Ok(())
    }

    #[test]
    fn tar_times_before_1970_are_zero() -> io::Result<()> {
        for pax in [true, false] {
            let mut tar = Builder::new(Vec::new());
            let mut header = Header::new_gnu();
            header.set_mode(0o644);
            header.set_size(0);
            if pax {
                tar.append_pax_extensions([("mtime", &b"-1"[..])])?;
            } else {
                header.as_old_mut().mtime = [0xff; 12];
            }
            tar.append_data(&mut header, "a", io::empty())?;
            assert_eq!(unpack(&tar.into_inner()?)?[0].mtime, 0, "{pax}");
        }
        Ok(())
    }

    #[test]
    fn tar_roundtrip() -> io::Result<()> {
        let long = "a".repeat(140);
        let archive = pack(vec![
            File {
                path: format!("/./src\\{long}"),
                mode: Some(0o755),
                data: vec![0, 255],
            },
            File {
                path: "src/empty".into(),
                ..Default::default()
            },
        ])?;
        let entries = unpack(&archive)?;
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].kind, "dir");
        assert_eq!(entries[0].mode, 0o755);
        assert_eq!(entries[1].name, format!("src/{long}"));
        assert_eq!(entries[1].mode, 0o755);
        assert_eq!(entries[1].data, [0, 255]);
        assert_eq!(entries[2].mode, 0o644);
        for entry in Archive::new(&archive[..]).entries()? {
            let item = entry?;
            assert_eq!(item.header().uid()?, 1000);
            assert_eq!(item.header().gid()?, 1000);
        }
        assert!(unpack(&archive[..500]).is_err());
        Ok(())
    }
}
