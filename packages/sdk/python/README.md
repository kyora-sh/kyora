# kyora

The kyora API for Python: create sandboxes, run commands in them, move files in and out, snapshot and restore them, expose their ports and manage tokens. Typed from the API's OpenAPI document (pydantic models), with typed errors, retries that honour `Retry-After`, automatic idempotency keys and a deadline on every call that waits. A blocking client, `Kyora`, and an asyncio one, `AsyncKyora`, with the same methods.

## Install

```bash
pip install kyora
# or
uv add kyora
```

CPython 3.10 or later on Linux, macOS and Windows, each on x64 and arm64 (3.11 or later on Windows on arm64, 3.14 or later without the GIL). Elsewhere, for example on PyPy, `kyora==0.4.1` is the last version that installs. Depends on `certifi`, `httpx` and `pydantic`.

```python
from kyora import Kyora

kyora = Kyora(token="kyora_...", region="eu")
```

`token` defaults to `KYORA_TOKEN`. `base_url` defaults to `KYORA_VMS_URL` when set, then `https://api.kyora.sh`. `region` is where creates and restores go when they name none; without it kyora picks. A scoped token (see `tokens.create`) is the usual choice for a service: it can be limited to labels, regions, sizes and a number of sandboxes. Close a client with `close()` (`aclose()` for `AsyncKyora`) or use it as a context manager. `http_client=` takes an `httpx.AsyncClient` of your own, for example one with a mock transport in tests; the SDK doesn't close it.

## Example: a document agent sandbox

An agent gets a fresh sandbox per document: the document goes in, a command processes it, the result comes out, and the sandbox is destroyed.

```python
from pathlib import Path

from kyora import Kyora, KyoraError, LimitError

kyora = Kyora()


def process_document(name: str, document: bytes) -> str:
    sandbox = kyora.sandboxes.create(
        {"vcpus": 2, "memory_mb": 4096, "network": "none", "ttl_seconds": 900, "labels": {"app": "doc-agent"}},
        timeout=60,
    )
    try:
        kyora.files.upload(
            sandbox.id,
            {
                f"inbox/{name}": document,
                "extract.sh": "#!/bin/sh\nset -e\nmkdir -p out\nwc -w inbox/* > out/summary.txt\n",
            },
        )
        result = kyora.exec.run(
            sandbox.id, {"cmd": ["sh", "extract.sh"], "cwd": "/work", "timeout_seconds": 300}, timeout=330
        )
        if result.exit_code != 0:
            raise RuntimeError(f"extract failed ({result.exit_code}): {result.stderr.decode()}")
        return kyora.files.read(sandbox.id, "/work/out/summary.txt").decode()
    finally:
        kyora.sandboxes.delete(sandbox.id)


try:
    print(process_document("contract.pdf", Path("contract.pdf").read_bytes()))
except LimitError as error:
    print("over a quota or token limit; try later:", error.code)
except KyoraError as error:
    if not error.retryable:
        raise
    print(f"try again in {error.retry_after or 1} s:", error.code)
```

The same with `AsyncKyora`:

```python
import asyncio

from kyora import AsyncKyora


async def main() -> None:
    async with AsyncKyora() as kyora:
        sandbox = await kyora.sandboxes.create({"vcpus": 2, "labels": {"app": "doc-agent"}})
        try:
            result = await kyora.exec.run(sandbox.id, {"cmd": ["uname", "-a"]})
            print(result.stdout.decode())
        finally:
            await kyora.sandboxes.delete(sandbox.id)


asyncio.run(main())
```

Request bodies are a model from `kyora.models` (`CreateSandboxRequest(...)`) or a dict, with snake_case or wire (camelCase) keys; only the fields you set are sent, and a field the API doesn't know is refused before anything is sent. Answers are models (`Sandbox`, `Snapshot`, ...) with snake_case attributes. Files upload under `/work` unless `dest` says otherwise.

## Errors

Every failure is a `KyoraError`, of the subclass its class names (`TransientError`, `LimitError`, `ConflictError`, `NotFoundError`, `AuthError`, `InvalidRequestError`, `UnavailableError`):

| field | |
| --- | --- |
| `code` | the API's error code (`no_capacity`, `quota_exceeded`, `name_taken`, ...), or one of the SDK's own: `timeout`, `network_error`, `bad_response`, `stream_lost`, `exec_error` |
| `status` | the HTTP status, 0 when nothing answered |
| `class_` | `transient`, `limit`, `conflict`, `not_found`, `auth`, `invalid` or `unavailable` |
| `retryable` | the same request can succeed later |
| `retry_after` | the least wait kyora asked for, in seconds, when it did |

