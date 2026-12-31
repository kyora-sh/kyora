"""Kyora, the blocking client: AsyncKyora run on an event loop of its own, in a daemon thread."""

from __future__ import annotations

import asyncio
import concurrent.futures
import threading
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine, Iterable, Iterator, Mapping
from typing import Any, Literal, TypeVar

import httpx
from typing_extensions import Unpack

from ._client import Archive, AsyncKyora, ByteStream, ObjectInfo, ObjectPage
from ._exec import ByteOffsets, ExecInput, ExecOptions, ExecResult, ExecStream, Output
from ._http import DEFAULT_RETRY, CallOptions, Retry, WaitOptions
from ._models import (
    Bucket,
    BucketCors,
    CreateNetworkRequest,
    CreateSandboxRequest,
    CreateSecretBindingRequest,
    CreateSecretDeliveryRequest,
    CreateSecretRequest,
    CreateSnapshotRequest,
    CreateStorageKeyRequest,
    CreateStorageKeyResponse,
    CreateTokenRequest,
    CreateTokenResponse,
    DeleteBucketResponse,
    Domain,
    Event,
    ExecCancelResponse,
    Health,
    LoginResponse,
    Me,
    Network,
    NetworkUpdateRequest,
    NetworkUpdateResponse,
    Object,
    Page,
    Port,
    PortWithSandbox,
    PresignRequest,
    PresignResponse,
    PublishPageRequest,
    PushFilesResponse,
    PutObjectResponse,
    QueueTicket,
    RegionList,
    ResolveResponse,
    RevokeStorageKeyResponse,
    RotateSecretRequest,
    Sandbox,
    SandboxStats,
    Secret,
    SecretBinding,
    SecretDelivery,
    Snapshot,
    StorageKey,
    Token,
    UpdateSandboxRequest,
    UpdateSecretGrantRequest,
    Usage,
)
from ._paging import ListOptions, ListPage
from ._tar import FileInputs, TarEntry

T = TypeVar("T")
SETTLE = 5.0
"""seconds a cancelled call, or the client's close, waits for cleanups to finish"""


class Portal:
    """an event loop in a thread of its own, and a way to run coroutines on it and wait; `drain` waits for
    the cleanups that calls leave running in the background"""

    def __init__(self, drain: Callable[[], Awaitable[None]] | None = None) -> None:
        self.drain = drain
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever, name="kyora", daemon=True)
        running = threading.Event()
        self.loop.call_soon(running.set)
        self.thread.start()
        running.wait()

    def run(self, coroutine: Coroutine[Any, Any, T]) -> T:
        if threading.current_thread() is self.thread:
            coroutine.close()
            raise RuntimeError("a blocking Kyora call from inside one of its own callbacks; use AsyncKyora there")
        answer: concurrent.futures.Future[T] = concurrent.futures.Future()
        tasks: list[asyncio.Task[T]] = []

        def finish(task: asyncio.Task[T]) -> None:
            if task.cancelled():
                answer.cancel()
            elif task.exception() is not None:
                answer.set_exception(task.exception())
            else:
                answer.set_result(task.result())

        def start() -> None:
            tasks.append(self.loop.create_task(coroutine))
            tasks[0].add_done_callback(finish)

        def discard() -> None:
            tasks[0].add_done_callback(_discard)

        async def give_up() -> None:
            # on the loop's thread, so the call can't finish in between: what it answers anyway is closed;
            # one that was never handed over starts only to be cancelled
            if not tasks:
                start()
            discard()
            if tasks[0].cancel():
                await asyncio.wait(tasks)
                if self.drain is not None:
                    await self.drain()

        try:
            self.loop.call_soon_threadsafe(start)
            return answer.result()
        except BaseException:
            # an interrupt (Ctrl-C) cancels the call as cancelling its task would, and lets its cleanup run;
            # an error of the call itself is raised at once, and so is all that a signal handler raises after close()
            if self.loop.is_closed():
                raise
            if answer.done():
                self.loop.call_soon_threadsafe(discard)
            else:
                concurrent.futures.wait([asyncio.run_coroutine_threadsafe(give_up(), self.loop)], timeout=SETTLE)
            raise

    def iterate(self, iterator: AsyncIterator[T], close: Callable[[], Awaitable[None]] | None = None) -> Iterator[T]:
        try:
            while True:
                try:
                    yield self.run(_next(iterator))
                except StopAsyncIteration:
                    return
        finally:
            closer = close or getattr(iterator, "aclose", None)
            if closer is not None and self.loop.is_running():
                self.run(_await(closer()))

    def close(self) -> None:
        if self.loop.is_running():
            try:
                asyncio.run_coroutine_threadsafe(_settle(), self.loop).result(3 * SETTLE)
                asyncio.run_coroutine_threadsafe(self.loop.shutdown_asyncgens(), self.loop).result(SETTLE)
            except Exception:
                pass
            self.loop.call_soon_threadsafe(self.loop.stop)
            self.thread.join()
        if not self.loop.is_closed():
            self.loop.close()


