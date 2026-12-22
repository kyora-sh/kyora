use crate::{ByteStream, Error, Result};
use bytes::{Bytes, BytesMut};
use std::{
    fs::File,
    io,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, PoisonError},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// what a part keeps in memory; the rest goes to a temporary file
pub(super) const HELD: usize = 4 * 1024 * 1024;
const READ: usize = 256 * 1024;

#[cfg(unix)]
fn write_at(file: &File, data: &[u8], at: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, data, at)
}
#[cfg(unix)]
fn read_at(file: &File, data: &mut [u8], at: u64) -> io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, data, at)
}
#[cfg(windows)]
fn write_at(file: &File, mut data: &[u8], mut at: u64) -> io::Result<()> {
    while !data.is_empty() {
        match std::os::windows::fs::FileExt::seek_write(file, data, at)? {
            0 => return Err(io::ErrorKind::WriteZero.into()),
            n => {
                data = &data[n..];
                at += n as u64;
            }
        }
    }
    Ok(())
}
#[cfg(windows)]
fn read_at(file: &File, mut data: &mut [u8], mut at: u64) -> io::Result<()> {
    while !data.is_empty() {
        match std::os::windows::fs::FileExt::seek_read(file, data, at)? {
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            n => {
                data = &mut data[n..];
                at += n as u64;
            }
        }
    }
    Ok(())
}

/// One part: its first `spilled` bytes in the file, the rest in memory.
#[derive(Default)]
struct Slot {
    memory: Vec<u8>,
    file: Option<File>,
    spilled: usize,
}

impl Slot {
    fn len(&self) -> usize {
        self.spilled + self.memory.len()
    }

    fn write(&mut self, mut data: &[u8], pool: &Pool) -> io::Result<()> {
        while !data.is_empty() {
            if self.memory.len() == HELD && pool.disk() {
                self.spill(pool)?;
            }
            let room = match self.memory.len() {
                held if held < HELD => HELD - held,
                _ => data.len(),
            };
            let (now, later) = data.split_at(room.min(data.len()));
            self.memory.extend_from_slice(now);
            data = later;
        }
        Ok(())
    }

    /// a disk that takes no more means this part, and all after it, stay in memory
    fn spill(&mut self, pool: &Pool) -> io::Result<()> {
        let written = match &self.file {
            Some(file) => write_at(file, &self.memory, self.spilled as u64),
            None => pool.create().and_then(|file| {
                write_at(self.file.insert(file), &self.memory, self.spilled as u64)
            }),
        };
        if let Err(cause) = written {
            pool.give_up_disk(cause);
            let mut whole = vec![0; self.spilled];
            if let Some(file) = self.file.take() {
                read_at(&file, &mut whole, 0)?;
            }
            whole.append(&mut self.memory);
            self.memory = whole;
            self.spilled = 0;
            return Ok(());
        }
        self.spilled += self.memory.len();
        self.memory.clear();
        Ok(())
    }

    fn read(&self, at: usize) -> io::Result<Bytes> {
        if let Some(held) = at.checked_sub(self.spilled) {
            let end = self.memory.len().min(held + READ);
            return Ok(Bytes::copy_from_slice(&self.memory[held..end]));
        }
        let file = self.file.as_ref().ok_or(io::ErrorKind::NotFound)?;
        let mut data = BytesMut::zeroed(READ.min(self.spilled - at));
        read_at(file, &mut data, at as u64)?;
        Ok(data.freeze())
    }
}

/// The parts in flight across every shard of one push. A slot is held by a part being cut or
/// sent, first come first served, and then goes to the next part with its buffer and file.
pub(super) struct Pool {
    free: Arc<Semaphore>,
    idle: Mutex<Vec<Slot>>,
    dir: PathBuf,
    disk_failure: OnceLock<io::Error>,
}

impl Pool {
    pub(super) fn new(size: usize, dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            free: Arc::new(Semaphore::new(size)),
            idle: Mutex::default(),
            dir,
            disk_failure: OnceLock::new(),
        })
    }
    pub(super) async fn take(self: &Arc<Self>) -> io::Result<Part> {
        let permit = self.free.clone().acquire_owned().await;
        let slot = self.idle().pop().unwrap_or_default();
        Ok(Part {
            slot: Some(Arc::new(slot)),
            pool: self.clone(),
            _permit: permit.map_err(io::Error::other)?,
        })
    }
    /// why parts stay in memory, once they have to
    pub(super) fn disk_failure(&self) -> Option<&io::Error> {
        self.disk_failure.get()
    }
    fn idle(&self) -> std::sync::MutexGuard<'_, Vec<Slot>> {
        self.idle.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn disk(&self) -> bool {
        self.disk_failure.get().is_none()
    }
    fn create(&self) -> io::Result<File> {
        tempfile::tempfile_in(&self.dir)
    }
    fn give_up_disk(&self, cause: io::Error) {
        let text = format!(
            "cannot keep upload parts in {}: {cause}",
            self.dir.display()
        );
        let _ = self.disk_failure.set(io::Error::new(cause.kind(), text));
    }
}

