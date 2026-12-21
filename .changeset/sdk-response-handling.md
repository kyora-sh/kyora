---
"@kyora-sh/sdk": patch
---

- Expose the SDK's default operation timeouts as `DEFAULT_TIMEOUTS`.
- Preserve HTTP status and retry behavior on interrupted error bodies. Honor cancellation and deadlines and cap error reads at 30 seconds on otherwise unbounded streams.
- Report interrupted download streams as typed network errors and redact tokens from redirect diagnostics.
- Reject queue placements without a sandbox id and empty organization scopes on token calls.
- Expose `KyoraTypeError` and `KyoraRangeError` for local argument errors.
- Retry interrupted reattach error responses within the recovery window and include the command id, key and offsets on terminal SDK errors.
- Reject empty or blank queue tickets and require a valid ticket on HTTP 202 queue polls. Stop polling on nonretryable HTTP errors without an API code, including plain-text 4xx responses.
- Honor retry delays on queue polls and keep recovering ambiguous exec starts under the same key.
- Reject unknown raw operation ids and empty exec keys before sending a request.
- Ignore non-object exec frames and reject malformed cancellation responses.
- Reject invalid object lengths and malformed upload ids or part receipts, aborting known uploads.
- Preserve the response status on malformed bucket deletion and multipart responses.
