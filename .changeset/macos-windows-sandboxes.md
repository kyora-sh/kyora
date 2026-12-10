---
"kyora": minor
"@kyora-sh/sdk": minor
---

macOS and Windows sandboxes: `--os macos|windows` on `kyora vms create` and `kyora vms run`, and `os` on the SDKs' create request and sandbox, for accounts they are enabled for. `--compute NAME` on `create` and `run` names a kyora cloud compute tier where tiers are on. The error catalogs gain `macos_not_enabled`, `macos_unsupported`, `windows_not_enabled` and `windows_unsupported`. `kyora vms exec` and `run` also end cleanly when the sandbox no longer exists and say why it ended, and `run` names the missing and the fetched paths when an `--out` is missing.
