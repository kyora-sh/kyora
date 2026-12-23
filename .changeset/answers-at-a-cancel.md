---
"@kyora-sh/sdk": patch
---

Rust: a call that is cancelled or runs out of time just as its answer arrives no longer loses what the answer names: a queue ticket, a sandbox, an upload or a command. The usual cleanup then applies to it, and a create that has its sandbox by then returns it.
