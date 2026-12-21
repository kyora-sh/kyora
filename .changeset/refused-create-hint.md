---
"kyora": patch
---

The CLI now shows the error code and retry delay for HTTP 503 responses unrelated to VM capacity. Sandbox creates stop when the server asks for more than 10 seconds instead of retrying early.
