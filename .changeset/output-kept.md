---
"@kyora-sh/sdk": patch
---

Rust: a command's output that has half of a surrogate pair or invalid UTF-8 in it is no longer left out. It comes with U+FFFD in that place. A download whose connection breaks hands out all that came before it reports the error, and an archive with an infinite modification time is a `bad_response`.