pub(super) struct Part {
    slot: Option<Arc<Slot>>,
    pool: Arc<Pool>,
    _permit: OwnedSemaphorePermit,
}

impl Part {
    pub(super) fn len(&self) -> usize {
        self.slot.as_ref().map_or(0, |slot| slot.len())
    }
    pub(super) fn write(&mut self, data: &[u8]) -> io::Result<()> {
        let slot = self.slot.as_mut().and_then(Arc::get_mut);
        slot.ok_or_else(|| io::Error::other("the part is being sent"))?
            .write(data, &self.pool)
    }
    /// its bytes from the start, as often as a retry asks
    pub(super) fn stream(&self) -> ByteStream {
        let slot = self.slot.clone().unwrap_or_default();
        Box::pin(futures::stream::try_unfold(
            (slot, 0),
            |(slot, at)| async move {
                if at == slot.len() {
                    return Ok(None);
                }
                let data = if at < slot.spilled {
                    let slot = slot.clone();
                    tokio::task::spawn_blocking(move || slot.read(at))
                        .await
                        .unwrap_or_else(|e| Err(io::Error::other(e)))
                } else {
                    slot.read(at)
                };
                let data = data.map_err(reread)?;
                let at = at + data.len();
                Result::Ok(Some((data, (slot, at))))
            },
        ))
    }
}

fn reread(cause: io::Error) -> Error {
    Error::other(format!("cannot read an upload part back: {cause}"))
}

impl Drop for Part {
    fn drop(&mut self) {
        // a request that was cut off may still read the slot: then it is not reused
        if let Some(mut slot) = self.slot.take().and_then(Arc::into_inner) {
            slot.spilled = 0;
            slot.memory.clear();
            slot.memory.shrink_to(HELD);
            self.pool.idle().push(slot);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::TryStreamExt;

    async fn read(part: &Part) -> Vec<u8> {
        part.stream()
            .map_ok(|b| b.to_vec())
            .try_concat()
            .await
            .unwrap()
    }
    fn data(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i % 251) as u8).collect()
    }

    #[tokio::test]
    async fn a_part_spills_past_its_memory_and_reads_back_twice() {
        let dir = tempfile::tempdir().unwrap();
        let pool = Pool::new(1, dir.path().into());
        for len in [0, 7, HELD, HELD + 1, 3 * HELD + 5] {
            let data = data(len);
            let mut part = pool.take().await.unwrap();
            for chunk in data.chunks(1_000_003) {
                part.write(chunk).unwrap();
            }
            assert_eq!(part.len(), len);
            let slot = part.slot.as_ref().unwrap();
            assert!(slot.memory.len() <= HELD);
            assert_eq!(slot.spilled > 0, len > HELD);
            assert!(read(&part).await == data);
            assert!(read(&part).await == data);
        }
        assert_eq!(pool.idle().len(), 1);
        assert!(pool.disk_failure().is_none());
    }

    #[tokio::test]
    async fn without_a_disk_parts_stay_in_memory_and_the_cause_is_kept() {
        let dir = tempfile::tempdir().unwrap().path().join("gone");
        let pool = Pool::new(2, dir.clone());
        let data = data(2 * HELD + 9);
        for _ in 0..2 {
            let mut part = pool.take().await.unwrap();
            part.write(&data).unwrap();
            assert!(read(&part).await == data);
        }
        let cause = pool.disk_failure().unwrap();
        assert_eq!(cause.kind(), io::ErrorKind::NotFound);
        assert!(cause.to_string().contains(&*dir.to_string_lossy()));
    }

    #[tokio::test]
    async fn a_disk_that_fills_up_loses_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("read-only");
        let pool = Pool::new(1, dir.path().into());
        let data = data(3 * HELD);
        let mut part = pool.take().await.unwrap();
        part.write(&data[..2 * HELD]).unwrap();
        // a handle that can be read but takes no writes stands in for the full disk
        let slot = part.slot.as_mut().and_then(Arc::get_mut).unwrap();
        assert_eq!(slot.spilled, HELD);
        std::fs::write(&path, &data[..HELD]).unwrap();
        slot.file = Some(File::open(&path).unwrap());
        part.write(&data[2 * HELD..]).unwrap();
        assert!(pool.disk_failure().is_some());
        assert!(read(&part).await == data);
    }

    #[tokio::test]
    async fn a_slot_still_being_read_is_not_reused() {
        let pool = Pool::new(1, std::env::temp_dir());
        let mut part = pool.take().await.unwrap();
        part.write(b"first").unwrap();
        let reading = part.stream();
        drop(part);
        let mut next = pool.take().await.unwrap();
        next.write(b"other").unwrap();
        let read: Vec<Bytes> = reading.try_collect().await.unwrap();
        assert_eq!(read, ["first"]);
    }
}
