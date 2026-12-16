---
"kyora": patch
---

`kyora vms run` and `kyora vms exec` now try to reconnect if the connection breaks after the server identifies the command but before the first line arrives.