`class_` and `retryable` come from the API's error catalog (`ERROR_CODES`), per status where a code's retryability depends on it. A code newer than the SDK is classed by its status. An answer's own `retryable` in its body overrides the catalog: `retryable: false` on a code the catalog calls `transient` makes it a `LimitError`, and nothing retries it. Branch on `code` or the class, never on the message. A `limit` error (a quota, a token's constraints, a full queue) is its own class so a caller can park the work instead of retrying it. An answer that doesn't match the API's schema is a `bad_response`. After an exec starts, a terminal SDK error is catchable both by its usual class and by `ExecDetachedError`, which carries `exec_id`, `key` and `offsets`.

## Retries and deadlines

A call that fails with a retryable error is repeated, up to 4 tries, after the `Retry-After` kyora sends (or a backoff from 0.25 s). Only requests that are safe to repeat are: reads, `PUT`, `PATCH` and `DELETE`, and creates, which carry an `Idempotency-Key` (a fresh one per call unless you pass `idempotency_key`) so a repeat never creates twice. Other writes are repeated only after a 429.

Every call takes `timeout` (seconds) and `deadline` (epoch seconds or an aware `datetime`). The bound covers the whole call, waits and retries included. A `Retry-After` that would end past it is not slept: the call raises that error at once, with its `retry_after`, so a caller with a few seconds to spare can decide for itself. Calls that don't stream default to 30 s (`timeout` on the client changes it), creates to 2 min, and the helpers that wait for a state (a snapshot ready, a restore running) to an hour. `retry=False` makes one try; `retry=Retry(max_attempts=..., base_delay=..., max_delay=..., max_retry_after=...)` tunes it, per client or per call. A call inherits the client's retry settings for fields it omits. `kyora.DEFAULT_TIMEOUTS` lists the time limits in seconds, with `None` for unbounded operations. To stop an `AsyncKyora` call, cancel its task; a blocking call stops on Ctrl-C. A create or restore that reaches its deadline raises at once and deletes a sandbox it already has in the background; `close()` and the end of the program wait for that, up to 30 seconds. Over an `http_client` of your own, and in a process that `multiprocessing` started, it waits for that delete before it raises, up to 5 seconds for a create and 30 for a restore. A create cut short by its deadline or a cancellation may still have made its sandbox: pass your own `idempotency_key`, and the same create with the same key answers that sandbox instead of making another.

## Sandboxes

```python
sandbox = kyora.sandboxes.create({"vcpus": 4, "labels": {"run": "42"}})
kyora.sandboxes.get(sandbox.id)
kyora.sandboxes.update(sandbox.id, {"ttl_seconds": 7200})
kyora.sandboxes.delete(sandbox.id)  # False when it was already gone

# one page at a time
page = kyora.sandboxes.list(labels={"run": "42"}, limit=100)
more = kyora.sandboxes.list(labels={"run": "42"}, cursor=page.next_cursor) if page.next_cursor else None

# or every match (`async for` on AsyncKyora)
for found in kyora.sandboxes.iterate(labels={"run": "42"}):
    kyora.sandboxes.delete(found.id)
```

Set `wait` in seconds to queue a create when capacity is full. `on_queued` sees each ticket. The SDK cancels the ticket if the wait fails or you cancel. If you supply an idempotency key it only cancels when `Idempotent-Replayed` is `false` on the create response. Otherwise another caller may still be waiting on that ticket. The same ownership rule applies to removing a new sandbox if the replay callback fails.

`"os": "macos"` or `"os": "windows"` in the create boots a macOS (arm64) or Windows Server sandbox, for accounts kyora enabled it for (else `macos_not_enabled` or `windows_not_enabled`). Such a sandbox runs exec and file copies on network open; a field or size it can't serve fails with `macos_unsupported` or `windows_unsupported`. `sandbox.os` says which guest a sandbox runs (absent: Linux).

## Exec

```python
import sys

result = kyora.exec.run(
    sandbox.id,
    {"cmd": ["pytest", "-q"], "cwd": "/work", "env": {"CI": "1"}},
    on_output=lambda stream, chunk: getattr(sys, stream).buffer.write(chunk),
)
result.exit_code  # None when a signal ended it, see result.signal
result.timed_out  # the exec's timeout_seconds stopped it
result.stdout  # bytes; result.stderr too
result.truncated  # .stdout, .stderr: output the result is missing

# or the output as it arrives
with kyora.exec.stream(sandbox.id, {"cmd": ["make"]}) as stream:  # `async with` / `async for` on AsyncKyora
    for chunk in stream:
        print(chunk.stream, chunk.data)
print(stream.result.exit_code)
```

