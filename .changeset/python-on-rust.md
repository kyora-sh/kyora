---
"@kyora-sh/sdk": minor
---

Python: the client now runs on the Rust SDK, with the same public API. What you may notice:

- It needs CPython on Linux, macOS or Windows, on x64 or arm64. Elsewhere, for example on PyPy, `kyora==0.4.2` is the last version that installs.
- Patching `httpx` in your own tests no longer reaches the SDK. Pass a client of your own as `http_client=` instead.
- Certificates are checked more strictly, and a file or folder of certificates with OpenSSL's trust settings (`BEGIN TRUSTED CERTIFICATE`) is refused: name one with plain certificates.
- If you close a response of `kyora.call` while you read it, the read raises `httpx.ReadError`. The same goes for closing a client that has no `http_client` of your own. Until now you still got what had already arrived.
- `ByteStream` is made by the SDK; its constructor changed, its methods did not.
- Where a server's error repeats your token, the message and `error.body` read `[token]` instead.
- `objects.get` and `objects.get_stream` read an object that was put together from several gzip files, as `cat a.gz b.gz` does, to its end. Until now you got the first part only, without an error.
- With the SDK's own HTTP client, downloads take less time, and their chunks have other sizes than before.
- With the SDK's own HTTP client, a create or restore that reaches its deadline, or whose own callback raises, now raises at once. Its sandbox is deleted in the background, and `close()` and the end of the program wait for that, up to 30 seconds. After any other failure the call still waits for the delete, but no longer than its deadline.
