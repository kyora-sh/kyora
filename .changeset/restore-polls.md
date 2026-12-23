---
"@kyora-sh/sdk": patch
---

Rust and Java: `retry` and `headers` on a snapshot's create or restore apply only to the request that starts it, as in the other SDKs, and the polls after it use the client's retry settings. Before, one lost poll ended a restore made with `retry` off and deleted its sandbox.
