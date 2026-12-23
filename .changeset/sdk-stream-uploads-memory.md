---
"@kyora-sh/sdk": patch
---

Large uploads from a stream need less memory: one of 200 MiB held up to 256 MiB at once, now up to 96 MiB, which fits in a Cloudflare Worker. A stream that fails after its upload was aborted no longer causes an unhandled rejection.
