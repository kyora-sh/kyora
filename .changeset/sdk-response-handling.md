---
"@kyora-sh/sdk": patch
---

- Expose the SDK's default operation timeouts as `DEFAULT_TIMEOUTS`.
- Propagate cancellation, timeouts and interrupted reads while reading error responses.
- Reject unknown raw operation ids and empty exec keys before sending a request.
- Ignore non-object exec frames and reject malformed cancellation responses.
- Reject invalid object lengths and malformed upload ids or part receipts, aborting known uploads.
- Preserve the response status on malformed bucket deletion and multipart responses.
