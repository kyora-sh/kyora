use super::file_error;
use super::spec::hex;
use crate::core::output::{Error, Result};
use kyora::zstd;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::thread;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// An image moves in pieces of this many bytes. One that is all zeros is a hole and is never stored; every other is compressed on its
/// own and named by the sha256 of what is stored.
pub const CHUNK_SIZE: usize = 4 * 1024 * 1024;
/// chunks compressed side by side and handed over together; a batch of holes goes too, so that the reading stops once nobody listens
const BATCH: usize = 8;

pub struct Chunk {
    pub index: u64,
    /// of its plain bytes
    pub sha256: String,
    /// the sha256 of what is stored
    pub key: String,
    pub stored: bytes::Bytes,
}

pub struct Whole {
    pub sha256: String,
    pub bytes: u64,
}

/// a file being cut: its chunks as they come, then what the whole of it is
pub struct Cut {
    pub chunks: mpsc::Receiver<Vec<Chunk>>,
    whole: JoinHandle<Result<Whole>>,
}

impl Cut {
    /// Reads the file from the start. Dropping it stops the reading.
    pub fn of(path: &Path) -> Self {
        let (out, chunks) = mpsc::channel(1);
        let path = path.to_owned();
        Self {
            chunks,
            whole: tokio::task::spawn_blocking(move || cut(path, &out)),
        }
    }

    pub async fn whole(self) -> Result<Whole> {
        drop(self.chunks);
        (self.whole.await).unwrap_or_else(|error| Err(Error::failed(error.to_string())))
    }
}

fn hash(data: &[u8]) -> String {
    hex(Sha256::new_with_prefix(data))
}

fn is_hole(plain: &[u8]) -> bool {
    let is_zero = |page: &[u8]| page.iter().fold(0, |bits, byte| bits | byte) == 0;
    plain.chunks(4096).all(is_zero)
}

fn store(index: u64, plain: &[u8]) -> Result<Option<Chunk>> {
    if is_hole(plain) {
        return Ok(None);
    }
    let stored = zstd::compress(plain)?;
    Ok(Some(Chunk {
        index,
        sha256: hash(plain),
        key: hash(&stored),
        stored: stored.into(),
    }))
}

fn cut(path: PathBuf, out: &mpsc::Sender<Vec<Chunk>>) -> Result<Whole> {
    let read_error = |error: std::io::Error| match error.kind() {
        ErrorKind::UnexpectedEof => {
            Error::failed(format!("{} is shorter than it was", path.display()))
        }
        _ => file_error("read", &path)(error),
    };
    let mut file = File::open(&path).map_err(file_error("open", &path))?;
    let size = |file: &File| {
        let info = file.metadata().map_err(file_error("fstat", &path));
        info.map(|info| info.len())
    };
    let bytes = size(&file)?;
    let mut whole = Sha256::new();
    let parallel = thread::available_parallelism().map_or(1, |cpus| cpus.get().min(BATCH));
    let mut plain = vec![0; CHUNK_SIZE * parallel];
    let mut done = 0;
    while done < bytes {
        let length = (bytes - done).min(plain.len() as u64) as usize;
        file.read_exact(&mut plain[..length]).map_err(read_error)?;
        let batch = &plain[..length];
        let first = done / CHUNK_SIZE as u64;
        let stored: Vec<Result<Option<Chunk>>> = thread::scope(|scope| {
            let stores: Vec<_> = (first..)
                .zip(batch.chunks(CHUNK_SIZE))
                .map(|(index, plain)| scope.spawn(move || store(index, plain)))
                .collect();
            whole.update(batch);
            let gone = |_| Err(Error::failed("a compressor thread failed"));
            stores
                .into_iter()
                .map(|store| store.join().unwrap_or_else(gone))
                .collect()
        });
        let stored = stored.into_iter().filter_map(Result::transpose);
        let chunks: Vec<Chunk> = stored.collect::<Result<_>>()?;
        done += length as u64;
        if out.blocking_send(chunks).is_err() {
            return Err(Error::Interrupted);
        }
    }
    if size(&file)? != bytes {
        let path = path.display();
        return Err(Error::failed(format!(
            "{path} changed size while it was read"
        )));
    }
    Ok(Whole {
        sha256: hex(whole),
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_file_is_cut_into_its_chunks_without_the_holes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("image");
        let mut data = vec![0; CHUNK_SIZE * 11];
        for index in [0, 2, 10] {
            data[index * CHUNK_SIZE + 4097] = index as u8 + 1;
        }
        std::fs::write(&path, &data).unwrap();
        let mut cut = Cut::of(&path);
        let mut chunks = Vec::new();
        while let Some(batch) = cut.chunks.recv().await {
            chunks.extend(batch);
        }
        let indexes: Vec<u64> = chunks.iter().map(|chunk| chunk.index).collect();
        assert_eq!(indexes, [0, 2, 10]);
        for chunk in &chunks {
            let from = chunk.index as usize * CHUNK_SIZE;
            let plain = zstd::decompress(&chunk.stored, CHUNK_SIZE).unwrap();
            assert!(plain == data[from..from + CHUNK_SIZE]);
            assert_eq!(chunk.sha256, hash(&plain));
            assert_eq!(chunk.key, hash(&chunk.stored));
        }
        let whole = cut.whole().await.unwrap();
        assert_eq!((whole.sha256, whole.bytes), (hash(&data), 46_137_344));
    }

    #[test]
    fn the_reading_stops_in_a_hole_when_nobody_listens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("image");
        File::create(&path).unwrap().set_len(1 << 25).unwrap();
        let (out, chunks) = mpsc::channel(1);
        drop(chunks);
        assert!(matches!(cut(path, &out), Err(Error::Interrupted)));
    }
}
