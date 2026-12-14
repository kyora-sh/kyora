---
"@kyora-sh/sdk": minor
---

`sandboxes.create` and `snapshots.restore` take `onReplayed` (Python: `on_replayed`), called once the create answers its sandbox or its ticket (never for an error) with that answer's `Idempotent-Replayed` header. It is `true` when the answer is a create that an earlier request under the same key started, `false` when this call's request made it, and `null` (Python: `None`) when kyora doesn't say. A restore under your own `idempotencyKey` (Python: `idempotency_key`) now destroys a sandbox whose wait fails when kyora says this call made it. It still never destroys one that is replayed or one kyora says nothing about. Both SDKs apply the same ownership rule when a callback fails after a sandbox or queue ticket is returned. The vendored API spec includes the `Idempotent-Replayed` response header.
