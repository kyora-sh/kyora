---
"@kyora-sh/sdk": patch
---

Python SDK

- Reject tokens ending with a newline and empty organization names before sending a request.
- Match header names case-insensitively to avoid duplicate request headers.
- Raise `network_error` for interrupted downloads and preserve the HTTP status when an error body breaks.
- Read one chunk ahead on bounded downloads so a disconnect during a pause keeps its error. A deadline reached first raises `timeout` on the next read.
- Limit error body reads to 30 seconds on otherwise unbounded calls.
- Replace unpaired surrogates in exec output with U+FFFD, redact tokens from stream errors and omit redirect destinations from errors.
- Classify server codes that match SDK error names by HTTP status, including retrying a server `timeout` on a retryable 503.
- Preserve the HTTP status and operation on malformed responses, including exec cancellation.
- Reject non-boolean `cancelled` and `running` fields in exec cancellation responses.
- Ignore new fields in secret scopes and injections on responses.
- Treat invalid base64 exec output as a stream break and resume from the last valid offsets.
- Recover repeated ambiguous exec starts using the original key.
- Reject invalid sandbox paths before trying exec recovery. Raise a plain validation error even when `exec.attach` receives nonzero offsets.
- Retry cut or stalled error responses during exec recovery by key or ID, respecting the client's `max_retry_after`.
- Catch terminal errors of a started exec by their usual class (such as `NotFoundError`) or by `ExecDetachedError` to access the command ID, key and offsets.
- Ignore malformed byte totals in exec exit frames.
- Close pending async generators when the blocking client shuts down.
- Honor Retry-After during queue recovery and ignore nonfinite delays.
- Reject blank queue tickets before callbacks and stop polling on nonretryable errors.
- Keep client retry settings for fields omitted by a per-call override. Passing `retry=Retry()` inherits all client settings. Set each field explicitly to restore its default.
- Send one-shot binary bodies only once in `call()`.
- Report unreadable object lengths as SDK errors.
- Apply the caller's timeout across all bucket deletion requests and reject deletion flags that contradict the HTTP status.
- Use `content_type` or its default `application/octet-stream` for both single and multipart object uploads, even with a custom Content-Type header.
- Reject empty upload ids and invalid part receipts before completing a file upload.
- Expose default time limits in seconds as `kyora.DEFAULT_TIMEOUTS`.
