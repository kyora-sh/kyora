---
"kyora": patch
---

When the network goes away without a word while `kyora vms exec` or `kyora vms run` follows a command, the reattach and the requests after it no longer wait up to 30 seconds for another connection that went away with it.
