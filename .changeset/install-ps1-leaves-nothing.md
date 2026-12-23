---
"kyora": patch
---

`install.ps1` no longer leaves its temporary files behind when Windows or a virus scanner still holds one of them for a moment: it tries for up to 5 seconds to remove them.
