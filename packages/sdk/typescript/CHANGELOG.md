# @kyora-sh/sdk

## 0.5.0

### Minor Changes

- 95ae50e: Python: the client now runs on the Rust SDK, with the same public API. What you may notice:
  
  - It needs CPython on Linux, macOS or Windows, on x64 or arm64. Elsewhere, for example on PyPy, `kyora==0.4.2` is the last version that installs.
  - Patching `httpx` in your own tests no longer reaches the SDK. Pass a client of your own as `http_client=` instead.
  - Certificates are checked more strictly, and a file or folder of certificates with OpenSSL's trust settings (`BEGIN TRUSTED CERTIFICATE`) is refused: name one with plain certificates.
  - If you close a response of `kyora.call` while you read it, the read raises `httpx.ReadError`. The same goes for closing a client that has no `http_client` of your own. Until now you still got what had already arrived.
  - `ByteStream` is made by the SDK; its constructor changed, its methods did not.
  - Where a server's error repeats your token, the message and `error.body` read `[token]` instead.
  - `objects.get` and `objects.get_stream` read an object that was put together from several gzip files, as `cat a.gz b.gz` does, to its end. Until now you got the first part only, without an error.
  - With the SDK's own HTTP client, downloads take less time, and their chunks have other sizes than before.
  - With the SDK's own HTTP client, a create or restore that reaches its deadline, or whose own callback raises, now raises at once. Its sandbox is deleted in the background, and `close()` and the end of the program wait for that, up to 30 seconds. After any other failure the call still waits for the delete, but no longer than its deadline.

### Patch Changes

- 7c9e7ab: Rust: when a call is cancelled and kyora is too busy to cancel its command (429), the SDK asks again. Until now it asked once, and the command could run on.
- c6d72aa: Rust: reading the output of a command takes less CPU time, most of all when it comes in large chunks.
- f7405d5: Python: `exec.stream` no longer loses a piece of a command's output when a read of it is interrupted. With `Kyora` that is a Ctrl-C, with `AsyncKyora` a cancel, which is also how `asyncio.wait_for` ends a read at its timeout. Your next read gets that piece.
- b514143: Rust: a download whose data all came before the deadline ends normally, also when you read its end after the deadline. Until now that was a timeout.
- 52c9221: The CLI's downloads and the Python wheels bring a file `LICENSE-THIRD-PARTY` with the licenses of the software in their binaries. The `NOTICE` of the Python package no longer names software that isn't in it.

## 0.4.2

### Patch Changes

- 18c3c55: Rust: `objects().head()` gives the size of an object stored with `Content-Encoding: gzip` also in an app where another dependency turns on reqwest's `gzip`. It was 0 there. Downloads arrive as they are stored in such an app too, as in any other Rust app. Until now they were decoded there.
- c655fd3: Rust: a call that is cancelled or runs out of time just as its answer arrives no longer loses what the answer names: a queue ticket, a sandbox, an upload or a command. The usual cleanup then applies to it, and a create that has its sandbox by then returns it.
- 6937789: Rust: a download whose connection breaks hands out what came before, and then reports the error. An archive with a modification time that is infinite or not a number is a `bad_response`.
- 90f753b: Rust: a create, restore or upload that is dropped outside of its Tokio runtime, for example on another thread, now takes back its queue ticket, its sandbox or its unfinished upload in that runtime, as long as that runtime still runs. Before, nothing took them back.
- 3428198: Python: Ctrl-C in a blocking call raises `KeyboardInterrupt` as soon as the client's cleanup is done, and after 5 seconds at the latest. Before, it always took 5 seconds, also with nothing to clean up. A client closed right after it was made no longer fails with "Cannot close a running event loop".
- f0c04ad: Rust and Java: `retry` and `headers` on a snapshot's create or restore apply only to the request that starts it, as in the other SDKs, and the polls after it use the client's retry settings. Before, one lost poll ended a restore made with `retry` off and deleted its sandbox.
- 119b28a: Large uploads from a stream need less memory: one of 200 MiB held up to 256 MiB at once, now less than 100 MiB, which fits in a Cloudflare Worker. A stream that fails after its upload was aborted no longer causes an unhandled rejection.
- 22c69cc: Works in Cloudflare Workers. Every request failed there with `network_error` ("Illegal invocation").
- 8faf00e: A command whose output callback, or the reader of its stream, took longer than the idle time (60 seconds by default) was taken for silent: the SDK reattached to it, or gave up with `stream_lost` although it was still running. That time no longer counts.

