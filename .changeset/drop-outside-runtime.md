---
"@kyora-sh/sdk": patch
---

Rust: a create, restore or upload that is dropped outside of its Tokio runtime, for example on another thread, now takes back its queue ticket, its sandbox or its unfinished upload in that runtime, as long as that runtime still runs. Before, nothing took them back.
