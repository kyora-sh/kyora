---
"kyora": patch
---

`kyora vm pull --json` always reports the whole size of a download: it could leave out the last few hundred bytes, the padding at the end of the archive. The files were complete.
