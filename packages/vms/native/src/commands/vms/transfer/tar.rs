use std::io::{self, Read, Write};

pub const BLOCK: usize = 512;
/// the uid of the guest's `sandbox` user, so files stay its own even if root unpacks them
const GUEST_UID: u64 = 1000;
const OCTAL_LIMIT: u64 = 0o77_777_777_777;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    File,
    Dir,
    Symlink,
    Hardlink,
    /// a device, a fifo: never created here
    Other,
}

/// what a header is written from
pub struct Header<'a> {
    pub name: &'a str,
    pub kind: Kind,
    pub link: &'a str,
    pub mode: u32,
    pub size: u64,
    /// unix seconds
    pub mtime: i64,
}

fn put_number(field: &mut [u8], value: u64) {
    let digits = field.len() - 1;
    if value < 8u64.saturating_pow(digits as u32) {
        field[..digits].copy_from_slice(format!("{value:0digits$o}").as_bytes());
        field[digits] = 0;
        return;
    }
    // GNU base-256 for sizes and times octal cannot hold; pax carries them as well
    let bytes = value.to_be_bytes();
    let start = field.len() - bytes.len();
    field[start..].copy_from_slice(&bytes);
    field[0] = 0x80;
}

fn pax_record(key: &str, value: &str) -> String {
    let body = format!(" {key}={value}\n");
    let mut length = body.len() + 1;
    while length != body.len() + length.to_string().len() {
        length = body.len() + length.to_string().len();
    }
    format!("{length}{body}")
}

fn fits(text: &str) -> bool {
    text.len() <= 100 && text.bytes().all(|byte| (b' '..=b'~').contains(&byte))
}

/// `text` as an old tar can hold it: every character it cannot becomes `_`, counted as JavaScript counts them
fn ascii(text: &str) -> String {
    text.encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(byte @ b' '..=b'~') => char::from(byte),
            _ => '_',
        })
        .collect()
}

