---
"kyora": patch
---

On Windows, `install.ps1` and `kyora update` no longer fail when a virus scanner holds the old or the new program for a moment: they try for up to 5 seconds to put the new one in place.
