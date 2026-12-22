use crate::core::redact::redact;

/// bytes kept in front of a tail, so that a credential cut at its start is still recognised and taken out whole
const OVERLAP: usize = 512;

/// the last `limit` bytes of a stream without credentials, and how many it had in all
pub struct Tail {
    limit: usize,
    kept: Vec<u8>,
    total: u64,
    clean: fn(&str) -> String,
}

/// as JavaScript's TextDecoder reads it: without the byte order mark
fn decoded(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)).into_owned()
}

/// a character cut at the start is dropped, not shown broken
fn cut_text(bytes: &[u8]) -> String {
    let is_rest = |byte: &&u8| **byte & 0xc0 == 0x80;
    decoded(&bytes[bytes.iter().take(3).take_while(is_rest).count()..])
}

fn last(bytes: &[u8], count: usize) -> &[u8] {
    &bytes[bytes.len().saturating_sub(count)..]
}

impl Tail {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            kept: Vec::new(),
            total: 0,
            clean: redact,
        }
    }

    pub fn push(&mut self, data: &[u8]) {
        self.total += data.len() as u64;
        self.kept.extend_from_slice(data);
        let most = self.limit + OVERLAP;
        if self.kept.len() > most * 2 {
            self.kept.drain(..self.kept.len() - most);
        }
    }

    pub fn total(&self) -> u64 {
        self.total
    }

    pub fn is_truncated(&self) -> bool {
        self.total > self.limit as u64
    }

    pub fn text(&self) -> String {
        let whole = self.total == self.kept.len() as u64;
        let read = if whole { decoded } else { cut_text };
        // cleaned with the overlap still in front, then cut to the limit
        let clean = (self.clean)(&read(&self.kept));
        if clean.len() > self.limit {
            cut_text(last(clean.as_bytes(), self.limit))
        } else {
            clean
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "planted-secret-0123456789";

    fn tail(limit: usize, pieces: &[&str]) -> Tail {
        let mut tail = Tail {
            clean: |text| text.replace(TOKEN, "[redacted]"),
            ..Tail::new(limit)
        };
        for piece in pieces {
            tail.push(piece.as_bytes());
        }
        tail
    }

    #[test]
    fn the_end_of_a_stream_is_kept() {
        let letters = tail(4, &["ab", "cd", "ef", "gh", "ij"]);
        assert_eq!(letters.text(), "ghij");
        assert_eq!((letters.total, letters.is_truncated()), (10, true));
        assert_eq!(tail(4, &["xxé€"]).text(), "€");
        assert_eq!(tail(10, &["\u{feff}a"]).text(), "a");
    }

    #[test]
    fn a_credential_the_cut_would_split_is_taken_out_whole() {
        let before = "a".repeat(100);
        let mut split = tail(20, &[&before, TOKEN, "bbbbbbbbbb"]);
        assert_eq!(split.text(), "[redacted]bbbbbbbbbb");
        for _ in 0..40 {
            split.push("c".repeat(30).as_bytes());
        }
        split.push(&TOKEN.as_bytes()[..20]);
        split.push(format!("{}d", &TOKEN[20..]).as_bytes());
        assert!(split.text().ends_with("[redacted]d"));
    }
}
