---
"kyora": patch
---

The size of a download in `kyora vm pull --json` and `kyora vm run --json` could be a little too small: the padding after the end of the archive was not counted when it arrived late. The files were complete.
