#![cfg(feature = "zstd")]

use kyora::zstd::*;
use std::io::{self, Read, Write};

/// text that compresses, then noise that does not
fn sample(length: usize) -> Vec<u8> {
    let mut seed = 1u64;
    let mut noise = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed as u8
    };
    (0..length)
        .map(|i| {
            if i < length / 2 {
                (i % 97) as u8
            } else {
                noise()
            }
        })
        .collect()
}

fn compressed(data: &[u8]) -> Vec<u8> {
    let mut writer = Compressor::new(Vec::new()).unwrap();
    for piece in data.chunks(10_007) {
        writer.write_all(piece).unwrap();
    }
    writer.finish().unwrap()
}

/// gives out a byte at a time
struct Slow<'a>(&'a [u8]);

impl Read for Slow<'_> {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        let length = data.len().min(1);
        self.0.read(&mut data[..length])
    }
}

fn read(source: impl Read) -> io::Result<(bool, Vec<u8>)> {
    let mut reader = Decompressor::new(source)?;
    let mut data = Vec::new();
    reader.read_to_end(&mut data)?;
    Ok((reader.is_compressed(), data))
}

#[test]
fn a_stream_comes_back_as_it_was() {
    for length in [0, 1, 100_000, 3_000_000] {
        let data = sample(length);
        let stored = compressed(&data);
        assert!(length < 1000 || stored.len() < data.len());
        assert!(read(&stored[..]).unwrap() == (true, data.clone()));
        assert!(read(Slow(&stored)).unwrap() == (true, data));
    }
}

#[test]
fn what_is_not_zstd_passes_through() {
    for data in [&b""[..], b"\x28\xb5", b"\x28\xb5\x2f", b"plain tar bytes"] {
        assert_eq!(read(data).unwrap(), (false, data.to_vec()));
        assert_eq!(read(Slow(data)).unwrap(), (false, data.to_vec()));
    }
}

#[test]
fn a_stream_cut_off_or_damaged_is_an_error() {
    let stored = compressed(&sample(300_000));
    for end in [5, stored.len() / 2, stored.len() - 1] {
        let error = read(&stored[..end]).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof, "{end}");
    }
    let mut damaged = stored;
    damaged[4] ^= 0xff;
    assert!(read(&damaged[..]).is_err());
}

#[test]
fn a_chunk_never_decodes_past_its_length() {
    let plain = sample(4 * 1024 * 1024);
    let stored = compress(&plain).unwrap();
    assert!(decompress(&stored, plain.len()).unwrap() == plain);
    assert!(decompress(&stored, plain.len() - 1).is_err());
    let bomb = compress(&vec![0; 64 * 1024 * 1024]).unwrap();
    assert!(decompress(&bomb, 4 * 1024 * 1024).is_err());
    // one written as a stream does not say how long it is
    assert!(decompress(&compressed(&plain), plain.len()).unwrap() == plain);
}
