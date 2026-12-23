---
"@kyora-sh/sdk": patch
---

Rust: `retry` and `headers` on `snapshots().restore` and `snapshots().create` apply to the create only, as in the other SDKs, and the polls after it use the client's retry settings. Before, one lost poll with retries off ended a restore and deleted its sandbox.
