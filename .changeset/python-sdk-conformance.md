---
"@kyora-sh/sdk": patch
---

Python SDK

- Reject tokens ending with a newline and empty organization names before sending a request.
- Match header names case-insensitively to avoid duplicate request headers.
- Raise `network_error` for interrupted downloads and preserve the HTTP status when an error body breaks.
- Limit error body reads to 30 seconds on otherwise unbounded calls.
- Replace unpaired surrogates in exec output with U+FFFD and redact tokens from stream and redirect errors.
- Preserve the HTTP status and operation on malformed responses, including exec cancellation.
- Ignore new fields in secret scopes and injections on responses.
- Treat invalid base64 exec output as a stream break and resume from the last valid offsets.
- Recover repeated ambiguous exec starts using the original key.
- Retry interrupted exec reattachments within the recovery window and keep the command ID, key and offsets on failure.
- Ignore malformed byte totals in exec exit frames.
- Close pending async generators when the blocking client shuts down.
- Honor Retry-After during queue recovery and ignore nonfinite delays.
- Reject blank queue tickets before callbacks and stop polling on nonretryable errors.
- Keep client retry settings for fields omitted by a per-call override. Passing `retry=Retry()` inherits all client settings. Set each field explicitly to restore its default.
- Send one-shot binary bodies only once in `call()`.
- Report unreadable object lengths as SDK errors.
- Reject empty upload ids and invalid part receipts before completing a file upload.
- Expose default time limits in seconds as `kyora.DEFAULT_TIMEOUTS`.
