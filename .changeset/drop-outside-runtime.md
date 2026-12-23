---
"@kyora-sh/sdk": patch
---

Rust: a create, restore or upload that is dropped on a thread outside of its Tokio runtime, for example after `block_on` came back early, no longer leaves its queue ticket, its sandbox or its unfinished upload behind.