Every command runs resumable under an exec key (`key`, a fresh one unless you pass it). When the stream breaks, the command keeps running and `run` reattaches from the bytes it already has, for up to `reattach_window` (2 min). At its deadline `run` stops waiting and raises an `ExecDetachedError` with the command's `exec_id`, `key` and `offsets`; the command keeps running. Get the rest with `exec.attach(sandbox, exec_id, from_=offsets)`, or run the same request with the same `key` again, from another process too: kyora rejoins the running command instead of starting it twice. A stream that breaks before kyora named the command is found again by its key; one that started without an id is never sent again, so a command never runs twice. Cancelling the call cancels the command (`cancel_on_cancel=False` keeps it).

`on_output(stream, chunk)`, on `run` and on `exec.attach`, gets each piece of output as it arrives: `stream` is `"stdout"` or `"stderr"`, and `chunk` is `bytes` that may end mid-line or mid-UTF-8 character. An awaitable it returns (an `async def` callback on `AsyncKyora`) is awaited before the next chunk is read. Output past `max_output_bytes` (16 MiB per stream) is left out of the result but still reaches `on_output`. A reattach carries on after the last byte it saw, so no chunk comes twice; output the sandbox dropped while no stream was attached never reaches it, and `result.truncated` says so. If `on_output` raises, `run` raises that error at once, and the command keeps running (rejoin it under the `key` you passed, if you passed one). On `Kyora`, callbacks run on the client's own thread, so they must not call the blocking client back.

## Files

```python
kyora.files.upload(sandbox.id, {"src/main.py": source, "data.bin": data}, dest="/work/job")
kyora.files.upload_tar(sandbox.id, tar_bytes_or_file_or_chunks)  # above 64 MiB it goes up in parts
data = kyora.files.read(sandbox.id, "/work/out/report.json")
entries = kyora.files.download(sandbox.id, ["/work/out"])  # [TarEntry(name, type, mode, data, ...)]
with kyora.files.download_tar(sandbox.id, ["/work/out"]) as tar:  # the raw tar as it streams in
    for chunk in tar:
        ...
```

## Snapshots, ports and tokens

```python
snapshot = kyora.snapshots.create(sandbox.id, {"name": "deps-installed"})  # waits until ready
copy = kyora.snapshots.restore(snapshot.id, {"labels": {"run": "43"}})  # waits until running
for old in kyora.snapshots.iterate(labels={"run": "42"}):
    kyora.snapshots.delete(old.id)

port = kyora.ports.expose(sandbox.id, 8080, public=True)  # port.url
kyora.ports.unexpose(sandbox.id, port.label)

created = kyora.tokens.create(
    {
        "name": "doc-agent",
        "scopes": ["vms:read", "vms:write", "vms:exec"],
        "constraints": {"labels": {"app": "doc-agent"}, "max_sandboxes": 10},
    }
)
created.token  # the secret, shown once
```

A restore whose sandbox fails or runs out of time destroys it. Under your own `idempotency_key` (or `Idempotency-Key` header) the same key answers the sandbox an earlier restore with that key made, which may be another caller's, so the SDK destroys it only when kyora's `Idempotent-Replayed` header says this call's request made it (`on_replayed` gets `False`), never when the answer is replayed (`True`) or kyora doesn't say (`None`). Otherwise the error carries the sandbox's id in `sandbox_id` (a cancellation propagates as it is; `on_progress` has seen the sandbox by then), and destroying it is up to you.

## Object storage

```python
kyora.storage.buckets.create("site", region="eu")
kyora.storage.objects.put("site", "index.html", html, content_type="text/html")  # above 64 MiB it goes up in parts
page = kyora.storage.objects.list("site", prefix="assets/")  # ObjectPage(items, next_cursor, prefixes)
for obj in kyora.storage.objects.iterate("site"):
    print(obj.key, obj.size)
data = kyora.storage.objects.get("site", "index.html")  # or get_stream, or head for ObjectInfo(size, etag, ...)
signed = kyora.storage.objects.presign("site", {"key": "upload.bin", "method": "PUT", "ttl_seconds": 600})
kyora.storage.buckets.set_cors("site", ["https://example.com"])
created = kyora.storage.keys.create({"bucket": "site", "prefix": "build/", "access": "read"})
# Store created.key securely. It is returned only once.
```

