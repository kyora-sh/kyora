from __future__ import annotations

import asyncio
import inspect
import json
import math
import os
import re
from collections.abc import AsyncIterable, AsyncIterator, Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import IO, Any, Literal, TypeVar

import httpx
from pydantic import BaseModel, TypeAdapter
from typing_extensions import Unpack

from . import _exec, _http, _native
from ._encoded import Decoded, broke_off, in_use
from ._engine import Engine, Failed, Stream, millis
from ._errors import ArgumentError, ArgumentTypeError, KyoraError, make_error
from ._exec import Exec
from ._fetched import Fetched
from ._http import (
    DEFAULT_BASE_URL,
    DEFAULT_RETRY,
    USER_AGENT,
    CallOptions,
    RequestParts,
    Retry,
    WaitOptions,
    caller_key,
    end_of,
    read_json,
)
from ._models import (
    Bucket,
    BucketCors,
    BucketList,
    CreateBucketRequest,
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
    DeleteBucketProgress,
    DeleteBucketResponse,
    Domain,
    DomainList,
    Event,
    ExposePortRequest,
    Health,
    HeldPortList,
    LoginResponse,
    Me,
    Network,
    NetworkList,
    NetworkUpdateRequest,
    NetworkUpdateResponse,
    Object,
    ObjectList,
    Page,
    PageList,
    Port,
    PortList,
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
    SandboxList,
    SandboxStats,
    Secret,
    SecretBinding,
    SecretDelivery,
    SecretList,
    SetRegionResponse,
    Snapshot,
    SnapshotList,
    StorageAudit,
    StorageKey,
    StorageKeyList,
    Token,
    TokenList,
    UpdateSandboxRequest,
    UpdateSecretGrantRequest,
    Usage,
)
from ._network import network_settings
from ._operations import OPERATIONS
from ._paging import ListOptions, ListPage, follow, label_query, matching
from ._problems import error, queue_ticket_id
from ._tar import FileInputs, TarEntry, pack_files
from ._wire import Settings, Wire

M = TypeVar("M", bound=BaseModel)
DELIVERY_REQUEST: TypeAdapter[CreateSecretDeliveryRequest] = TypeAdapter(CreateSecretDeliveryRequest)

CREATE_TIMEOUT = 120.0
QUEUE_GRACE = 60.0
POLL_TIMEOUT = 3600.0
SINGLE_UPLOAD_BYTES = 64 * 1024 * 1024
"""an archive up to this size goes up in one PUT; a larger one in parts"""
TRANSFER_TIMEOUT = 600.0
"""one request per part of a large upload may take this long"""
JOINED_BYTES = 1024 * 1024
"""small chunks of a stream are joined up to this size on their way up, and a pause of it holds up no more than that"""

Archive = bytes | bytearray | memoryview | IO[bytes] | Iterable[bytes] | AsyncIterable[bytes]


def dump(model: type[BaseModel], value: BaseModel | Mapping[str, Any] | None) -> dict[str, Any]:
    """a request body as the wire has it: only the fields set, by their wire names"""
    if value is None:
        return {}
    if not isinstance(value, BaseModel):
        value = model.model_validate(dict(value))
    return value.model_dump(mode="json", by_alias=True, exclude_unset=True)


def without(options: Mapping[str, Any], *names: str) -> dict[str, Any]:
    return {name: value for name, value in options.items() if name not in names}


def wait_options(options: Mapping[str, Any]) -> CallOptions:
    """the options of `options` a transport call takes"""
    return {name: options[name] for name in ("timeout", "deadline", "retry", "headers") if name in options}  # type: ignore[return-value]


async def notify(callback: Callable[[Any], Any] | None, value: Any) -> None:
    if callback is not None:
        answer = callback(value)
        if inspect.isawaitable(answer):
            await answer


def sent(value: BaseModel) -> bytes:
    """a model as the wire has it"""
    return json.dumps(value.model_dump(mode="json", by_alias=True, exclude_unset=True), separators=(",", ":")).encode()


