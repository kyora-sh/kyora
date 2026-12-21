---
"@kyora-sh/sdk": patch
---

The Python SDK requires Pydantic 2.12 or later to preserve empty URL paths in responses.

- Reject tokens ending with a newline before sending a request.
- Preserve the HTTP status and operation on malformed responses, including exec cancellation.
- Ignore new fields in secret scopes and injections on responses.
- Treat invalid base64 exec output as a stream break and resume from the last valid offsets.
- Close pending async generators when the blocking client shuts down.
- Ignore nonfinite Retry-After delays.
- Keep client retry settings for fields omitted by a per-call override.
- Send one-shot binary bodies only once in `call()`.
- Report unreadable object lengths as SDK errors.
- Reject empty upload ids and invalid part receipts before completing a file upload.
- Expose default time limits in seconds as `kyora.DEFAULT_TIMEOUTS`.
