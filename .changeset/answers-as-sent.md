---
"@kyora-sh/sdk": patch
---

Rust: `objects().head()` gives the size of an object stored with `Content-Encoding: gzip` also in an app where another dependency turns on reqwest's `gzip`. It was 0 there. Downloads arrive as they are stored in such an app too, as in any other Rust app. Until now they were decoded there.
