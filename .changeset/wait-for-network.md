---
"kyora": patch
---

`kyora vms run`, `exec`, `push` and `pull` now wait up to 35 minutes for a local network or DNS outage to clear. If `run` loses the command's result, it keeps the VM and prints how to fetch any requested outputs.
