/// ssh's escapes: `~` right after a newline (or first thing) starts one
pub struct Escapes {
    at_line_start: bool,
    tilde: bool,
}

#[derive(Debug, Default, PartialEq)]
pub struct Typed {
    /// what goes to the session
    pub send: Vec<u8>,
    pub detach: bool,
    pub help: bool,
}

impl Default for Escapes {
    fn default() -> Self {
        Self {
            at_line_start: true,
            tilde: false,
        }
    }
}

impl Escapes {
    pub fn push(&mut self, keys: &[u8]) -> Typed {
        let mut typed = Typed::default();
        for &key in keys {
            if std::mem::take(&mut self.tilde) {
                match key {
                    b'.' => {
                        typed.detach = true;
                        break;
                    }
                    b'?' => {
                        typed.help = true;
                        continue;
                    }
                    // `~~` is one `~`; `~` and anything else is both
                    b'~' => {
                        typed.send.push(b'~');
                        self.at_line_start = false;
                        continue;
                    }
                    _ => typed.send.push(b'~'),
                }
            } else if key == b'~' && self.at_line_start {
                self.tilde = true;
                continue;
            }
            typed.send.push(key);
            self.at_line_start = matches!(key, b'\r' | b'\n');
        }
        typed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tilde_escapes_only_after_a_newline_also_across_chunks() {
        let mut escapes = Escapes::default();
        for (keys, send, detach, help) in [
            ("~", "", false, false),
            ("?", "", false, true),
            ("~~a~.", "~a~.", false, false),
            ("\r~x\r", "\r~x\r", false, false),
            ("~~", "~", false, false),
            ("b\n~", "b\n", false, false),
            (".never sent", "", true, false),
        ] {
            let typed = Typed {
                send: send.into(),
                detach,
                help,
            };
            assert_eq!(escapes.push(keys.as_bytes()), typed, "{keys:?}");
        }
    }
}
