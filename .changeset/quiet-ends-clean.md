---
"kyora": patch
---

Ctrl-C during `kyora vm storage put` stops the upload and leaves nothing of it behind. A queued create whose answer is lost on the way asks for it again, and is cancelled if that fails, so that no sandbox runs on without your knowing of it. On Windows, Ctrl-C at the very end of `kyora vm create` no longer ends the command before it has printed the id of the sandbox.
