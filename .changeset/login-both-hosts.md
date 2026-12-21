---
"kyora": patch
---

Signing in or switching orgs no longer loses saved tokens when `credentials.json` has logins for both `api.kyora.sh` and `cloud.kyora.sh`. Logins to other servers keep their org tokens as before, and a logout during `kyora vms org use` is no longer undone.
