---
"@kyora-sh/sdk": patch
---

Rust: when a call is cancelled and kyora is too busy to cancel its command (429), the SDK asks again. Until now it asked once, and the command could run on.
