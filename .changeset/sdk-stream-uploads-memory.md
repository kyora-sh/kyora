---
"@kyora-sh/sdk": patch
---

Large uploads from a stream need less memory: one of 200 MiB held more than 250 MiB at once, now less than 100 MiB, which fits in a Cloudflare Worker. A stream that fails after its upload was aborted no longer causes an unhandled rejection.