## 0.4.1

### Patch Changes

- f53ae9c: Python SDK
  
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
- b34a403: Classify unknown error codes such as `constructor` by HTTP status.
- b34a403: - Expose the SDK's default operation timeouts as `DEFAULT_TIMEOUTS`.
  - Preserve HTTP status and retry behavior on interrupted error bodies. Honor cancellation and deadlines and cap error reads at 30 seconds on otherwise unbounded streams.
  - Report interrupted downloads as `network_error` immediately, preserving the first failure, cancellation or deadline expiry while a reader pauses.
  - Cancel redirect bodies and omit redirect destinations from diagnostics, including encoded credentials.
  - Classify unknown server error codes by HTTP status even when they match SDK error names.
  - Reject queue placements without a sandbox id and malformed queued tickets even when an id is present.
  - Reject empty organization scopes on token calls through the returned promise, including token creation.
  - Report an invalid upload path through the promise `files.upload` returns.
  - Expose `KyoraTypeError` and `KyoraRangeError` for local argument errors.
  - Retry interrupted error responses during exec recovery by id or key and include the command id, key and offsets on terminal SDK errors.
  - Apply `maxRetryAfterMs` to exec recovery and return local exec validation errors without entering recovery. Preserve recovery details if a started frame contains an invalid command id.
  - Accept custom headers on typed raw calls and give input headers precedence regardless of casing.
  - Reject empty or blank queue tickets and require a valid ticket on HTTP 202 queue polls. Stop polling on nonretryable HTTP errors without an API code, including plain-text 4xx responses.
  - Honor retry delays on queue polls and keep recovering ambiguous exec starts under the same key.
  - Reject unknown raw operation ids and empty exec keys before sending a request.
  - Ignore non-object exec frames and reject malformed cancellation responses, including non-boolean `running` flags.
  - Reject invalid object lengths and malformed upload ids or part receipts, aborting known uploads.
  - Preserve the response status on malformed bucket deletion and multipart responses.
  - Reject bucket deletion progress that contradicts HTTP 200 or 202.
  - Honor a `timeoutMs` longer than the client's on each request of a bucket deletion.

## 0.4.0

### Minor Changes

- b7e4299: The CLI and SDKs now default to `https://api.kyora.sh`, and existing CLI logins carry over. Set `KYORA_VMS_URL` to override the default API host.

## 0.3.0

### Minor Changes

- 4e50ebf: `sandboxes.create` and `snapshots.restore` take `onReplayed` (Python: `on_replayed`), called once the create answers its sandbox or its ticket (never for an error) with that answer's `Idempotent-Replayed` header. It is `true` when the answer is a create that an earlier request under the same key started, `false` when this call's request made it, and `null` (Python: `None`) when kyora doesn't say. A restore under your own `idempotencyKey` (Python: `idempotency_key`) now destroys a sandbox whose wait fails when kyora says this call made it. It still never destroys one that is replayed or one kyora says nothing about. Both SDKs apply the same ownership rule when a callback fails after a sandbox or queue ticket is returned. The vendored API spec includes the `Idempotent-Replayed` response header.
- 04b5f4a: macOS and Windows sandboxes: `--os macos|windows` on `kyora vms create` and `kyora vms run`, and `os` on the SDKs' create request and sandbox, for accounts they are enabled for. The error catalogs gain `macos_not_enabled`, `macos_unsupported`, `windows_not_enabled` and `windows_unsupported`. `kyora vms exec` and `run` also end cleanly when the sandbox no longer exists and say why it ended, and `run` names the missing and the fetched paths when an `--out` is missing.
- 3c43cda: `kyora.pages` publishes a bucket prefix as a static site (`publish`, which repoints a page you hold at once), and lists, gets, deletes and logs in to pages. `kyora.domains` serves one of your public URL names or public pages on a hostname of yours (`create`, with the DNS records to add), and lists, gets and deletes domains. A delete answers `false` when the page or domain was already gone. The same helpers land in the Python SDK.
  
  Breaking in both SDKs: `CreateDomainRequest` needs `hostname` and exactly one of `label` (one of your public URL names) or `page` (one of your pages), and refuses unknown fields. If you passed `name`, pass `label` or `page` instead.
