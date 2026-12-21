---
"kyora": patch
---

Signing in no longer deletes a login saved for the other kyora cloud host: with logins for both `api.kyora.sh` and `cloud.kyora.sh`, each command uses its own host's, and with one it is used for both. Logins to other servers keep their org tokens as before, and a logout during `kyora vms org use` is no longer undone.
