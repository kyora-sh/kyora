---
"@kyora-sh/sdk": patch
---

Python: Ctrl-C in a blocking call raises `KeyboardInterrupt` as soon as the client's cleanup is done, and after 5 seconds at the latest. Before, it always took 5 seconds, also with nothing to clean up. A client closed right after it was made no longer fails with "Cannot close a running event loop".