class AsyncKyora:
    """The kyora API, async. `token` defaults to KYORA_TOKEN.
    `base_url` defaults to KYORA_VMS_URL, then https://api.kyora.sh.
    `region` is where creates and restores go when they name none (unset, kyora picks)."""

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
        """`timeout`: seconds a call that does not stream may take, retries included. `retry=False` never
        repeats a call. `http_client`: an httpx.AsyncClient of your own (a proxy, a test double); it is
        not closed with this client."""
        self.transport = Settings(
            base_url=(base_url or os.environ.get("KYORA_VMS_URL", "").strip() or DEFAULT_BASE_URL).rstrip("/"),
            token=token if token is not None else os.environ.get("KYORA_TOKEN") or None,
            client=http_client,
            timeout=timeout,
            retry=retry,
            user_agent=user_agent or USER_AGENT,
        )
        self.region = region
        network = {} if http_client is not None else network_settings(self.transport.base_url)
        self._engine = Engine(lambda: {**self._config(), **network}, http_client)
        self._wire = Wire(self._engine, self.transport)
        self.sandboxes = Sandboxes(self)
        self.exec = Exec(self._wire)
        self.files = Files(self._wire)
        self.snapshots = Snapshots(self)
        self.ports = Ports(self._wire)
        self.storage = Storage(self)
        self.domains = Domains(self._wire)
        self.pages = Pages(self._wire)
        self.tokens = Tokens(self._wire)
        self.networks = Networks(self._wire)
        self.secrets = Secrets(self._wire)

    def __repr__(self) -> str:
        return f"AsyncKyora(base_url={self.transport.base_url!r}, region={self.region!r})"

    async def aclose(self) -> None:
        """ends the calls that still run, waits for cleanups in the background and closes the connections. Deleting
        a sandbox that nobody got may take up to 30 seconds. With an `http_client` of your own it only waits:
        calls go on and that client stays open."""
        await self._engine.close()
        await self.transport.aclose()

    def _config(self) -> dict[str, Any]:
        return {
            "baseUrl": self.transport.base_url,
            "token": self.transport._token,
            "userAgent": self.transport.user_agent,
            "timeoutMs": millis(self.transport.timeout),
            "limits": {
                "singleUpload": SINGLE_UPLOAD_BYTES,
                "execStartMs": _exec.START_TIMEOUT * 1000,
                "execAttachMs": _exec.ATTACH_TIMEOUT * 1000,
                "execDelayMs": _exec.BASE_DELAY * 1000,
                "errorBodyMs": _http.ERROR_BODY_TIMEOUT * 1000,
                "cleanupMs": _http.CLEANUP_TIMEOUT * 1000,
            },
        }

    async def __aenter__(self) -> AsyncKyora:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def health(self, **options: Unpack[CallOptions]) -> Health:
        """kyora's health and free capacity; needs no token"""
        return (await self._wire.json("getHealth", None, options)).load(Health)

    async def regions(self, **options: Unpack[CallOptions]) -> RegionList:
        return (await self._wire.json("listRegions", None, options)).load(RegionList)

    async def me(self, **options: Unpack[CallOptions]) -> Me:
        """the account the token acts for, with its limits"""
        return (await self._wire.json("getMe", None, options)).load(Me)

    async def usage(self, month: str | None = None, **options: Unpack[CallOptions]) -> Usage:
        """usage and its estimated cost, for `month` (YYYY-MM, default this one)"""
        answer = await self._wire.json("getUsage", RequestParts(query={"month": month}), options)
        return answer.load(Usage)

    async def set_default_region(self, region: str | None, **options: Unpack[CallOptions]) -> str | None:
        """where the account's creates go when they name no region; None: kyora picks"""
        answer = await self._wire.json("setDefaultRegion", RequestParts(body={"region": region}), options)
        return answer.load(SetRegionResponse).region

    async def call(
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
        """Any HTTP operation of the API by its operationId, for what the SDK has no helper for yet. Errors,
        retries and idempotency keys work as for every other call. JSON operations answer their parsed
        body; streamed, binary and HEAD ones the open httpx.Response, to read and `aclose`."""
        if operation not in OPERATIONS:
            raise ArgumentError(f"{operation}: no such operation")
        spec = OPERATIONS[operation]
        if spec["body"] == "binary" and body is not None and not isinstance(body, (bytes, str, AsyncIterable)):
            if isinstance(body, (bytearray, memoryview)):
                body = bytes(body)
            elif hasattr(body, "read"):
                body = _file_chunks(body)
            else:
                body = _iter_chunks(body)
        parts = RequestParts(path=path, query=query, body=body, content_type=content_type)
        call: CallOptions = {**options, "headers": headers or {}}
        if spec["method"] != "HEAD" and spec["response"] in ("json", "none"):
            return (await self._wire.json(operation, parts, call)).body
        return await self._wire.send(operation, parts, call)


class Sandboxes:
    def __init__(self, kyora: AsyncKyora) -> None:
        self._kyora = kyora

    @property
    def _transport(self) -> Wire:
        return self._kyora._wire

    async def create(
        self,
        spec: CreateSandboxRequest | Mapping[str, Any] | None = None,
        *,
        idempotency_key: str | None = None,
        on_queued: Callable[[QueueTicket], Any] | None = None,
        on_replayed: Callable[[bool | None], Any] | None = None,
        **options: Unpack[CallOptions],
    ) -> Sandbox:
        """Creates a sandbox under an Idempotency-Key (a fresh one unless given, the same for every retry of
        this call), so a retry never creates a second one. A create cut short by its deadline may still have
        made its sandbox: the same create with the same key answers that sandbox. With `wait` (seconds) in
        the spec, a create kyora has no room for waits in line: this long-polls its ticket until the sandbox
        is placed, calling `on_queued` with each ticket. On failure it cancels only tickets known to belong to
        this call. Once the create answers its sandbox or its ticket (never for an error), `on_replayed`
        gets the answer's Idempotent-Replayed: True when it is a create an earlier request under the same key
        started (with your own key, possibly someone else's), False when this call's request made it, None
        when kyora doesn't say."""
        body = dump(CreateSandboxRequest, spec)
        if self._kyora.region is not None and "region" not in body:
            body["region"] = self._kyora.region
        wait = body.get("wait")
        key = caller_key("createSandbox", idempotency_key, options.get("headers"))
        return await self._place(
            "create", body, key, wait + QUEUE_GRACE if wait else CREATE_TIMEOUT, options, on_queued, on_replayed
        )

    async def _place(
        self,
        method: Literal["create", "restore"],
        body: dict[str, Any],
        key: str | None,
        fallback: float,
        options: CallOptions,
        on_queued: Callable[[QueueTicket], Any] | None,
        on_replayed: Callable[[bool | None], Any] | None,
        on_progress: Callable[[Sandbox], Any] | None = None,
        **more: Any,
    ) -> Sandbox:
        async def hear(name: str, value: Any) -> None:
            if name == "replayed":
                await notify(on_replayed, value)
            elif name == "queued":
                await notify(on_queued, read_json("getQueueTicket", 202, value).load(QueueTicket))
            else:
                await notify(on_progress, read_json("getSandbox", 200, value).load(Sandbox))

        headers = {k: v for k, v in (options.get("headers") or {}).items() if k.lower() != "idempotency-key"}
        report = any(callback is not None for callback in (on_queued, on_replayed, on_progress))
        args = {"body": body, "seconds": body.get("wait"), "idempotencyKey": key, "report": report, **more}
        placed: _native.Placed = await self._transport.run(
            method, "createSandbox", args, {**options, "headers": headers}, fallback=fallback, hear=hear
        )
        try:
            sandbox = read_json("createSandbox", 201, placed.body() or b"").load(Sandbox)
        except BaseException:
            placed.release()
            raise
        placed.keep()
        return sandbox

    async def ticket(
        self, ticket: str, wait: int | None = None, **options: Unpack[CallOptions]
    ) -> QueueTicket | Sandbox:
        """a queued create's ticket; `wait` long-polls up to that many seconds (at most 30)"""
        parts = RequestParts(path={"ticket": ticket}, query={"wait": wait})
        answer = await self._transport.json("getQueueTicket", parts, options)
        return answer.load(QueueTicket) if queue_ticket_id(answer) is not None else answer.load(Sandbox)

    async def cancel_ticket(self, ticket: str, **options: Unpack[CallOptions]) -> None:
        await self._transport.json("cancelQueueTicket", RequestParts(path={"ticket": ticket}), options)

    async def get(self, id: str, **options: Unpack[CallOptions]) -> Sandbox:
        """a sandbox by its id, its name, or a unique prefix of its id"""
        return (await self._transport.json("getSandbox", RequestParts(path={"id": id}), options)).load(Sandbox)

    async def list(self, **options: Unpack[ListOptions]) -> ListPage[Sandbox]:
        """one page, newest first"""
        labels = options.get("labels")
        query = {"label": label_query(labels), "limit": options.get("limit"), "cursor": options.get("cursor")}
        answer = (await self._transport.json("listSandboxes", RequestParts(query=query), wait_options(options))).load(
            SandboxList
        )
        return ListPage(matching(answer.sandboxes, labels), answer.next_cursor or None)

    def iterate(self, **options: Unpack[ListOptions]) -> AsyncIterator[Sandbox]:
        """every sandbox matching `labels`, following next_cursor from `cursor` on"""
        rest = without(options, "cursor")
        return follow(
            "listSandboxes",
            lambda cursor: self.list(**rest, **({} if cursor is None else {"cursor": cursor})),  # type: ignore[arg-type]
            options.get("cursor"),
        )

    async def stats(self, **options: Unpack[CallOptions]) -> SandboxStats:
        """live resource samples of every running sandbox"""
        answer = await self._transport.json("listSandboxes", RequestParts(query={"stats": "1"}), options)
        return answer.load(SandboxStats)

    async def update(
        self, id: str, change: UpdateSandboxRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> Sandbox:
        """rename, change the TTL, grow the disk, or resize"""
        parts = RequestParts(path={"id": id}, body=dump(UpdateSandboxRequest, change))
        return (await self._transport.json("updateSandbox", parts, options)).load(Sandbox)

    async def resolve(self, id: str, **options: Unpack[CallOptions]) -> ResolveResponse:
        """the id a name or prefix stands for"""
        answer = await self._transport.json("resolveSandbox", RequestParts(path={"id": id}), options)
        return answer.load(ResolveResponse)

    async def set_network(
        self, id: str, change: NetworkUpdateRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> NetworkUpdateResponse:
        parts = RequestParts(path={"id": id}, body=dump(NetworkUpdateRequest, change))
        return (await self._transport.json("setSandboxNetwork", parts, options)).load(NetworkUpdateResponse)

    async def delete(self, id: str, **options: Unpack[CallOptions]) -> bool:
        """destroys a sandbox; False when it was already gone (a retry that finds it gone counts as this call's)"""
        return await self._transport.deleted("deleteSandbox", {"id": id}, options)

    async def wait_until_running(
        self,
        sandbox: str | Sandbox,
        *,
        on_progress: Callable[[Sandbox], Any] | None = None,
        interval: float = 1.0,
        **options: Unpack[WaitOptions],
    ) -> Sandbox:
        """polls until the sandbox runs (default for up to an hour); one that failed, was lost or destroyed is
        an error"""
        subject: dict[str, Any] = {"id": sandbox}
        seen = b""
        if not isinstance(sandbox, str):
            seen = sent(sandbox)
            subject = {"seen": {"id": sandbox.id, "status": sandbox.status, "body": json.loads(seen)}}

        def load(body: bytes) -> Sandbox:
            if body == seen and isinstance(sandbox, Sandbox):
                return sandbox
            return read_json("getSandbox", 200, body).load(Sandbox)

        async def hear(_: str, value: bytes) -> None:
            await notify(on_progress, load(value))

        args = {**subject, "intervalMs": millis(interval), "report": on_progress is not None}
        return load(await self._transport.run("wait", "getSandbox", args, options, fallback=POLL_TIMEOUT, hear=hear))


class Snapshots:
    def __init__(self, kyora: AsyncKyora) -> None:
        self._kyora = kyora

    @property
    def _transport(self) -> Wire:
        return self._kyora._wire

    async def create(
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

        async def hear(_: str, value: bytes) -> None:
            await notify(on_progress, read_json("getSnapshot", 200, value).load(Snapshot))

        args = {
            "sandbox": sandbox,
            "body": dump(CreateSnapshotRequest, request),
            "intervalMs": millis(interval),
            "wait": wait,
            "report": wait and on_progress is not None,
        }
        taken = await self._transport.run("snapshot", "createSnapshot", args, options, fallback=POLL_TIMEOUT, hear=hear)
        return read_json("createSnapshot", 202, taken).load(Snapshot)

    async def get(self, id: str, **options: Unpack[CallOptions]) -> Snapshot:
        return (await self._transport.json("getSnapshot", RequestParts(path={"id": id}), options)).load(Snapshot)

    async def list(self, **options: Unpack[ListOptions]) -> ListPage[Snapshot]:
        query = {
            "label": label_query(options.get("labels")),
            "limit": options.get("limit"),
            "cursor": options.get("cursor"),
        }
        answer = (await self._transport.json("listSnapshots", RequestParts(query=query), wait_options(options))).load(
            SnapshotList
        )
        return ListPage(answer.snapshots, answer.next_cursor or None)

    def iterate(self, **options: Unpack[ListOptions]) -> AsyncIterator[Snapshot]:
        rest = without(options, "cursor")
        return follow(
            "listSnapshots",
            lambda cursor: self.list(**rest, **({} if cursor is None else {"cursor": cursor})),  # type: ignore[arg-type]
            options.get("cursor"),
        )

    async def delete(self, id: str, **options: Unpack[CallOptions]) -> bool:
        """False when it was already gone (a retry that finds it gone counts as this call's)"""
        return await self._transport.deleted("deleteSnapshot", {"id": id}, options)

    async def restore(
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
        """A new sandbox from a snapshot, polled until it runs (unless `wait=False`). One that fails or runs
        out of time is destroyed, so nothing half restored is left behind. Under your own `idempotency_key`
        (or Idempotency-Key header) the same key answers the sandbox an earlier restore made, which may be
        someone else's: it is destroyed only when kyora says this call's request made it (`on_replayed`
        False), never when it is replayed or kyora doesn't say. The wait's KyoraError then carries its
        `sandbox_id` (a cancellation propagates as it is; `on_progress` has seen the sandbox by then)."""
        body = {**dump(CreateSandboxRequest, spec), "fromSnapshot": snapshot}
        if self._kyora.region is not None and "region" not in body:
            body["region"] = self._kyora.region
        return await self._kyora.sandboxes._place(
            "restore",
            body,
            caller_key("createSandbox", idempotency_key, options.get("headers")),
            POLL_TIMEOUT,
            options,
            on_queued,
            on_replayed,
            on_progress if wait else None,
            intervalMs=millis(interval),
            wait=wait,
        )


LEADING_DOTS = re.compile(r"^(\./)+")


class PartSource:
    """an archive's data for the native side, small chunks joined"""

    def __init__(self, archive: Archive) -> None:
        self._done = False
        self._given = 0
        if isinstance(archive, AsyncIterable):
            self._chunks = archive.__aiter__()
        elif hasattr(archive, "read"):
            self._chunks = _file_chunks(archive)  # type: ignore[arg-type]
        else:
            self._chunks = _iter_chunks(archive)  # type: ignore[arg-type]

    @property
    def unsent(self) -> bool:
        return self._given <= SINGLE_UPLOAD_BYTES

    async def chunk(self) -> bytes | None:
        joined: list[bytes] = []
        size = 0
        while size < JOINED_BYTES and not self._done:
            try:
                chunk = bytes(await self._chunks.__anext__())
            except StopAsyncIteration:
                self._done = True
                break
            joined.append(chunk)
            size += len(chunk)
        self._given += size
        return b"".join(joined) if size else None

    async def close(self) -> None:
        closer = getattr(self._chunks, "aclose", None)
        if closer is not None:
            try:
                await closer()
            except Exception:
                pass


def _named(name: bytes, kind: str = "") -> str:
    """as tarfile reads names: one that isn't UTF-8 keeps its bytes, a directory's has no slash at its end"""
    return (name.rstrip(b"/") if kind == "dir" else name).decode("utf-8", "surrogateescape")


def upload_data(archive: Archive) -> bytes | PartSource:
    if isinstance(archive, (bytes, bytearray, memoryview)):
        return bytes(archive)
    return PartSource(archive)


async def _file_chunks(file: IO[bytes], size: int = 1024 * 1024) -> AsyncIterator[bytes]:
    while chunk := await asyncio.to_thread(file.read, size):
        yield chunk


async def _iter_chunks(chunks: Iterable[bytes]) -> AsyncIterator[bytes]:
    for chunk in chunks:
        yield chunk


class ByteStream:
    """An open answer's body, chunk by chunk, within the call's deadline; `aclose` frees the connection. It has
    one reader at a time. After an error, or a read that was cancelled, every later read is an error too."""

    def __init__(self, stream: Stream | Decoded | Fetched, transport: Wire, operation: str) -> None:
        self._stream = stream
        self._transport = transport
        self._operation = operation
        self._closed = False
        self._reading = False
        self._broken: Failed | None = None
        self._given = 0
        """chunks that were read, whoever got them"""

    def __aiter__(self) -> ByteStream:
        return self

    async def __anext__(self) -> bytes:
        if self._closed:
            raise StopAsyncIteration
        if self._broken is not None:
            raise error(self._broken, self._operation, self._transport.base_url)
        if self._reading:
            raise error(in_use(), self._operation, self._transport.base_url)
        self._reading = True
        try:
            chunk = await self._stream.read()
        except Failed as failed:
            self._broken = Failed(failed.data, failed.body)
            # the words of the caller's client may show the token
            failed.__cause__ = failed.__context__ = None
            raise error(failed, self._operation, self._transport.base_url) from None
        except BaseException as caught:
            self._stream.close()
            self._broken = broke_off(caught, self._transport.engine.redacted)
            raise
        finally:
            self._reading = False
        if chunk is None:
            raise StopAsyncIteration
        self._given += 1
        return chunk

    async def aclose(self) -> None:
        self._closed = True
        await self._stream.aclose()

    async def __aenter__(self) -> ByteStream:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()


class Files:
    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def upload(
        self, sandbox: str, files: FileInputs, *, dest: str | None = None, **options: Unpack[CallOptions]
    ) -> PushFilesResponse:
        """writes files into the sandbox, as one archive unpacked at `dest` (default /work)"""
        return await self.upload_tar(sandbox, pack_files(files), dest=dest, **options)

    async def upload_tar(
        self,
        sandbox: str,
        archive: Archive,
        *,
        dest: str | None = None,
        content_type: Literal["application/x-tar", "application/zstd"] = "application/x-tar",
        **options: Unpack[CallOptions],
    ) -> PushFilesResponse:
        """Unpacks a tar (or, with content_type application/zstd, a tar.zst) at `dest`. Up to 64 MiB it goes
        up in one PUT, past that in parts; a stream (an iterable of bytes or a binary file) is read part by
        part, never held whole. `timeout` and `deadline` bound the whole upload."""
        args = {"sandbox": sandbox, "dest": dest, "contentType": content_type}
        answer = await self._transport.run("upload", "uploadTar", args, options, data=upload_data(archive))
        return read_json("pushFiles", 200, answer).load(PushFilesResponse)

    async def download_tar(self, sandbox: str, paths: Iterable[str], **options: Unpack[CallOptions]) -> ByteStream:
        """the tar of `paths` as it streams in; the deadline bounds the whole download. Read it to its end
        or close it (`aclose`, or `async with`)."""
        parts = RequestParts(path={"id": sandbox}, query={"path": list(paths)})
        return ByteStream(await self._transport.open("pullFiles", parts, options), self._transport, "pullFiles")

    async def download(self, sandbox: str, paths: Iterable[str], **options: Unpack[CallOptions]) -> list[TarEntry]:
        """the entries of `paths`, read whole into memory; for large trees, use download_tar"""
        args = {"sandbox": sandbox, "paths": [str(path) for path in paths]}
        entries = await self._transport.run("download", "pullFiles", args, options)
        return [
            TarEntry(LEADING_DOTS.sub("", _named(name, kind)), kind, mode, size, mtime, _named(link), data)
            for name, kind, mode, size, mtime, link, data in entries
        ]

    async def read(self, sandbox: str, path: str, **options: Unpack[CallOptions]) -> bytes:
        """one file's bytes"""
        for entry in await self.download(sandbox, [path], **options):
            if entry.type == "file":
                return entry.data
        raise make_error(f"pullFiles: {path} is not a file", code="not_found", status=404, operation="pullFiles")


class Ports:
    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def expose(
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
        fields = {"port": port, "name": name, "public": public, "trusted": trusted}
        body = dump(ExposePortRequest, {key: value for key, value in fields.items() if value is not None})
        answer = await self._transport.json("exposePort", RequestParts(path={"id": sandbox}, body=body), options)
        return answer.load(Port)

    async def list(self, sandbox: str, **options: Unpack[CallOptions]) -> list[Port]:
        answer = await self._transport.json("listSandboxPorts", RequestParts(path={"id": sandbox}), options)
        return answer.load(PortList).ports

    async def held(self, **options: Unpack[CallOptions]) -> list[PortWithSandbox]:
        """every name the account holds, with the sandbox it points at"""
        return (await self._transport.json("listPorts", None, options)).load(HeldPortList).ports

    async def unexpose(self, sandbox: str, label: str, **options: Unpack[CallOptions]) -> None:
        await self._transport.json("unexposePort", RequestParts(path={"id": sandbox, "label": label}), options)

    async def release(self, label: str, **options: Unpack[CallOptions]) -> None:
        """gives a held name up"""
        await self._transport.json("deletePort", RequestParts(path={"label": label}), options)

    async def login(self, sandbox: str, label: str, **options: Unpack[CallOptions]) -> LoginResponse:
        """a one-time login URL for a private port"""
        answer = await self._transport.json(
            "createPortLogin", RequestParts(path={"id": sandbox, "label": label}), options
        )
        return answer.load(LoginResponse)


@dataclass
class ObjectPage(ListPage[Object]):
    """one page of a bucket's objects; `prefixes` as kyora answers them"""

    prefixes: list[str] = field(default_factory=list)


@dataclass
class ObjectInfo:
    """an object's headers, as a HEAD answers them"""

    size: int
    etag: str | None
    content_type: str | None
    last_modified: str | None


class Storage:
    """Object storage: buckets, their objects and CORS, S3 keys, and the audit trail."""

    def __init__(self, kyora: AsyncKyora) -> None:
        self._transport = kyora._wire
        self.buckets = Buckets(kyora)
        self.objects = Objects(kyora._wire)
        self.keys = StorageKeys(kyora._wire)

    async def audit(self, *, limit: int | None = None, **options: Unpack[CallOptions]) -> list[Event]:
        """the account's storage events, newest first"""
        answer = await self._transport.json("getStorageAudit", RequestParts(query={"limit": limit}), options)
        return answer.load(StorageAudit).events


class Buckets:
    def __init__(self, kyora: AsyncKyora) -> None:
        self._kyora = kyora
        self._transport = kyora._wire

    async def list(self, **options: Unpack[CallOptions]) -> list[Bucket]:
        return (await self._transport.json("listBuckets", None, options)).load(BucketList).buckets

    async def create(self, name: str, *, region: str | None = None, **options: Unpack[CallOptions]) -> Bucket:
        """a bucket in `region`, else the client's region, else where kyora picks"""
        region = region if region is not None else self._kyora.region
        body = dump(CreateBucketRequest, {"name": name, **({"region": region} if region is not None else {})})
        return (await self._transport.json("createBucket", RequestParts(body=body), options)).load(Bucket)

    async def get(self, name: str, **options: Unpack[CallOptions]) -> Bucket:
        answer = await self._transport.json("getBucket", RequestParts(path={"name": name}), options)
        return answer.load(Bucket)

    async def delete(self, name: str, *, force: bool = False, **options: Unpack[CallOptions]) -> DeleteBucketResponse:
        """Deletes a bucket. Without `force` one that holds objects is a `bucket_not_empty` error; with it
        its objects go first, a call at a time until kyora answers it deleted. `objects_deleted` sums what each
        answer reports, so a call retried after its answer was lost leaves that batch uncounted: take it as a
        lower bound. `timeout` and `deadline` bound the whole delete."""
        if not isinstance(force, bool):
            raise ArgumentTypeError("deleteBucket: force must be a boolean")
        until = end_of(options, self._transport.timeout)
        call: CallOptions = {**options, "timeout": math.inf, "deadline": until}
        parts = RequestParts(path={"name": name}, query={"force": True if force else None})
        deleted = 0
        while True:
            answer = await self._transport.json("deleteBucket", parts, call)
            complete = answer.status == 200
            if (
                not isinstance(answer.body, dict)
                or not (complete or (force and answer.status == 202))
                or answer.body.get("done") is not complete
                or answer.body.get("deleted") is not complete
            ):
                raise answer.invalid("invalid deletion progress")
            if complete:
                done = answer.load(DeleteBucketResponse)
                return done.model_copy(update={"objects_deleted": deleted + done.objects_deleted})
            deleted += answer.load(DeleteBucketProgress).objects_deleted

    async def cors(self, name: str, **options: Unpack[CallOptions]) -> BucketCors:
        answer = await self._transport.json("getBucketCors", RequestParts(path={"name": name}), options)
        return answer.load(BucketCors)

    async def set_cors(self, name: str, origins: Iterable[str], **options: Unpack[CallOptions]) -> BucketCors:
        """the origins browsers may reach the bucket's objects from"""
        parts = RequestParts(path={"name": name}, body={"origins": list(origins)})
        return (await self._transport.json("setBucketCors", parts, options)).load(BucketCors)

    async def clear_cors(self, name: str, **options: Unpack[CallOptions]) -> BucketCors:
        answer = await self._transport.json("deleteBucketCors", RequestParts(path={"name": name}), options)
        return answer.load(BucketCors)


class Objects:
    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def list(
        self,
        bucket: str,
        *,
        prefix: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
        **options: Unpack[CallOptions],
    ) -> ObjectPage:
        """one page of the bucket's objects, those under `prefix` only when it is set"""
        parts = RequestParts(path={"name": bucket}, query={"prefix": prefix, "cursor": cursor, "limit": limit})
        answer = (await self._transport.json("listObjects", parts, options)).load(ObjectList)
        return ObjectPage(answer.objects, answer.cursor or None, answer.prefixes)

    def iterate(
        self, bucket: str, *, prefix: str | None = None, limit: int | None = None, **options: Unpack[CallOptions]
    ) -> AsyncIterator[Object]:
        """every object under `prefix`, page after page"""
        return follow(
            "listObjects", lambda cursor: self.list(bucket, prefix=prefix, limit=limit, cursor=cursor, **options)
        )

    async def get(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> bytes:
        """the object's bytes, read whole into memory; for large objects, use get_stream"""
        parts = RequestParts(path={"name": bucket, "objectKey": key})
        return (await self._transport.read("getObject", parts, options))[2]

    async def get_stream(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> ByteStream:
        """the object as it streams in; the deadline bounds the whole download. Read it to its end or close
        it (`aclose`, or `async with`)."""
        parts = RequestParts(path={"name": bucket, "objectKey": key})
        return ByteStream(await self._transport.open("getObject", parts, options), self._transport, "getObject")

    async def head(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> ObjectInfo:
        """the object's size, etag, type and last change; a missing object is a not_found error"""
        parts = RequestParts(path={"name": bucket, "objectKey": key})
        try:
            status, headers, _ = await self._transport.read("headObject", parts, options)
        except KyoraError as missing:
            if missing.status != 404:
                raise
            raise make_error(
                f"headObject: {bucket}/{key} does not exist", code="not_found", status=404, operation="headObject"
            ) from None
        length = headers.get("content-length", "0")
        try:
            if not length.isascii() or not length.isdecimal():
                raise ValueError
            size = int(length)
        except ValueError:
            raise make_error(
                "headObject: invalid Content-Length", code="bad_response", status=status, operation="headObject"
            ) from None
        return ObjectInfo(size, headers.get("etag"), headers.get("content-type"), headers.get("last-modified"))

    async def put(
        self,
        bucket: str,
        key: str,
        data: Archive | str,
        *,
        content_type: str | None = None,
        **options: Unpack[CallOptions],
    ) -> PutObjectResponse:
        """Stores `data` at `key`. Up to 64 MiB it goes up in one PUT, past that in parts (a failed one
        aborts the upload); a stream (an iterable of bytes or a binary file) is read part by part, never
        held whole. `timeout` and `deadline` bound the whole upload."""
        args = {"bucket": bucket, "key": key, "contentType": content_type or "application/octet-stream"}
        given = upload_data(data.encode() if isinstance(data, str) else data)
        answer = await self._transport.run("upload", "putObject", args, options, data=given)
        return read_json("putObject", 200, answer).load(PutObjectResponse)

    async def delete(self, bucket: str, key: str, **options: Unpack[CallOptions]) -> None:
        """deletes an object; one that is not there is no error"""
        await self._transport.json("deleteObject", RequestParts(path={"name": bucket, "objectKey": key}), options)

    async def presign(
        self, bucket: str, request: PresignRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> PresignResponse:
        """a URL that GETs or PUTs one object without a token, until it expires"""
        parts = RequestParts(path={"name": bucket}, body=dump(PresignRequest, request))
        return (await self._transport.json("presignObject", parts, options)).load(PresignResponse)


class StorageKeys:
    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def list(self, **options: Unpack[CallOptions]) -> list[StorageKey]:
        return (await self._transport.json("listStorageKeys", None, options)).load(StorageKeyList).keys

    async def create(
        self, request: CreateStorageKeyRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> CreateStorageKeyResponse:
        """an S3 key for a bucket (or a prefix of it); its secret is in the answer only"""
        parts = RequestParts(body=dump(CreateStorageKeyRequest, request))
        return (await self._transport.json("createStorageKey", parts, options)).load(CreateStorageKeyResponse)

    async def revoke(self, id: str, **options: Unpack[CallOptions]) -> RevokeStorageKeyResponse:
        answer = await self._transport.json("deleteStorageKey", RequestParts(path={"id": id}), options)
        return answer.load(RevokeStorageKeyResponse)


class Domains:
    """Hostnames of yours that serve one of your public URL names (`label`) or public pages (`page`)."""

    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def create(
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
        if (label is None) == (page is None):
            raise ArgumentTypeError("createDomain: give exactly one of label and page")
        fields = {"hostname": hostname, "label": label, "page": page, "dcv": dcv}
        body = {key: value for key, value in fields.items() if value is not None}
        return (await self._transport.json("createDomain", RequestParts(body=body), options)).load(Domain)

    async def list(self, **options: Unpack[CallOptions]) -> list[Domain]:
        return (await self._transport.json("listDomains", None, options)).load(DomainList).domains

    async def get(self, hostname: str, **options: Unpack[CallOptions]) -> Domain:
        """its status, and the DNS records still missing"""
        answer = await self._transport.json("getDomain", RequestParts(path={"hostname": hostname}), options)
        return answer.load(Domain)

    async def delete(self, hostname: str, **options: Unpack[CallOptions]) -> bool:
        """removes a domain and its certificate; False when it was already gone (a retry that finds it gone
        counts as this call's)"""
        return await self._transport.deleted("deleteDomain", {"hostname": hostname}, options)


class Pages:
    """Bucket prefixes served as static sites."""

    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def publish(self, request: PublishPageRequest | Mapping[str, Any], **options: Unpack[CallOptions]) -> Page:
        """serves a bucket prefix; publishing a name you hold repoints it to the new prefix at once, and
        without a name kyora picks one (from `hint`, if given)"""
        body = dump(PublishPageRequest, request)
        return (await self._transport.json("publishPage", RequestParts(body=body), options)).load(Page)

    async def list(self, **options: Unpack[CallOptions]) -> list[Page]:
        return (await self._transport.json("listPages", None, options)).load(PageList).pages

    async def get(self, name: str, **options: Unpack[CallOptions]) -> Page:
        return (await self._transport.json("getPage", RequestParts(path={"name": name}), options)).load(Page)

    async def delete(self, name: str, **options: Unpack[CallOptions]) -> bool:
        """gives the name up; False when it was already gone (a retry that finds it gone counts as this call's)"""
        return await self._transport.deleted("deletePage", {"name": name}, options)

    async def login(self, name: str, **options: Unpack[CallOptions]) -> LoginResponse:
        """a one-time login URL for a private page"""
        answer = await self._transport.json("createPageLogin", RequestParts(path={"name": name}), options)
        return answer.load(LoginResponse)


class Tokens:
    """Your own tokens, or with `org` an organization's."""

    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def list(self, *, org: str | None = None, **options: Unpack[CallOptions]) -> list[Token]:
        if org == "":
            raise ArgumentError("org must not be empty")
        if org is not None:
            answer = await self._transport.json("listOrgTokens", RequestParts(path={"org": org}), options)
        else:
            answer = await self._transport.json("listTokens", None, options)
        return answer.load(TokenList).tokens

    async def create(
        self, request: CreateTokenRequest | Mapping[str, Any], *, org: str | None = None, **options: Unpack[CallOptions]
    ) -> CreateTokenResponse:
        """a new token; its secret is in the answer only"""
        body = dump(CreateTokenRequest, request)
        if org == "":
            raise ArgumentError("org must not be empty")
        if org is not None:
            answer = await self._transport.json("createOrgToken", RequestParts(path={"org": org}, body=body), options)
        else:
            answer = await self._transport.json("createToken", RequestParts(body=body), options)
        return answer.load(CreateTokenResponse)

    async def delete(self, id: str, *, org: str | None = None, **options: Unpack[CallOptions]) -> None:
        """revokes a token"""
        if org == "":
            raise ArgumentError("org must not be empty")
        if org is not None:
            await self._transport.json("deleteOrgToken", RequestParts(path={"org": org, "id": id}), options)
        else:
            await self._transport.json("deleteToken", RequestParts(path={"id": id}), options)


class Secrets:
    """The account's secrets, by id (sec_...) or name; never their values."""

    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def list(self, **options: Unpack[CallOptions]) -> list[Secret]:
        return (await self._transport.json("listSecrets", None, options)).load(SecretList).secrets

    async def get(self, id: str, **options: Unpack[CallOptions]) -> Secret:
        answer = await self._transport.json("getSecret", RequestParts(path={"id": id}), options)
        return answer.load(Secret)

    async def create(self, request: CreateSecretRequest | Mapping[str, Any], **options: Unpack[CallOptions]) -> Secret:
        body = dump(CreateSecretRequest, request)
        answer = await self._transport.json("createSecret", RequestParts(body=body), options)
        return answer.load(Secret)

    async def rotate(
        self, id: str, request: RotateSecretRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> Secret:
        """a new value, and optionally new hosts or sandbox"""
        body = dump(RotateSecretRequest, request)
        answer = await self._transport.json("rotateSecret", RequestParts(path={"id": id}, body=body), options)
        return answer.load(Secret)

    async def delete(self, id: str, **options: Unpack[CallOptions]) -> None:
        """deletes a secret with its bindings and deliveries"""
        await self._transport.json("deleteSecret", RequestParts(path={"id": id}), options)

    async def create_binding(
        self, id: str, request: CreateSecretBindingRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> SecretBinding:
        """code in a sandbox created with proxy_secrets sends its request to the egress broker at
        $KYORA_EGRESS_URL/<binding id>/<path>, which adds the secret and passes it on to the binding's host;
        a request straight to the host gets nothing added"""
        body = dump(CreateSecretBindingRequest, request)
        answer = await self._transport.json("createSecretBinding", RequestParts(path={"id": id}, body=body), options)
        return answer.load(SecretBinding)

    async def update_binding(
        self,
        id: str,
        binding: str,
        change: UpdateSecretGrantRequest | Mapping[str, Any],
        **options: Unpack[CallOptions],
    ) -> SecretBinding:
        parts = RequestParts(path={"id": id, "binding": binding}, body=dump(UpdateSecretGrantRequest, change))
        answer = await self._transport.json("updateSecretBinding", parts, options)
        return answer.load(SecretBinding)

    async def delete_binding(self, id: str, binding: str, **options: Unpack[CallOptions]) -> None:
        await self._transport.json("deleteSecretBinding", RequestParts(path={"id": id, "binding": binding}), options)

    async def create_delivery(
        self, id: str, request: CreateSecretDeliveryRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> SecretDelivery:
        """sandboxes in the delivery's scope receive the value as an env variable or a file"""
        if not isinstance(request, BaseModel):
            request = DELIVERY_REQUEST.validate_python(dict(request))
        body = dump(type(request), request)
        answer = await self._transport.json("createSecretDelivery", RequestParts(path={"id": id}, body=body), options)
        return answer.load(SecretDelivery)

    async def update_delivery(
        self,
        id: str,
        delivery: str,
        change: UpdateSecretGrantRequest | Mapping[str, Any],
        **options: Unpack[CallOptions],
    ) -> SecretDelivery:
        parts = RequestParts(path={"id": id, "delivery": delivery}, body=dump(UpdateSecretGrantRequest, change))
        answer = await self._transport.json("updateSecretDelivery", parts, options)
        return answer.load(SecretDelivery)

    async def delete_delivery(self, id: str, delivery: str, **options: Unpack[CallOptions]) -> None:
        await self._transport.json("deleteSecretDelivery", RequestParts(path={"id": id, "delivery": delivery}), options)


class Networks:
    """The account's private networks: a sandbox joins one at create (`private_network`, or `private_networks` for
    several) and reaches its other members on their private addresses. Private networks are enabled per account;
    until then these calls fail with `privnet_not_enabled`."""

    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def list(self, **options: Unpack[CallOptions]) -> list[Network]:
        answer = await self._transport.json("listNetworks", None, options)
        return answer.load(NetworkList).networks

    async def create(
        self, request: CreateNetworkRequest | Mapping[str, Any], **options: Unpack[CallOptions]
    ) -> Network:
        body = dump(CreateNetworkRequest, request)
        answer = await self._transport.json("createNetwork", RequestParts(body=body), options)
        return answer.load(Network)

    async def get(self, id: str, **options: Unpack[CallOptions]) -> Network:
        answer = await self._transport.json("getNetwork", RequestParts(path={"id": id}), options)
        return answer.load(Network)

    async def delete(self, id: str, **options: Unpack[CallOptions]) -> None:
        """a network with members is refused (network_has_members): delete them first"""
        await self._transport.json("deleteNetwork", RequestParts(path={"id": id}), options)
