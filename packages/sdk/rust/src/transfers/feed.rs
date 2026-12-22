use super::spool::{Part, Pool};
use bytes::{Bytes, BytesMut};
use std::{
    io::{self, Write},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::{runtime::Handle, sync::mpsc};

const CHUNK: usize = 256 * 1024;
/// chunks of a streamed upload packed ahead of the network
const AHEAD: usize = 4;

pub(super) type Packer = Arc<dyn Fn(&mut Feed) -> io::Result<()> + Send + Sync>;

/// Where an archive is written. A write waits for the network: until a part slot is free, or
/// the streamed request takes more. It fails with `BrokenPipe` once the upload is given up.
pub struct Feed {
    out: Out,
    written: Arc<AtomicU64>,
}

enum Out {
    Parts {
        pool: Arc<Pool>,
        size: usize,
        tx: mpsc::Sender<io::Result<Part>>,
        part: Option<Part>,
        cut: usize,
        runtime: Handle,
    },
    Stream {
        tx: mpsc::Sender<io::Result<Bytes>>,
        chunk: BytesMut,
    },
}

fn gone<T>(_: T) -> io::Error {
    io::ErrorKind::BrokenPipe.into()
}

impl Out {
    fn given_up(&self) -> bool {
        match self {
            Self::Parts { tx, .. } => tx.is_closed(),
            Self::Stream { tx, .. } => tx.is_closed(),
        }
    }

    fn take(&mut self, data: &[u8]) -> io::Result<usize> {
        match self {
            Self::Parts {
                pool,
                size,
                tx,
                part,
                cut,
                runtime,
            } => {
                if part.is_none() {
                    *part = Some(runtime.block_on(async {
                        tokio::select! {
                            biased;
                            _ = tx.closed() => Err(gone(())),
                            part = pool.take() => part,
                        }
                    })?);
                }
                let Some(current) = part else {
                    return Err(gone(()));
                };
                let taken = data.len().min(*size - current.len());
                current.write(&data[..taken])?;
                if current.len() == *size {
                    *cut += 1;
                    tx.blocking_send(part.take().ok_or_else(|| gone(())))
                        .map_err(gone)?;
                }
                Ok(taken)
            }
            Self::Stream { tx, chunk } => {
                let taken = data.len().min(CHUNK - chunk.len());
                chunk.extend_from_slice(&data[..taken]);
                if chunk.len() == CHUNK {
                    let full = std::mem::replace(chunk, BytesMut::with_capacity(CHUNK));
                    tx.blocking_send(Ok(full.freeze())).map_err(gone)?;
                }
                Ok(taken)
            }
        }
    }

    /// the short last part or chunk; an empty archive is still one empty part
    fn finish(mut self) -> io::Result<()> {
        if let Self::Parts {
            part: None, cut: 0, ..
        } = self
        {
            self.take(&[])?;
        }
        match self {
            Self::Parts {
                tx,
                part: Some(part),
                ..
            } => tx.blocking_send(Ok(part)).map_err(gone),
            Self::Stream { tx, chunk } if !chunk.is_empty() => {
                tx.blocking_send(Ok(chunk.freeze())).map_err(gone)
            }
            _ => Ok(()),
        }
    }

    fn fail(self, cause: io::Error) {
        let _ = match self {
            Self::Parts { tx, .. } => tx.blocking_send(Err(cause)).map_err(gone),
            Self::Stream { tx, .. } => tx.blocking_send(Err(cause)).map_err(gone),
        };
    }
}

impl Feed {
    /// runs the packer on its own thread and hands on what it writes, cut into parts
    pub(super) fn parts(
        packer: Packer,
        written: Arc<AtomicU64>,
        pool: Arc<Pool>,
        size: usize,
    ) -> mpsc::Receiver<io::Result<Part>> {
        let (tx, rx) = mpsc::channel(1);
        let out = Out::Parts {
            pool,
            size,
            tx,
            part: None,
            cut: 0,
            runtime: Handle::current(),
        };
        Self { out, written }.run(packer);
        rx
    }

    pub(super) fn stream(
        packer: Packer,
        written: Arc<AtomicU64>,
    ) -> mpsc::Receiver<io::Result<Bytes>> {
        let (tx, rx) = mpsc::channel(AHEAD);
        let chunk = BytesMut::with_capacity(CHUNK);
        let out = Out::Stream { tx, chunk };
        Self { out, written }.run(packer);
        rx
    }

    /// The thread is not one of the runtime's few blocking ones: it waits for part slots, which
    /// come free only once those have read a part back.
    fn run(mut self, packer: Packer) {
        std::thread::spawn(move || {
            // a panic must not look like the end of the archive
            let packed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                packer(&mut self).and_then(|()| self.flush())
            }))
            .unwrap_or_else(|_| Err(io::Error::other("packing the archive panicked")));
            match packed {
                Ok(()) => drop(self.out.finish()),
                Err(cause) => self.out.fail(cause),
            }
        });
    }
}

impl Write for Feed {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.is_empty() {
            return Ok(0);
        }
        if self.out.given_up() {
            return Err(gone(()));
        }
        let taken = self.out.take(data)?;
        self.written.fetch_add(taken as u64, Ordering::Relaxed);
        Ok(taken)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