## Pages and domains

```python
page = kyora.pages.publish({"name": "docs-site", "bucket": "site", "prefix": "build/42/", "public": True})  # page.url
kyora.pages.publish(
    {"name": "docs-site", "bucket": "site", "prefix": "build/43/", "public": True}
)  # repoints it at once

domain = kyora.domains.create("docs.example.com", page="docs-site")  # or label= for a public port name
domain.records  # the DNS records to add
```

`pages.delete` and `domains.delete` answer `False` when the page or domain was already gone. For a private page, `pages.login(name)` returns a one-time URL in `login_url`. Keep that URL private.

## Secrets

```python
secret = kyora.secrets.create(
    {"name": "example-api", "value": os.environ["EXAMPLE_API_KEY"], "hosts": ["api.example.com"]}
)
binding = kyora.secrets.create_binding(
    secret.id,
    {
        "host": "api.example.com",
        "injection": {"type": "header", "name": "authorization", "template": "Bearer {{secret}}"},
        "scope": {"labels": {"app": "doc-agent"}},
    },
)
agent = kyora.sandboxes.create({"labels": {"app": "doc-agent"}, "proxy_secrets": True})
# inside the sandbox: through the broker, the request reaches https://api.example.com/v1/items with the secret added
call = 'curl -sS -H "authorization: Bearer $KYORA_EGRESS_TOKEN" "$KYORA_EGRESS_URL/$BINDING/v1/items"'
kyora.exec.run(agent.id, {"cmd": ["sh", "-c", call], "env": {"BINDING": binding.id}})
```

The account's secrets, never their values. With a binding, code in a sandbox created with `proxy_secrets` sends its request to kyora's egress broker at `$KYORA_EGRESS_URL/<binding id>/<path>`, with `authorization: Bearer $KYORA_EGRESS_TOKEN` (both are in the sandbox's environment). The broker adds the secret and passes the request on to the binding's host, so the value never enters the sandbox; a request sent straight to the host gets nothing added. A delivery (`create_delivery`, for a secret created with `"sandbox": True`) puts it into sandboxes as an env variable or a file. They take a full token, and only the account's owners and admins write them.

## Private networks

```python
network = kyora.networks.create({"name": "backend", "cidr": "10.20.0.0/24"})
db = kyora.sandboxes.create({"private_network": {"id": network.id, "ip": "10.20.0.5"}})
app = kyora.sandboxes.create({"private_network": {"id": network.id}})  # reaches db at 10.20.0.5
kyora.networks.get(network.id)  # its members
kyora.networks.delete(network.id)  # once it has no members
```

Private networks are enabled per account; until then these calls fail with `privnet_not_enabled`, whose message says how to get them.

## Everything else

`kyora.call(operation_id, path=..., query=..., body=...)` sends any HTTP operation of the API with the same errors, retries and idempotency keys. JSON operations answer their parsed body; streamed, binary and HEAD ones the `httpx.Response` (on `AsyncKyora` still open: read it and `aclose()` it). Operations without a helper yet, the same as the TypeScript SDK's (`COVERAGE` lists every operation and its method or reason):

- computer use and live views: a later release; computer actions are HTTP, so `kyora.call()` works meanwhile, but live streams (`streamComputer`) are a WebSocket, which `call()` can't open (kyora answers `426 upgrade_required`)
- interactive terminals (`openTerminal`, a WebSocket too): a later release
- account images, built with the kyora CLI: a later release

## Versions

The SDK follows the API's `/v1` stability promise: additive changes only. `SPEC_VERSION` is the API version it was generated from, the same document as `@kyora-sh/sdk`'s, and both SDKs are released with the same version.

## Developing

```bash
uv run pytest
uv run ruff check && uv run ruff format --check
uv run scripts/generate.py          # src/kyora/_models.py, _error_codes.py, _operations.py from ../typescript/openapi.yaml
uv run scripts/generate.py --check  # fails when they are out of date
```

The generated files are committed. `tests/test_coverage.py` fails when an operation of the spec has neither a method nor an entry in `src/kyora/_coverage.py` saying why not yet, and when that split differs from the TypeScript SDK's `coverage.ts`. `tests/e2e` runs against a real kyora only with `KYORA_E2E=1` and `KYORA_TOKEN`.
