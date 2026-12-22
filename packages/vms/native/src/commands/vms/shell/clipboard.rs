use tokio_util::bytes::Bytes;

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;
const CAN: u8 = 0x18;
const SUB: u8 = 0x1a;
const OSC52: &[u8] = b"\x1b]52;";

/// OSC 52 (`ESC ] 52 ; … BEL`, or `… ESC \`) sets the clipboard of the terminal it reaches: what runs in the sandbox would write
/// yours. It is taken out of the output, also when it is split across messages; everything else passes byte for byte. It ends where a
/// terminal would end it: BEL, ST, CAN or SUB, or an ESC that starts something else.
#[derive(Default)]
pub struct ClipboardFilter(State);

enum State {
    /// this much of `OSC52` matched so far, held back until it is known
    Matched(usize),
    Inside,
    InsideAtEsc,
}

impl Default for State {
    fn default() -> Self {
        Self::Matched(0)
    }
}

impl ClipboardFilter {
    pub fn push(&mut self, chunk: Bytes) -> Bytes {
        if matches!(self.0, State::Matched(0)) && !chunk.contains(&ESC) {
            return chunk;
        }
        let mut shown = Vec::with_capacity(chunk.len() + OSC52.len());
        for &byte in &chunk {
            if matches!(self.0, State::InsideAtEsc) {
                // ST ends it; any other escape sequence ends it too, and is one of its own
                self.0 = State::Matched(usize::from(byte != b'\\'));
                if byte == b'\\' {
                    continue;
                }
            }
            let State::Matched(matched) = self.0 else {
                match byte {
                    BEL | CAN | SUB => self.0 = State::Matched(0),
                    ESC => self.0 = State::InsideAtEsc,
                    _ => {}
                }
                continue;
            };
            if byte == OSC52[matched] {
                self.0 = if matched + 1 == OSC52.len() {
                    State::Inside
                } else {
                    State::Matched(matched + 1)
                };
                continue;
            }
            shown.extend_from_slice(&OSC52[..matched]);
            self.0 = State::Matched(usize::from(byte == ESC));
            if byte != ESC {
                shown.push(byte);
            }
        }
        shown.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(chunks: &[&str]) -> String {
        let mut filter = ClipboardFilter::default();
        chunks
            .iter()
            .map(|chunk| {
                String::from_utf8(
                    filter
                        .push(Bytes::copy_from_slice(chunk.as_bytes()))
                        .to_vec(),
                )
                .unwrap()
            })
            .collect()
    }

    #[test]
    fn only_clipboard_writes_are_taken_out() {
        for (chunks, expected) in [
            (&["a\x1b]52;c;eA==\x07b"][..], "ab"),
            (&["a\x1b]52;;eA==\x1b\\b"], "ab"),
            (
                &["\x1b]5;x\x07\x1b]520;y\x07\x1b]8;;http://x\x1b\\"],
                "\x1b]5;x\x07\x1b]520;y\x07\x1b]8;;http://x\x1b\\",
            ),
            (&["\x1b", "]", "5", "x"], "\x1b]5x"),
            (&["\x1b\x1b]52;c;eA==\x07b"], "\x1bb"),
            (&["\x1b]52;c;abc\x18ok"], "ok"),
            (&["\x1b]52;c;abc\x1b[31mred"], "\x1b[31mred"),
            (&["\x1b]52;c;abc\x1b", "]52;c;def\x07ok"], "ok"),
            (&["\x1b]52;c;abc\x1b\x1b[31mred"], "\x1b\x1b[31mred"),
        ] {
            assert_eq!(shown(chunks), expected, "{chunks:?}");
        }
        let whole = "x\x1b[1mbold\x1b]52;c;aGVsbG8=\x1b\\y\x1b]0;title\x07z";
        for at in 0..=whole.len() {
            let halves = [&whole[..at], &whole[at..]];
            assert_eq!(shown(&halves), "x\x1b[1mboldy\x1b]0;title\x07z", "{at}");
        }
    }
}
