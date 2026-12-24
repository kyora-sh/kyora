from __future__ import annotations

import asyncio
import inspect
import json as jsonlib
import os
import signal
import socket
import sys
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any, TypeVar

import httpx
import pytest

from kyora import AsyncKyora, Retry

ID = "0123456789abcdef0123456789abcdef"
T = TypeVar("T")


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@dataclass
class Recorded:
    method: str
    url: httpx.URL
    headers: httpx.Headers
    body: bytes
    json: Any


Handler = Callable[[Recorded, int], Any]


class Answers:
    """answers requests from `handler` and records them"""

    def __init__(self, handler: Handler) -> None:
        self.handler = handler
        self.requests: list[Recorded] = []
        self.failures: list[Exception] = []

    async def answer(self, method: str, url: httpx.URL, headers: httpx.Headers, body: bytes) -> httpx.Response:
        try:
            parsed = jsonlib.loads(body) if body else None
        except ValueError:
            parsed = None
        request = Recorded(method, url, headers, body, parsed)
        self.requests.append(request)
        try:
            answer = self.handler(request, len(self.requests) - 1)
            answer = await answer if inspect.isawaitable(answer) else answer
            if not isinstance(answer, httpx.Response):
                raise TypeError(f"the handler answered {answer!r}")
            return answer
        except httpx.TransportError:
            raise
        except Exception as failure:
            self.failures.append(failure)
            raise httpx.TransportError("the handler failed") from failure

    def check(self) -> None:
        """a handler or a body that failed fails its test"""
        if self.failures:
            raise self.failures[0]


class InMemory(Answers, httpx.AsyncBaseTransport):
    """the transport of an `http_client` of the caller's own, for what no server can bring about: an error
    text, a close that takes its time, a cancellation at the last byte read"""

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        response = await self.answer(request.method, request.url, request.headers, await request.aread())
        if isinstance(response.stream, Lines):
            response.stream.grace = 0
        return response


class Gone(Exception):
    """the client let go of the connection"""


