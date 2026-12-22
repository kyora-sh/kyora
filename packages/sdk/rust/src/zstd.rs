//! zstd for archives and image chunks, for the kyora CLI. Behind the `zstd` feature; it may change
//! in any release. The streams block, so they belong where blocking work does.

use ::zstd::{bulk, stream};
use std::io::{self, BufReader, Read, Write};

pub const CONTENT_TYPE: &str = "application/zstd";
pub const LEVEL: i32 = 3;
const MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];

/// Writes what it is given, compressed, to `W`. Without `finish` the end is missing.
pub struct Compressor<W: Write>(stream::write::Encoder<'static, W>);

impl<W: Write> Compressor<W> {
    pub fn new(writer: W) -> io::Result<Self> {
        stream::write::Encoder::new(writer, LEVEL).map(Self)
    }
    pub fn finish(self) -> io::Result<W> {
        self.0.finish()
    }
}

impl<W: Write> Write for Compressor<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.write(data)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

/// Reads `R` decompressed if it starts as zstd does, and as it is otherwise. A stream that ends
/// before its time is an `UnexpectedEof`.
pub struct Decompressor<R: Read>(Source<R>);

type Buffered<R> = BufReader<io::Chain<io::Cursor<Vec<u8>>, R>>;

enum Source<R: Read> {
    Plain(Buffered<R>),
    Zstd(stream::read::Decoder<'static, Buffered<R>>),
}

impl<R: Read> Decompressor<R> {
    pub fn new(mut reader: R) -> io::Result<Self> {
        let mut head = Vec::with_capacity(MAGIC.len());
        reader
            .by_ref()
            .take(MAGIC.len() as u64)
            .read_to_end(&mut head)?;
        let compressed = head == MAGIC;
        let reader = BufReader::with_capacity(128 * 1024, io::Cursor::new(head).chain(reader));
        Ok(Self(if compressed {
            Source::Zstd(stream::read::Decoder::with_buffer(reader)?)
        } else {
            Source::Plain(reader)
        }))
    }
    pub fn is_compressed(&self) -> bool {
        matches!(self.0, Source::Zstd(_))
    }
}

impl<R: Read> Read for Decompressor<R> {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        match &mut self.0 {
            Source::Plain(reader) => reader.read(data),
            Source::Zstd(reader) => reader.read(data),
        }
    }
}

/// one image chunk, compressed
pub fn compress(plain: &[u8]) -> io::Result<Vec<u8>> {
    bulk::compress(plain, LEVEL)
}

/// one image chunk, plain; one that would be longer than `limit` is an error
pub fn decompress(stored: &[u8], limit: usize) -> io::Result<Vec<u8>> {
    bulk::decompress(stored, limit)
}
