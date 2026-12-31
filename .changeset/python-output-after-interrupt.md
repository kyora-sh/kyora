---
"@kyora-sh/sdk": patch
---

Python: `exec.stream` no longer loses a piece of a command's output when a read of it is interrupted. With `Kyora` that is a Ctrl-C, with `AsyncKyora` a cancel, which is also how `asyncio.wait_for` ends a read at its timeout. Your next read gets that piece.