class Connection(asyncio.StreamReaderProtocol):
    """one HTTP/1.1 connection: its requests, and whether the client is still there"""

    def __init__(self, fake: Fake) -> None:
        super().__init__(asyncio.StreamReader(), self.opened)
        self.fake = fake
        self.gone = asyncio.Event()

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        # a head and its body go out in two writes, and the second must not wait for the client's receipt
        transport.get_extra_info("socket").setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        super().connection_made(transport)

    def eof_received(self) -> bool:
        super().eof_received()
        return False

    def connection_lost(self, exc: Exception | None) -> None:
        self.gone.set()
        super().connection_lost(exc)

    async def opened(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        self.fake.connections[task] = writer
        try:
            while await self.exchange(reader, writer):
                pass
        except (Gone, ConnectionError, asyncio.IncompleteReadError):
            pass
        except Exception as unreadable:
            self.fake.failures.append(unreadable)
        finally:
            del self.fake.connections[task]
            writer.close()

    async def while_there(self, awaitable: Awaitable[T]) -> T:
        """`awaitable`, cancelled once the client is gone"""
        work, gone = asyncio.ensure_future(awaitable), asyncio.ensure_future(self.gone.wait())
        try:
            await asyncio.wait({work, gone}, return_when=asyncio.FIRST_COMPLETED)
            if work.done():
                return work.result()
            raise Gone
        finally:
            gone.cancel()
            if not work.done():
                work.cancel()
                await asyncio.wait({work})

    async def exchange(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> bool:
        """one request and its answer; False when the connection ends with it"""
        lines = (await reader.readuntil(b"\r\n\r\n")).split(b"\r\n")[:-2]
        method, target, _ = lines[0].decode("ascii").split(" ")
        headers = httpx.Headers([tuple(part.strip() for part in line.split(b":", 1)) for line in lines[1:]])
        url, body = httpx.URL(self.fake.url + target), await read_body(reader, headers)
        try:
            response = await self.while_there(self.fake.answer(method, url, headers, body))
        except httpx.TransportError:
            return False
        try:
            return await self.respond(writer, method, response)
        except (Gone, ConnectionError):
            raise
        except Exception as failure:
            self.fake.failures.append(failure)
            return False
        finally:
            await response.stream.aclose()

    async def respond(self, writer: asyncio.StreamWriter, method: str, response: httpx.Response) -> bool:
        bodiless = method == "HEAD" or response.status_code in (204, 304)
        chunked = not bodiless and "content-length" not in response.headers
        head = [b"HTTP/1.1 %d %s" % (response.status_code, response.reason_phrase.encode())]
        head += [name + b": " + value for name, value in response.headers.raw]
        head += [b"transfer-encoding: chunked"] if chunked else []
        writer.write(b"\r\n".join(head) + b"\r\n\r\n")
        if bodiless:
            return True
        chunks = response.stream.__aiter__()
        while True:
            try:
                chunk = await self.while_there(chunks.__anext__())
            except StopAsyncIteration:
                break
            except httpx.TransportError:
                writer.close()
                return False
            if writer.is_closing():
                raise Gone
            if chunk:
                writer.write(b"%x\r\n%s\r\n" % (len(chunk), chunk) if chunked else chunk)
                await writer.drain()
        writer.write(b"0\r\n\r\n" if chunked else b"")
        return True


def allow_resets(loop: asyncio.AbstractEventLoop) -> None:
    """asyncio on Windows raises in a callback of its own when it closes a connection that the client has reset"""
    before = loop.get_exception_handler() or asyncio.BaseEventLoop.default_exception_handler

    def handle(loop: asyncio.AbstractEventLoop, context: dict[str, Any]) -> None:
        if not isinstance(context.get("exception"), ConnectionResetError):
            before(loop, context)

    loop.set_exception_handler(handle)


async def read_body(reader: asyncio.StreamReader, headers: httpx.Headers) -> bytes:
    if headers.get("transfer-encoding") != "chunked":
        return await reader.readexactly(int(headers.get("content-length", 0)))
    chunks = []
    while size := int(await reader.readuntil(b"\r\n"), 16):
        chunks.append(await reader.readexactly(size))
        await reader.readexactly(2)
    await reader.readexactly(2)
    return b"".join(chunks)


class Fake(Answers):
    """kyora on a local port. It runs on `loop`, or without one on a thread of its own, for a blocking client.
    A handler or a body that raises an httpx.TransportError breaks the connection off."""

    def __init__(self, handler: Handler, loop: asyncio.AbstractEventLoop | None = None) -> None:
        super().__init__(handler)
        self.connections: dict[asyncio.Task[Any] | None, asyncio.StreamWriter] = {}
        self.socket = socket.create_server(("127.0.0.1", 0), backlog=128)
        self.url = f"http://127.0.0.1:{self.socket.getsockname()[1]}"
        self.thread: threading.Thread | None = None
        if loop is None:
            loop = asyncio.new_event_loop()
            self.thread = threading.Thread(target=loop.run_forever, name="fake kyora", daemon=True)
            self.thread.start()
        self.loop = loop
        self.serving = (
            asyncio.run_coroutine_threadsafe(self.serve(), loop) if self.thread else loop.create_task(self.serve())
        )

    async def serve(self) -> asyncio.Server:
        if sys.platform == "win32":
            allow_resets(self.loop)
        return await self.loop.create_server(lambda: Connection(self), sock=self.socket)

    async def stop(self) -> None:
        serving = self.serving if isinstance(self.serving, asyncio.Task) else asyncio.wrap_future(self.serving)
        (await serving).close()
        for writer in self.connections.values():
            writer.transport.abort()
        if self.connections:
            await asyncio.wait(set(self.connections), timeout=5)

    def close(self) -> None:
        """for a fake on a thread of its own"""
        assert self.thread is not None
        asyncio.run_coroutine_threadsafe(self.stop(), self.loop).result(10)
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join()
        self.loop.close()
        self.check()


def json(status: int, body: Any = None, headers: dict[str, str] | None = None) -> httpx.Response:
    if status == 204:
        return httpx.Response(204, headers=headers)
    return httpx.Response(status, json=body, headers=headers)


def error(status: int, code: str, extra: dict[str, Any] | None = None, headers: dict[str, str] | None = None):
    return json(status, {"error": code, "message": f"{code} happened", **(extra or {})}, headers)


class Lines(httpx.AsyncByteStream):
    def __init__(self, chunks: list[Any], hang: bool, broken: bool) -> None:
        self.chunks = chunks
        self.hang = hang
        self.broken = broken
        self.closed = False
        self.grace = 5.0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield (chunk if isinstance(chunk, str) else jsonlib.dumps(chunk) + "\n").encode()
        if self.broken:
            raise httpx.ReadError("connection reset")
        if self.hang:
            await asyncio.Event().wait()

    async def aclose(self) -> None:
        self.closed = True


class SlowClose(Lines):
    async def aclose(self) -> None:
        await asyncio.sleep(0.2)
        await super().aclose()


async def late(body: Lines) -> httpx.Response:
    """an answer that comes although its request was cancelled"""
    try:
        await asyncio.Event().wait()
    except asyncio.CancelledError:
        await asyncio.sleep(0.05)
    return httpx.Response(200, stream=body)


def ndjson(chunks: list[Any], *, hang: bool = False, broken: bool = False, headers: dict[str, str] | None = None):
    """an NDJSON stream, one chunk per entry (a string is sent as is); `hang`: stays open after the last"""
    return httpx.Response(
        200,
        headers={"content-type": "application/x-ndjson", **(headers or {})},
        stream=Lines(chunks, hang, broken),
    )


def hang() -> Any:
    return asyncio.Event().wait()


def sandbox(id: str, **extra: Any) -> dict[str, Any]:
    return {
        "id": id,
        "status": "running",
        "shareable": True,
        "network": "none",
        "egressAllow": [],
        "vcpus": 2,
        "allocatedVcpus": 2,
        "memoryMb": 4096,
        "diskGb": 30,
        "image": "default",
        "labels": {},
        "ttlSeconds": 3600,
        "idleSeconds": 0,
        "createdAt": "2026-01-01T00:00:00Z",
        "expiresAt": None,
        **extra,
    }


def page(name: str, prefix: str) -> dict[str, Any]:
    return {
        "name": name,
        "url": f"https://{name}.example.test/",
        "private": False,
        "bucket": "site",
        "prefix": prefix,
        "region": "eu",
        "spa": False,
        "notFound": "404.html",
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z",
    }


def domain(hostname: str, **target: str) -> dict[str, Any]:
    return {
        "hostname": hostname,
        "label": target.get("page") or target["label"],
        **target,
        "status": "unverified",
        "reason": None,
        "attached": True,
        "dcv": "http",
        "url": f"https://{hostname}/",
        "records": [],
        "createdAt": "2026-01-01T00:00:00Z",
        "checkedAt": None,
    }


def interrupt() -> None:
    """Ctrl-C while the main thread waits. On Windows os.kill would end the process instead"""
    if sys.platform == "win32":
        signal.raise_signal(signal.SIGINT)
    else:
        os.kill(os.getpid(), signal.SIGINT)


async def released(*streams: Lines) -> bool:
    """whether the client let go of these bodies, or read them to their end. In memory nobody closes a body
    but the client, so there it has to be done already"""
    until = time.monotonic() + max(stream.grace for stream in streams)
    while not all(stream.closed for stream in streams) and time.monotonic() < until:
        await asyncio.sleep(0.001)
    return all(stream.closed for stream in streams)


@pytest.fixture
async def client(anyio_backend: str):
    made: list[tuple[Fake, AsyncKyora]] = []

    def make(handler: Handler, **options: Any) -> tuple[AsyncKyora, list[Recorded]]:
        fake = Fake(handler, asyncio.get_running_loop())
        options.setdefault("retry", Retry(base_delay=0.001, max_delay=0.005))
        kyora = AsyncKyora(token="kyora_test", **{"base_url": fake.url, **options})
        made.append((fake, kyora))
        return kyora, fake.requests

    yield make
    for fake, kyora in made:
        await kyora.aclose()
        await fake.stop()
        fake.check()


@pytest.fixture
async def in_memory(anyio_backend: str):
    """`client`, over an `http_client` of the caller's own that never leaves the process"""
    made: list[tuple[InMemory, AsyncKyora, httpx.AsyncClient]] = []

    def make(handler: Handler, **options: Any) -> tuple[AsyncKyora, list[Recorded]]:
        transport = InMemory(handler)
        http = httpx.AsyncClient(transport=transport)
        options.setdefault("retry", Retry(base_delay=0.001, max_delay=0.005))
        kyora = AsyncKyora(token="kyora_test", base_url="https://kyora.test", http_client=http, **options)
        made.append((transport, kyora, http))
        return kyora, transport.requests

    yield make
    for transport, kyora, http in made:
        await kyora.aclose()
        await http.aclose()
        transport.check()


@pytest.fixture(params=["server", "in memory"])
def either(request: pytest.FixtureRequest, client, in_memory):
    """`client` and `in_memory` in turn: over a connection httpx closes a stream that the SDK forgot"""
    return client if request.param == "server" else in_memory


@pytest.fixture
def serve():
    """a fake on a thread of its own, for a blocking client"""
    made: list[Fake] = []

    def make(handler: Handler) -> Fake:
        made.append(Fake(handler))
        return made[-1]

    yield make
    for fake in made:
        fake.close()
