---
"kyora": patch
---

`kyora vms create --os windows --image windows-desktop` gets the Windows GPU desktop without `--stealth`, and `--display` on Windows needs only `--image windows-desktop`. `--stealth` is the Linux GPU desktop; `--os windows --stealth` still selects the Windows one.