- f9c5752: `kyora.storage` covers object storage: `buckets` (list, create, in the client's `region` unless the call names one, get, delete, and CORS with `cors`, `setCors`, `clearCors`; a `force` delete removes the bucket's objects first, calling again until kyora answers it deleted), `objects` (list a page or `iterate` every object under a prefix, `get` the bytes, `getStream`, `head`, `put` one PUT up to 64 MiB and a multipart upload past that, aborted if any part fails, `delete`, and `presign` a URL), `keys` (S3 keys: list, create, revoke) and `audit()`. The same helpers land in the Python SDK (`set_cors`, `clear_cors`, `get_stream`). Python's `files.upload_tar` now sends a `memoryview` of wider items (a `cast("I")` view, say) byte for byte instead of misreading its parts.

### Patch Changes

- 7a8c0c6: A refusal the API marks `retryable: false` under a code that is usually transient (for example a `503 no_capacity` for a lifetime no machine allows) is now treated as final. The CLI prints the server's own advice without appending its generic capacity hint ("ask for less or retry later"). Both SDKs class it as `limit` instead of `transient` (Python: a `LimitError`), with `retryable` false, so code that retries transient errors leaves it alone.

## 0.2.0

### Minor Changes

- 197178f: Private networks on kyora cloud. The CLI gains `kyora vms networks create <name> --cidr <cidr>`, `ls`, `show <id|name>` and `rm <id|name>`, and `--private-network ID[:IP]` (repeatable) on `create`, `run` and `new` joins a sandbox to one or more networks, optionally at a fixed IPv4 address. Both SDKs gain `networks.list`, `create`, `get` and `delete`, and their create requests take `privateNetwork` / `privateNetworks` (Python: `private_network` / `private_networks`); a sandbox reports the networks it is a member of. Private networks are enabled per account: until then these calls fail with `privnet_not_enabled`, whose message says how to get them, and the CLI prints it as it comes.
- 33b4ed1: Account secrets in the TypeScript and the Python SDK: `kyora.secrets` lists, gets, creates, rotates and deletes secrets (never their values), and creates, updates and deletes their bindings (code in a sandbox created with `proxySecrets` sends its request to kyora's egress broker at `$KYORA_EGRESS_URL/<binding id>/<path>`, which adds the secret and passes it on to the binding's host; a request sent straight to the host gets nothing added) and deliveries (sandboxes receive it as an env variable or a file). A sandbox create takes `secrets` (the deliveries it receives) and `proxySecrets` (Python: `proxy_secrets`), and the error catalog gains `delivery_exists`, `not_deliverable`, `secret_changed`, `secret_exists` and `secret_not_delivered`.

### Patch Changes

- 8b3a594: The README spells out the exec output callback's contract, in the TypeScript and the Python SDK alike: `onOutput(stream, chunk)` (Python: `on_output`), on `run` and on `exec.attach`, gets `"stdout"` or `"stderr"` and the bytes as they arrive; an async callback is awaited before the next chunk; output past `maxOutputBytes` (Python: `max_output_bytes`) still reaches it; a reattach never hands a chunk over twice, and output dropped while nothing was attached is marked in `truncated`; a throw ends the call at once while the command keeps running.

## 0.1.1

### Patch Changes

- 2893bcf: `snapshots.restore` no longer destroys a sandbox it may not own: with your own `idempotencyKey` (Python: `idempotency_key`) the create can answer a sandbox an earlier restore under that key made, so when the wait for it fails (a failed sandbox, the deadline, an abort) the sandbox is left running and the error carries its id in `sandboxId` (Python: `sandbox_id`). A restore under the SDK's own key still destroys a sandbox whose wait fails. A key given as an `Idempotency-Key` header, in any casing, now counts as yours on every create and is sent once, instead of next to a generated one; a header and `idempotencyKey` that disagree are a usage error (TypeError; Python: ValueError) before anything is sent. The same fix lands in the Python SDK.

## 0.1.0

### Minor Changes

- 2748e8b: `@kyora-sh/sdk`, the first kyora SDK for TypeScript (Node 20.3+ and Bun, no runtime dependencies), generated from the kyora API's OpenAPI document: a `Kyora` client with a token, base URL and default region; `sandboxes` (create with automatic idempotency keys and the create queue, get, list and iterate by labels with cursors, update, delete), `exec` (run with a typed result, reattach by id or key, cancel), `files` (upload and download as tar, multipart above 64 MiB), `snapshots` (create, list, restore), `ports` and `tokens`; one `KyoraError` with `code`, `status`, `class`, `retryable` and `retryAfterMs` from the API's error catalog; retries that honour Retry-After within each call's deadline or AbortSignal; and `call()` for any other operation.
