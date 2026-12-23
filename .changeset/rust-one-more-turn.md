---
"@kyora-sh/sdk": patch
---

Rust: when many calls in one task are cancelled or run out of time at once, an answer that is already there is no longer lost, so the sandbox, upload or command it names gets its cleanup.
