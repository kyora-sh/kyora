---
"@kyora-sh/sdk": patch
---

A command whose output callback, or the reader of its stream, took longer than the idle time (60 seconds by default) was taken for silent: the SDK reattached to it, or gave up with `stream_lost` although it was still running. That time no longer counts.
