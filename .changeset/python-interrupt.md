---
"@kyora-sh/sdk": patch
---

Python: Ctrl-C in a blocking call raises `KeyboardInterrupt` as soon as the call has cleaned up. Before, it always took 5 seconds.