async def _settle() -> None:
    """lets the loop's other tasks (cleanups, calls cancelled on the way out) finish, then cancels the rest"""
    tasks = asyncio.all_tasks() - {asyncio.current_task()}
    if not tasks:
        return
    _, pending = await asyncio.wait(tasks, timeout=SETTLE)
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.wait(pending, timeout=SETTLE)


def _discard(task: asyncio.Task[Any]) -> None:
    """closes what an abandoned call answered: an open stream, say"""
    if task.cancelled() or task.exception() is not None:
        return
    closer = getattr(task.result(), "aclose", None)
    if closer is not None:
        asyncio.get_running_loop().create_task(closer())


async def _next(iterator: AsyncIterator[T]) -> T:
    return await iterator.__anext__()


async def _await(awaitable: Awaitable[T]) -> T:
    return await awaitable


class Kyora:
    """The kyora API, blocking. `token` defaults to KYORA_TOKEN.
    `base_url` defaults to KYORA_VMS_URL, then https://api.kyora.sh.
    `region` is where creates and restores go when they name none (unset, kyora picks). Callbacks
    (on_output, on_queued, on_progress) run on the client's own thread. Close it with `close()` or `with`."""

    def __init__(
        self,
        *,
        token: str | None = None,
        base_url: str | None = None,
        region: str | None = None,
        timeout: float = 30.0,
        retry: Retry | Literal[False] = DEFAULT_RETRY,
        user_agent: str | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.aio = AsyncKyora(
            token=token,
            base_url=base_url,
            region=region,
            timeout=timeout,
            retry=retry,
            user_agent=user_agent,
            http_client=http_client,
        )
        """the async client underneath"""
        self._portal = Portal(self.aio.transport.drain)
        self.region = region
        self.sandboxes = Sandboxes(self.aio, self._portal)
        self.exec = Exec(self.aio, self._portal)
        self.files = Files(self.aio, self._portal)
        self.snapshots = Snapshots(self.aio, self._portal)
        self.ports = Ports(self.aio, self._portal)
        self.storage = Storage(self.aio, self._portal)
        self.domains = Domains(self.aio, self._portal)
        self.pages = Pages(self.aio, self._portal)
        self.tokens = Tokens(self.aio, self._portal)
        self.networks = Networks(self.aio, self._portal)
        self.secrets = Secrets(self.aio, self._portal)

    def __repr__(self) -> str:
        return f"Kyora(base_url={self.aio.transport.base_url!r}, region={self.region!r})"

    def close(self) -> None:
        if self._portal.loop.is_running():
            self._portal.run(self.aio.aclose())
        self._portal.close()

    def __enter__(self) -> Kyora:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def health(self, **options: Unpack[CallOptions]) -> Health:
        """kyora's health and free capacity; needs no token"""
        return self._portal.run(self.aio.health(**options))

    def regions(self, **options: Unpack[CallOptions]) -> RegionList:
        return self._portal.run(self.aio.regions(**options))

    def me(self, **options: Unpack[CallOptions]) -> Me:
        """the account the token acts for, with its limits"""
        return self._portal.run(self.aio.me(**options))

    def usage(self, month: str | None = None, **options: Unpack[CallOptions]) -> Usage:
        """usage and its estimated cost, for `month` (YYYY-MM, default this one)"""
        return self._portal.run(self.aio.usage(month, **options))

    def set_default_region(self, region: str | None, **options: Unpack[CallOptions]) -> str | None:
        """where the account's creates go when they name no region; None: kyora picks"""
        return self._portal.run(self.aio.set_default_region(region, **options))

    def call(
        self,
        operation: str,
        *,
        path: Mapping[str, str | int] | None = None,
        query: Mapping[str, Any] | None = None,
        body: Any = None,
        headers: Mapping[str, str] | None = None,
        content_type: str | None = None,
        **options: Unpack[CallOptions],
    ) -> Any:
        """Any HTTP operation of the API by its operationId. JSON operations answer their parsed body; streamed,
        binary and HEAD ones the httpx.Response, its body read whole."""

        async def call() -> Any:
            answer = await self.aio.call(
                operation, path=path, query=query, body=body, headers=headers, content_type=content_type, **options
            )
            if isinstance(answer, httpx.Response):
                try:
                    await self.aio.transport.read_stream(operation, answer, answer.aread)
                finally:
                    await answer.aclose()
            return answer

        return self._portal.run(call())


class _Resource:
    def __init__(self, kyora: AsyncKyora, portal: Portal) -> None:
        self._aio = kyora
        self._portal = portal


class Sandboxes(_Resource):
    def create(
        self,
        spec: CreateSandboxRequest | Mapping[str, Any] | None = None,
        *,
        idempotency_key: str | None = None,
        on_queued: Callable[[QueueTicket], Any] | None = None,
        on_replayed: Callable[[bool | None], Any] | None = None,
        **options: Unpack[CallOptions],
    ) -> Sandbox:
        """Creates a sandbox under an Idempotency-Key, so a retry never creates a second one; with `wait`
        in the spec, waits in line for room. See AsyncKyora.sandboxes.create."""
        return self._portal.run(
            self._aio.sandboxes.create(
                spec, idempotency_key=idempotency_key, on_queued=on_queued, on_replayed=on_replayed, **options
            )
        )

    def ticket(self, ticket: str, wait: int | None = None, **options: Unpack[CallOptions]) -> QueueTicket | Sandbox:
        return self._portal.run(self._aio.sandboxes.ticket(ticket, wait, **options))

    def cancel_ticket(self, ticket: str, **options: Unpack[CallOptions]) -> None:
        return self._portal.run(self._aio.sandboxes.cancel_ticket(ticket, **options))

    def get(self, id: str, **options: Unpack[CallOptions]) -> Sandbox:
        """a sandbox by its id, its name, or a unique prefix of its id"""
        return self._portal.run(self._aio.sandboxes.get(id, **options))

    def list(self, **options: Unpack[ListOptions]) -> ListPage[Sandbox]:
        """one page, newest first"""
        return self._portal.run(self._aio.sandboxes.list(**options))

    def iterate(self, **options: Unpack[ListOptions]) -> Iterator[Sandbox]:
        """every sandbox matching `labels`, following next_cursor from `cursor` on"""
        return self._portal.iterate(self._aio.sandboxes.iterate(**options))

    def stats(self, **options: Unpack[CallOptions]) -> SandboxStats:
        return self._portal.run(self._aio.sandboxes.stats(**options))

    def update(
        self, id: str, change: UpdateSandboxRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> Sandbox:
        """rename, change the TTL, grow the disk, or resize"""
        return self._portal.run(self._aio.sandboxes.update(id, change, **options))

    def resolve(self, id: str, **options: Unpack[CallOptions]) -> ResolveResponse:
        return self._portal.run(self._aio.sandboxes.resolve(id, **options))

    def set_network(
        self, id: str, change: NetworkUpdateRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> NetworkUpdateResponse:
        return self._portal.run(self._aio.sandboxes.set_network(id, change, **options))

    def delete(self, id: str, **options: Unpack[CallOptions]) -> bool:
        """destroys a sandbox; False when it was already gone"""
        return self._portal.run(self._aio.sandboxes.delete(id, **options))

    def wait_until_running(
        self,
        sandbox: str | Sandbox,
        *,
        on_progress: Callable[[Sandbox], Any] | None = None,
        interval: float = 1.0,
        **options: Unpack[WaitOptions],
    ) -> Sandbox:
        return self._portal.run(
            self._aio.sandboxes.wait_until_running(sandbox, on_progress=on_progress, interval=interval, **options)
        )


class SyncExecStream:
    """A running command's output as it arrives, Output by Output; `.result` once it ends. Use it as
    `with kyora.exec.stream(...) as stream: for chunk in stream: ...`."""

    def __init__(self, stream: ExecStream, portal: Portal) -> None:
        self._stream = stream
        self._portal = portal

    @property
    def result(self) -> ExecResult | None:
        return self._stream.result

    def __iter__(self) -> Iterator[Output]:
        return self

    def __next__(self) -> Output:
        try:
            return self._portal.run(_next(self._stream))
        except StopAsyncIteration:
            raise StopIteration from None

    def close(self) -> None:
        if self._portal.loop.is_running():
            self._portal.run(self._stream.aclose())

    def __enter__(self) -> SyncExecStream:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


class SyncByteStream:
    """An open answer's body, chunk by chunk; `close` frees the connection."""

    def __init__(self, stream: ByteStream, portal: Portal) -> None:
        self._stream = stream
        self._portal = portal

    def __iter__(self) -> Iterator[bytes]:
        return self

    def __next__(self) -> bytes:
        try:
            return self._portal.run(_next(self._stream))
        except StopAsyncIteration:
            raise StopIteration from None

    def close(self) -> None:
        if self._portal.loop.is_running():
            self._portal.run(self._stream.aclose())

    def __enter__(self) -> SyncByteStream:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


class Exec(_Resource):
    def run(self, sandbox: str, request: ExecInput, **options: Unpack[ExecOptions]) -> ExecResult:
        """Runs a command and collects its output, reattaching when the stream breaks. See AsyncKyora.exec.run."""
        return self._portal.run(self._aio.exec.run(sandbox, request, **options))

    def stream(self, sandbox: str, request: ExecInput, **options: Unpack[ExecOptions]) -> SyncExecStream:
        """`run`, with the output as an iterator of Output(stream, data); `.result` once it ends"""

        async def make() -> ExecStream:
            return self._aio.exec.stream(sandbox, request, **options)

        return SyncExecStream(self._portal.run(make()), self._portal)

    def attach(
        self, sandbox: str, exec_id: str, *, from_: ByteOffsets | None = None, **options: Unpack[ExecOptions]
    ) -> ExecResult:
        """The rest of a running or finished command's output, from `from_` (default the start), to its exit."""
        return self._portal.run(self._aio.exec.attach(sandbox, exec_id, from_=from_, **options))

    def cancel(self, sandbox: str, exec_id: str, **options: Unpack[CallOptions]) -> ExecCancelResponse:
        """stops a resumable command"""
        return self._portal.run(self._aio.exec.cancel(sandbox, exec_id, **options))


class Files(_Resource):
    def upload(
        self, sandbox: str, files: FileInputs, *, dest: str | None = None, **options: Unpack[CallOptions]
    ) -> PushFilesResponse:
        """writes files into the sandbox, as one archive unpacked at `dest` (default /work)"""
        return self._portal.run(self._aio.files.upload(sandbox, files, dest=dest, **options))

    def upload_tar(
        self,
        sandbox: str,
        archive: Archive,
        *,
        dest: str | None = None,
        content_type: Literal["application/x-tar", "application/zstd"] = "application/x-tar",
        **options: Unpack[CallOptions],
    ) -> PushFilesResponse:
        """Unpacks a tar (or a tar.zst) at `dest`; past 64 MiB it goes up in parts. See AsyncKyora.files.upload_tar."""
        return self._portal.run(
            self._aio.files.upload_tar(sandbox, archive, dest=dest, content_type=content_type, **options)
        )

    def download_tar(self, sandbox: str, paths: Iterable[str], **options: Unpack[CallOptions]) -> SyncByteStream:
        """the tar of `paths` as it streams in. Read it to its end or close it (`close`, or `with`)."""
        return SyncByteStream(self._portal.run(self._aio.files.download_tar(sandbox, paths, **options)), self._portal)

    def download(self, sandbox: str, paths: Iterable[str], **options: Unpack[CallOptions]) -> list[TarEntry]:
        """the entries of `paths`, read whole into memory; for large trees, use download_tar"""
        return self._portal.run(self._aio.files.download(sandbox, paths, **options))

    def read(self, sandbox: str, path: str, **options: Unpack[CallOptions]) -> bytes:
        """one file's bytes"""
        return self._portal.run(self._aio.files.read(sandbox, path, **options))


class Snapshots(_Resource):
    def create(
        self,
        sandbox: str,
        request: CreateSnapshotRequest | Mapping[str, Any] | None = None,
        *,
        wait: bool = True,
        on_progress: Callable[[Snapshot], Any] | None = None,
        interval: float = 1.0,
        **options: Unpack[CallOptions],
    ) -> Snapshot:
        """Takes a snapshot of a sandbox and, unless `wait=False`, polls until it is ready."""
        return self._portal.run(
            self._aio.snapshots.create(
                sandbox, request, wait=wait, on_progress=on_progress, interval=interval, **options
            )
        )

    def get(self, id: str, **options: Unpack[CallOptions]) -> Snapshot:
        return self._portal.run(self._aio.snapshots.get(id, **options))

    def list(self, **options: Unpack[ListOptions]) -> ListPage[Snapshot]:
        return self._portal.run(self._aio.snapshots.list(**options))

    def iterate(self, **options: Unpack[ListOptions]) -> Iterator[Snapshot]:
        return self._portal.iterate(self._aio.snapshots.iterate(**options))

    def delete(self, id: str, **options: Unpack[CallOptions]) -> bool:
        """False when it was already gone"""
        return self._portal.run(self._aio.snapshots.delete(id, **options))

    def restore(
        self,
        snapshot: str,
        spec: CreateSandboxRequest | Mapping[str, Any] | None = None,
        *,
        wait: bool = True,
        idempotency_key: str | None = None,
        on_queued: Callable[[QueueTicket], Any] | None = None,
        on_replayed: Callable[[bool | None], Any] | None = None,
        on_progress: Callable[[Sandbox], Any] | None = None,
        interval: float = 1.0,
        **options: Unpack[CallOptions],
    ) -> Sandbox:
        """A new sandbox from a snapshot, polled until it runs (unless `wait=False`); destroyed on failure
        unless you passed your own `idempotency_key` and kyora didn't say this call made it, when the
        KyoraError carries its `sandbox_id` instead."""
        return self._portal.run(
            self._aio.snapshots.restore(
                snapshot,
                spec,
                wait=wait,
                idempotency_key=idempotency_key,
                on_queued=on_queued,
                on_replayed=on_replayed,
                on_progress=on_progress,
                interval=interval,
                **options,
            )
        )


class Ports(_Resource):
    def expose(
        self,
        sandbox: str,
        port: int,
        *,
        name: str | None = None,
        public: bool | None = None,
        trusted: bool | None = None,
        **options: Unpack[CallOptions],
    ) -> Port:
        """a URL for a port of the sandbox; `public` needs no login"""
        return self._portal.run(
            self._aio.ports.expose(sandbox, port, name=name, public=public, trusted=trusted, **options)
        )

    def list(self, sandbox: str, **options: Unpack[CallOptions]) -> list[Port]:
        return self._portal.run(self._aio.ports.list(sandbox, **options))

    def held(self, **options: Unpack[CallOptions]) -> list[PortWithSandbox]:
        """every name the account holds, with the sandbox it points at"""
        return self._portal.run(self._aio.ports.held(**options))

    def unexpose(self, sandbox: str, label: str, **options: Unpack[CallOptions]) -> None:
        return self._portal.run(self._aio.ports.unexpose(sandbox, label, **options))

    def release(self, label: str, **options: Unpack[CallOptions]) -> None:
        """gives a held name up"""
        return self._portal.run(self._aio.ports.release(label, **options))

    def login(self, sandbox: str, label: str, **options: Unpack[CallOptions]) -> LoginResponse:
        """a one-time login URL for a private port"""
        return self._portal.run(self._aio.ports.login(sandbox, label, **options))


class Storage(_Resource):
    """Object storage: buckets, their objects and CORS, S3 keys, and the audit trail."""

    def __init__(self, kyora: AsyncKyora, portal: Portal) -> None:
        super().__init__(kyora, portal)
        self.buckets = Buckets(kyora, portal)
        self.objects = Objects(kyora, portal)
        self.keys = StorageKeys(kyora, portal)

    def audit(self, *, limit: int | None = None, **options: Unpack[CallOptions]) -> list[Event]:
        """the account's storage events, newest first"""
        return self._portal.run(self._aio.storage.audit(limit=limit, **options))


class Buckets(_Resource):
    def list(self, **options: Unpack[CallOptions]) -> list[Bucket]:
        return self._portal.run(self._aio.storage.buckets.list(**options))

    def create(self, name: str, *, region: str | None = None, **options: Unpack[CallOptions]) -> Bucket:
        return self._portal.run(self._aio.storage.buckets.create(name, region=region, **options))

    def get(self, name: str, **options: Unpack[CallOptions]) -> Bucket:
        return self._portal.run(self._aio.storage.buckets.get(name, **options))

    def delete(self, name: str, *, force: bool = False, **options: Unpack[CallOptions]) -> DeleteBucketResponse:
        """Deletes a bucket; with `force` its objects first. See AsyncKyora.storage.buckets.delete."""
        return self._portal.run(self._aio.storage.buckets.delete(name, force=force, **options))

    def cors(self, name: str, **options: Unpack[CallOptions]) -> BucketCors:
        return self._portal.run(self._aio.storage.buckets.cors(name, **options))

    def set_cors(self, name: str, origins: Iterable[str], **options: Unpack[CallOptions]) -> BucketCors:
        """the origins browsers may reach the bucket's objects from"""
        return self._portal.run(self._aio.storage.buckets.set_cors(name, origins, **options))

    def clear_cors(self, name: str, **options: Unpack[CallOptions]) -> BucketCors:
        return self._portal.run(self._aio.storage.buckets.clear_cors(name, **options))


class Objects(_Resource):
    def list(
        self,
        bucket: str,
        *,
        prefix: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        **options: Unpack[CallOptions],
    ) -> ObjectPage:
        """one page of the bucket's objects, those under `prefix` only when it is set"""
        return self._portal.run(
            self._aio.storage.objects.list(bucket, prefix=prefix, limit=limit, cursor=cursor, **options)
        )

    def iterate(
        self, bucket: str, *, prefix: str | None = None, limit: int | None = None, **options: Unpack[CallOptions]
    ) -> Iterator[Object]:
        """every object under `prefix`, page after page"""
        return self._portal.iterate(self._aio.storage.objects.iterate(bucket, prefix=prefix, limit=limit, **options))

    def get(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> bytes:
        """the object's bytes, read whole into memory; for large objects, use get_stream"""
        return self._portal.run(self._aio.storage.objects.get(bucket, key, **options))

    def get_stream(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> SyncByteStream:
        """the object as it streams in. Read it to its end or close it (`close`, or `with`)."""
        return SyncByteStream(
            self._portal.run(self._aio.storage.objects.get_stream(bucket, key, **options)), self._portal
        )

    def head(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> ObjectInfo:
        """the object's size, etag, type and last change; a missing object is a not_found error"""
        return self._portal.run(self._aio.storage.objects.head(bucket, key, **options))

    def put(
        self,
        bucket: str,
        key: str,
        data: Archive | str,
        *,
        content_type: str | None = None,
        **options: Unpack[CallOptions],
    ) -> PutObjectResponse:
        """Stores `data` at `key`; past 64 MiB it goes up in parts. See AsyncKyora.storage.objects.put."""
        return self._portal.run(self._aio.storage.objects.put(bucket, key, data, content_type=content_type, **options))

    def delete(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> None:
        """deletes an object; one that is not there is no error"""
        return self._portal.run(self._aio.storage.objects.delete(bucket, key, **options))

    def presign(
        self, bucket: str, request: PresignRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> PresignResponse:
        """a URL that GETs or PUTs one object without a token, until it expires"""
        return self._portal.run(self._aio.storage.objects.presign(bucket, request, **options))


class StorageKeys(_Resource):
    def list(self, **options: Unpack[CallOptions]) -> list[StorageKey]:
        return self._portal.run(self._aio.storage.keys.list(**options))

    def create(
        self, request: CreateStorageKeyRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> CreateStorageKeyResponse:
        """an S3 key for a bucket (or a prefix of it); its secret is in the answer only"""
        return self._portal.run(self._aio.storage.keys.create(request, **options))

    def revoke(self, id: str, **options: Unpack[CallOptions]) -> RevokeStorageKeyResponse:
        return self._portal.run(self._aio.storage.keys.revoke(id, **options))


class Domains(_Resource):
    """Hostnames of yours that serve one of your public URL names (`label`) or public pages (`page`)."""

    def create(
        self,
        hostname: str,
        *,
        label: str | None = None,
        page: str | None = None,
        dcv: Literal["http", "txt"] | None = None,
        **options: Unpack[CallOptions],
    ) -> Domain:
        """serves `label` or `page` on `hostname`; the answer lists the DNS records to add. The same hostname
        again answers it, pointed at the new target. `dcv`: how the certificate is validated, over HTTP once
        the CNAME is in place (kyora's default) or by a TXT record"""
        return self._portal.run(self._aio.domains.create(hostname, label=label, page=page, dcv=dcv, **options))

    def list(self, **options: Unpack[CallOptions]) -> list[Domain]:
        return self._portal.run(self._aio.domains.list(**options))

    def get(self, hostname: str, **options: Unpack[CallOptions]) -> Domain:
        """its status, and the DNS records still missing"""
        return self._portal.run(self._aio.domains.get(hostname, **options))

    def delete(self, hostname: str, **options: Unpack[CallOptions]) -> bool:
        """removes a domain and its certificate; False when it was already gone (a retry that finds it gone
        counts as this call's)"""
        return self._portal.run(self._aio.domains.delete(hostname, **options))


class Pages(_Resource):
    """Bucket prefixes served as static sites."""

    def publish(self, request: PublishPageRequest | Mapping[str, Any], **options: Unpack[CallOptions]) -> Page:
        """serves a bucket prefix; publishing a name you hold repoints it to the new prefix at once, and
        without a name kyora picks one (from `hint`, if given)"""
        return self._portal.run(self._aio.pages.publish(request, **options))

    def list(self, **options: Unpack[CallOptions]) -> list[Page]:
        return self._portal.run(self._aio.pages.list(**options))

    def get(self, name: str, **options: Unpack[CallOptions]) -> Page:
        return self._portal.run(self._aio.pages.get(name, **options))

    def delete(self, name: str, **options: Unpack[CallOptions]) -> bool:
        """gives the name up; False when it was already gone (a retry that finds it gone counts as this call's)"""
        return self._portal.run(self._aio.pages.delete(name, **options))

    def login(self, name: str, **options: Unpack[CallOptions]) -> LoginResponse:
        """a one-time login URL for a private page"""
        return self._portal.run(self._aio.pages.login(name, **options))


class Tokens(_Resource):
    """Your own tokens, or with `org` an organization's."""

    def list(self, *, org: str | None = None, **options: Unpack[CallOptions]) -> list[Token]:
        return self._portal.run(self._aio.tokens.list(org=org, **options))

    def create(
        self, request: CreateTokenRequest | Mapping[str, Any], *, org: str | None = None, **options: Unpack[CallOptions]
    ) -> CreateTokenResponse:
        """a new token; its secret is in the answer only"""
        return self._portal.run(self._aio.tokens.create(request, org=org, **options))

    def delete(self, id: str, *, org: str | None = None, **options: Unpack[CallOptions]) -> None:
        """revokes a token"""
        return self._portal.run(self._aio.tokens.delete(id, org=org, **options))


class Secrets(_Resource):
    """The account's secrets, by id (sec_...) or name; never their values."""

    def list(self, **options: Unpack[CallOptions]) -> list[Secret]:
        return self._portal.run(self._aio.secrets.list(**options))

    def get(self, id: str, **options: Unpack[CallOptions]) -> Secret:
        return self._portal.run(self._aio.secrets.get(id, **options))

    def create(self, request: CreateSecretRequest | Mapping[str, Any], **options: Unpack[CallOptions]) -> Secret:
        return self._portal.run(self._aio.secrets.create(request, **options))

    def rotate(
        self, id: str, request: RotateSecretRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> Secret:
        """a new value, and optionally new hosts or sandbox"""
        return self._portal.run(self._aio.secrets.rotate(id, request, **options))

    def delete(self, id: str, **options: Unpack[CallOptions]) -> None:
        """deletes a secret with its bindings and deliveries"""
        return self._portal.run(self._aio.secrets.delete(id, **options))

    def create_binding(
        self, id: str, request: CreateSecretBindingRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> SecretBinding:
        """code in a sandbox created with proxy_secrets sends its request to the egress broker at
        $KYORA_EGRESS_URL/<binding id>/<path>, which adds the secret and passes it on to the binding's host;
        a request straight to the host gets nothing added"""
        return self._portal.run(self._aio.secrets.create_binding(id, request, **options))

    def update_binding(
        self,
        id: str,
        binding: str,
        change: UpdateSecretGrantRequest | Mapping[str, Any],
        **options: Unpack[CallOptions],
    ) -> SecretBinding:
        return self._portal.run(self._aio.secrets.update_binding(id, binding, change, **options))

    def delete_binding(self, id: str, binding: str, **options: Unpack[CallOptions]) -> None:
        return self._portal.run(self._aio.secrets.delete_binding(id, binding, **options))

    def create_delivery(
        self, id: str, request: CreateSecretDeliveryRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> SecretDelivery:
        """sandboxes in the delivery's scope receive the value as an env variable or a file"""
        return self._portal.run(self._aio.secrets.create_delivery(id, request, **options))

    def update_delivery(
        self,
        id: str,
        delivery: str,
        change: UpdateSecretGrantRequest | Mapping[str, Any],
        **options: Unpack[CallOptions],
    ) -> SecretDelivery:
        return self._portal.run(self._aio.secrets.update_delivery(id, delivery, change, **options))

    def delete_delivery(self, id: str, delivery: str, **options: Unpack[CallOptions]) -> None:
        return self._portal.run(self._aio.secrets.delete_delivery(id, delivery, **options))


class Networks(_Resource):
    """The account's private networks; enabled per account, until then privnet_not_enabled."""

    def list(self, **options: Unpack[CallOptions]) -> list[Network]:
        return self._portal.run(self._aio.networks.list(**options))

    def create(self, request: CreateNetworkRequest | Mapping[str, Any], **options: Unpack[CallOptions]) -> Network:
        return self._portal.run(self._aio.networks.create(request, **options))

    def get(self, id: str, **options: Unpack[CallOptions]) -> Network:
        return self._portal.run(self._aio.networks.get(id, **options))

    def delete(self, id: str, **options: Unpack[CallOptions]) -> None:
        """a network with members is refused (network_has_members): delete them first"""
        return self._portal.run(self._aio.networks.delete(id, **options))
