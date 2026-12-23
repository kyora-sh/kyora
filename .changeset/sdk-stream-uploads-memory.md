---
"@kyora-sh/sdk": patch
---

Uploads from a stream need less memory: one of 200 MiB held more than 250 MiB at once, now less than 100 MiB, which fits in a Cloudflare Worker.