fn ustar(name: &str, link: &str, flag: u8, mode: u32, size: u64, mtime: i64) -> [u8; BLOCK] {
    let mut block = [0; BLOCK];
    block[..name.len()].copy_from_slice(name.as_bytes());
    put_number(&mut block[100..108], u64::from(mode & 0o7777));
    put_number(&mut block[108..116], GUEST_UID);
    put_number(&mut block[116..124], GUEST_UID);
    put_number(&mut block[124..136], size);
    put_number(&mut block[136..148], mtime.max(0) as u64);
    block[148..156].fill(b' ');
    block[156] = flag;
    block[157..157 + link.len()].copy_from_slice(link.as_bytes());
    block[257..265].copy_from_slice(b"ustar\x0000");
    let sum: u32 = block.iter().map(|byte| u32::from(*byte)).sum();
    block[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    block
}

pub fn write_padding(out: &mut impl Write, size: u64) -> io::Result<()> {
    let over = (size % BLOCK as u64) as usize;
    out.write_all(&[0; BLOCK][..(BLOCK - over) % BLOCK])
}

pub fn write_end(out: &mut impl Write) -> io::Result<()> {
    out.write_all(&[0; BLOCK * 2])
}

/// one entry's header, after a pax header whenever ustar cannot say it exactly
pub fn write_header(out: &mut impl Write, header: &Header<'_>) -> io::Result<()> {
    let flag = match header.kind {
        Kind::Hardlink => b'1',
        Kind::Symlink => b'2',
        Kind::Dir => b'5',
        Kind::File | Kind::Other => b'0',
    };
    let mut pax = String::new();
    if !fits(header.name) {
        pax += &pax_record("path", header.name);
    }
    if !fits(header.link) {
        pax += &pax_record("linkpath", header.link);
    }
    if header.size > OCTAL_LIMIT {
        pax += &pax_record("size", &header.size.to_string());
    }
    if header.mtime < 0 || header.mtime as u64 > OCTAL_LIMIT {
        pax += &pax_record("mtime", &header.mtime.to_string());
    }
    if !pax.is_empty() {
        let name = ascii(header.name);
        let name = format!("PaxHeader/{}", &name[name.len().saturating_sub(90)..]);
        let size = pax.len() as u64;
        out.write_all(&ustar(&name, "", b'x', 0o644, size, header.mtime))?;
        out.write_all(pax.as_bytes())?;
        write_padding(out, size)?;
    }
    let safe = |text: &str| {
        let mut text = ascii(text);
        text.truncate(100);
        text
    };
    let (name, link) = (safe(header.name), safe(header.link));
    let block = ustar(&name, &link, flag, header.mode, header.size, header.mtime);
    out.write_all(&block)
}

#[derive(Debug)]
pub enum TarError {
    /// not a tar: nothing after this point can be trusted
    Broken(&'static str),
    /// it ended before its end-of-archive marker, so what carried it was cut short: worth fetching again
    Truncated(&'static str),
    /// what carries the archive failed
    Read(io::Error),
}

type Result<T, E = TarError> = std::result::Result<T, E>;

const TRUNCATED: TarError = TarError::Truncated("archive is truncated");

#[derive(Debug)]
pub struct Entry {
    pub name: String,
    pub kind: Kind,
    /// the raw type, for the kinds we do not create
    pub flag: char,
    pub mode: u32,
    pub size: u64,
    pub mtime: i64,
    pub link: String,
}

/// names and attributes take a few KiB; the whole of such a header is held in memory
const META_MAX: u64 = 1024 * 1024;

/// Reads entries out of a tar: pax, GNU long names and base-256 sizes included.
pub struct Reader<R> {
    input: R,
    /// data of the current entry nobody has read
    left: u64,
    padding: u64,
}

fn text(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|byte| *byte == 0);
    String::from_utf8_lossy(&bytes[..end.unwrap_or(bytes.len())]).into_owned()
}

/// a header's number, octal or base-256; None when it takes more than 64 bits
fn number(field: &[u8]) -> Option<u64> {
    if field[0] > 0x80 {
        return None;
    }
    if field[0] == 0x80 {
        return field[1..].iter().try_fold(0u64, |value, byte| {
            Some(value.checked_mul(256)? | u64::from(*byte))
        });
    }
    text(field)
        .trim()
        .chars()
        .map_while(|digit| digit.to_digit(8))
        .try_fold(0u64, |value, digit| {
            value.checked_mul(8)?.checked_add(u64::from(digit))
        })
}

fn checksum_ok(block: &[u8; BLOCK]) -> bool {
    let sum: u64 = block
        .iter()
        .enumerate()
        .map(|(at, byte)| match at {
            148..156 => 32,
            _ => u64::from(*byte),
        })
        .sum();
    number(&block[148..156]) == Some(sum)
}

#[derive(Default)]
struct Extended {
    path: Option<String>,
    link: Option<String>,
    size: Option<u64>,
    mtime: Option<i64>,
}

impl Extended {
    fn read(&mut self, data: &[u8]) {
        let mut rest = data;
        while let Some(space) = rest.iter().position(|byte| *byte == b' ') {
            let length = text(&rest[..space]).parse::<usize>().unwrap_or(0);
            if length <= space + 1 {
                break;
            }
            let record = String::from_utf8_lossy(&rest[space + 1..rest.len().min(length - 1)]);
            if let Some((key, value)) = record.split_once('=') {
                match key {
                    "path" => self.path = Some(value.to_owned()),
                    "linkpath" => self.link = Some(value.to_owned()),
                    "size" => self.size = Some(value.parse().unwrap_or(u64::MAX)),
                    "mtime" => self.mtime = value.parse::<f64>().ok().map(|at| at.floor() as i64),
                    _ => {}
                }
            }
            rest = &rest[rest.len().min(length)..];
        }
    }
}

impl<R: Read> Reader<R> {
    pub fn new(input: R) -> Self {
        Self {
            input,
            left: 0,
            padding: 0,
        }
    }

    /// fills the buffer; false at a clean end of the stream
    fn fill(&mut self, buffer: &mut [u8]) -> Result<bool> {
        let mut filled = 0;
        while filled < buffer.len() {
            match self.some(&mut buffer[filled..])? {
                0 if filled == 0 => return Ok(false),
                0 => return Err(TRUNCATED),
                read => filled += read,
            }
        }
        Ok(true)
    }

    fn some(&mut self, buffer: &mut [u8]) -> Result<usize> {
        loop {
            match self.input.read(buffer) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                // a zstd stream that stops before its end
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                    return Err(TRUNCATED);
                }
                read => return read.map_err(TarError::Read),
            }
        }
    }

    fn skip(&mut self, mut left: u64) -> Result<()> {
        let mut buffer = [0; 16 * 1024];
        while left > 0 {
            let most = left.min(buffer.len() as u64) as usize;
            match self.some(&mut buffer[..most])? {
                0 => return Err(TRUNCATED),
                read => left -= read as u64,
            }
        }
        Ok(())
    }

    /// the data of a header that describes the next one
    fn meta(&mut self, size: u64, padding: u64) -> Result<Vec<u8>> {
        if size > META_MAX {
            return Err(TarError::Broken(
                "the archive has a header that is too large",
            ));
        }
        let mut data = Vec::new();
        let read = self.input.by_ref().take(size).read_to_end(&mut data);
        match read {
            Ok(read) if read as u64 == size => {}
            Err(error) if error.kind() != io::ErrorKind::UnexpectedEof => {
                return Err(TarError::Read(error));
            }
            _ => return Err(TRUNCATED),
        }
        self.skip(padding)?;
        Ok(data)
    }

    /// the next entry; what is left of the one before is skipped
    pub fn next(&mut self) -> Result<Option<Entry>> {
        let rest = std::mem::take(&mut self.left) + std::mem::take(&mut self.padding);
        self.skip(rest)?;
        let mut extended = Extended::default();
        let (mut long_name, mut long_link) = (None, None);
        loop {
            let mut block = [0; BLOCK];
            // a tar ends with zero blocks; a stream that just stops where a header would be was cut short
            if !self.fill(&mut block)? {
                return Err(TarError::Truncated(
                    "archive ends without its end-of-archive marker (the download was cut short)",
                ));
            }
            if block.iter().all(|byte| *byte == 0) {
                return Ok(None);
            }
            if !checksum_ok(&block) {
                return Err(TarError::Broken("not a tar archive (bad header checksum)"));
            }
            let sized = |size: Option<u64>| {
                size.filter(|size| i64::try_from(*size).is_ok())
                    .ok_or(TarError::Broken(
                        "the archive has an entry of an impossible size",
                    ))
            };
            let size = sized(number(&block[124..136]))?;
            let padded = |size: u64| size.wrapping_neg() % BLOCK as u64;
            match block[156] {
                b'x' => {
                    let data = self.meta(size, padded(size))?;
                    extended.read(&data);
                    continue;
                }
                b'L' => {
                    long_name = Some(text(&self.meta(size, padded(size))?));
                    continue;
                }
                b'K' => {
                    long_link = Some(text(&self.meta(size, padded(size))?));
                    continue;
                }
                b'g' => {
                    self.meta(size, padded(size))?;
                    continue;
                }
                _ => {}
            }
            let name = text(&block[..100]);
            let prefix = if text(&block[257..263]) == "ustar" {
                text(&block[345..500])
            } else {
                String::new()
            };
            let entry = Entry {
                name: extended.path.or(long_name).unwrap_or_else(|| {
                    if prefix.is_empty() {
                        name
                    } else {
                        format!("{prefix}/{name}")
                    }
                }),
                kind: match block[156] {
                    b'0' | 0 | b'7' => Kind::File,
                    b'1' => Kind::Hardlink,
                    b'2' => Kind::Symlink,
                    b'5' => Kind::Dir,
                    _ => Kind::Other,
                },
                flag: char::from(block[156]),
                mode: number(&block[100..108]).unwrap_or(0) as u32,
                size: sized(extended.size.or(Some(size)))?,
                mtime: extended.mtime.unwrap_or_else(|| {
                    let mtime = number(&block[136..148]);
                    mtime.and_then(|at| i64::try_from(at).ok()).unwrap_or(0)
                }),
                link: extended
                    .link
                    .or(long_link)
                    .unwrap_or_else(|| text(&block[157..257])),
            };
            self.left = entry.size;
            self.padding = padded(entry.size);
            return Ok(Some(entry));
        }
    }

    /// the current entry's data, 0 at its end; whatever is not read is skipped by `next`
    pub fn data(&mut self, buffer: &mut [u8]) -> Result<usize> {
        let most = self.left.min(buffer.len() as u64) as usize;
        if most == 0 {
            return Ok(0);
        }
        match self.some(&mut buffer[..most])? {
            0 => Err(TRUNCATED),
            read => {
                self.left -= read as u64;
                Ok(read)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(name: &str, kind: Kind, link: &str, size: u64, mtime: i64) -> Vec<u8> {
        let mut out = Vec::new();
        let header = Header {
            name,
            kind,
            link,
            mode: 0o644,
            size,
            mtime,
        };
        write_header(&mut out, &header).unwrap();
        out
    }

    #[test]
    fn long_unicode_and_huge_headers_round_trip() {
        let long = format!("{}\u{fc}n\u{ef}code.txt", "a/".repeat(80));
        let up = format!("{}t", "../".repeat(40));
        let mut data = header(&long, Kind::File, "", 1, 1_700_000_000);
        data.push(b'x');
        write_padding(&mut data, 1).unwrap();
        data.extend(header("l", Kind::Symlink, &up, 0, -5));
        data.extend(header("big", Kind::File, "", 10 << 30, 0));
        let mut reader = Reader::new(&data[..]);
        let first = reader.next().unwrap().unwrap();
        assert_eq!(
            (first.name, first.size, first.mtime),
            (long, 1, 1_700_000_000)
        );
        let link = reader.next().unwrap().unwrap();
        assert_eq!((link.kind, link.link, link.mtime), (Kind::Symlink, up, -5));
        assert_eq!(reader.next().unwrap().unwrap().size, 10 << 30);
    }

    #[test]
    fn a_header_is_the_same_bytes_as_from_the_typescript_cli() {
        let block = header("src/main.rs", Kind::File, "", 29, 1_700_000_000);
        assert_eq!(block.len(), BLOCK);
        assert_eq!(&block[..12], b"src/main.rs\0");
        assert_eq!(
            &block[100..157],
            b"0000644\x000001750\x000001750\x0000000000035\x0014524770400\x00010120\x00 0"
        );
        assert_eq!(&block[257..265], b"ustar\x0000");
    }

    /// a header of any type with any size field, and a checksum that fits
    fn raw(flag: u8, size: [u8; 12]) -> Vec<u8> {
        let mut block = header("a", Kind::File, "", 0, 0);
        block[156] = flag;
        block[124..136].copy_from_slice(&size);
        block[148..156].fill(b' ');
        let sum: u32 = block.iter().map(|byte| u32::from(*byte)).sum();
        block[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
        block
    }

    /// a directory with one extended header record
    fn pax(record: &str) -> Vec<u8> {
        let size = format!("{:011o}\0", record.len());
        let mut data = raw(b'x', size.as_bytes().try_into().unwrap());
        data.extend(record.as_bytes());
        write_padding(&mut data, record.len() as u64).unwrap();
        data.extend(header("a", Kind::Dir, "", 0, 0));
        data
    }

    #[test]
    fn numbers_no_archive_can_mean_are_refused_and_none_panics() {
        let huge = |last: [u8; 9]| {
            let mut size = [0; 12];
            size[0] = 0x80;
            size[3..].copy_from_slice(&last);
            size
        };
        for data in [
            raw(b'0', huge([1, 0, 0, 0, 0, 0, 0, 0, 0])),
            raw(b'0', huge([0, 255, 255, 255, 255, 255, 255, 255, 255])),
            raw(b'0', [0x81, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
            raw(b'x', *b"00004000001\0"),
            raw(b'g', *b"77777777777\0"),
            pax("29 size=18446744073709551615\n"),
            pax("30 size=184467440737095516150\n"),
        ] {
            let error = Reader::new(&data[..]).next().err();
            assert!(matches!(error, Some(TarError::Broken(_))), "{error:?}");
        }
        let entry = Reader::new(&pax("14 mtime=1e30\n")[..]).next().unwrap();
        assert_eq!(entry.unwrap().mtime, i64::MAX);
    }

    #[test]
    fn an_archive_cut_anywhere_is_truncated() {
        let mut data = header("a", Kind::File, "", 600, 0);
        data.extend([b'x'; 1024]);
        for end in [0, 100, 512, 700, 1536] {
            let mut reader = Reader::new(&data[..end]);
            let error = loop {
                match reader.next() {
                    Ok(Some(_)) => {}
                    Ok(None) => panic!("the end of a cut archive"),
                    Err(error) => break error,
                }
            };
            assert!(matches!(error, TarError::Truncated(_)), "{end}: {error:?}");
        }
        let mut reader = Reader::new(&[7; BLOCK][..]);
        assert!(matches!(reader.next(), Err(TarError::Broken(_))));
    }
}
