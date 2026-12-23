---
"@kyora-sh/sdk": minor
---

Python: the client now runs on the Rust SDK, with the same public API. What you may notice:

- Patching `httpx` in your own tests no longer reaches the SDK. Pass a client of your own as `http_client=` instead.
- Certificates are checked more strictly.
- Where a server's error repeats your token, the message and `error.body` read `[token]` instead.
- A slow `on_output` no longer counts as silence of the command.
- With the SDK's own HTTP client, a create or restore that reaches its deadline, or whose own callback raises, now raises at once. Its sandbox is deleted in the background, and `close()` and the end of the program wait for that, up to 30 seconds. After any other failure the call still waits for the delete, but no longer than its deadline.
