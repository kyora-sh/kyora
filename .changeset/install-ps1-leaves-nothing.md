---
"kyora": patch
---

On Windows, `install.ps1` and a `kyora update` that fails no longer leave a temporary file behind when a virus scanner still holds it for a moment: they try for up to 5 seconds to remove it.
