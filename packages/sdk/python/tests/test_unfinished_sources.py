"""An upload is completed only with all that its source has: whatever else ends the source fails the upload."""

import asyncio
import re
import sys
import threading
import time

import anyio
import pytest
from fakes import json

from kyora import AsyncKyora, Kyora, KyoraError, _client, _engine

pytestmark = pytest.mark.anyio
KiB = 1024
CHUNKS = 40
SIZE = 16 * KiB
LIMITS = {"in one request": 1024 * KiB, "in parts": 64 * KiB}
BOUNDS = {"unbounded": {}, "bounded": {"timeout": 30}}


class Server:
    """takes an upload in one request or in parts; `.completed` has the bytes of each one that was completed"""

    def __init__(self):
        self.parts = {}
        self.completed = []
        self.aborted = threading.Event()

    def __call__(self, r, i):
        path = r.url.path
        if r.method == "DELETE":
            self.aborted.set()
            return json(204)
        if path.endswith("/uploads"):
            expires = "2030-01-01T00:00:00Z"
            return json(201, {"uploadId": "up_1", "partSize": 64 * KiB, "maxPartBytes": 64 * KiB, "expiresAt": expires})
        if part := re.search(r"/parts/(\d+)$", path):
            self.parts[int(part[1])] = len(r.body)
            return json(200, {"n": int(part[1]), "etag": f"e{part[1]}"})
        self.completed.append(sum(self.parts.values()) if "/uploads/" in path else len(r.body))
        return json(200, {"bytes": self.completed[-1], "entries": 1, "durationMs": 1})


@pytest.fixture(params=LIMITS)
def limit(request, monkeypatch):
    monkeypatch.setattr(_client, "JOINED_BYTES", SIZE, raising=False)
    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", LIMITS[request.param])
    return request.param


@pytest.fixture(params=BOUNDS)
def bound(request):
    return BOUNDS[request.param]


async def chunks(end=lambda: None, when=None, waits=True, works=30):
    """at half of its chunks `end` is called, with the source at work or as soon as it has given a chunk"""
    for n in range(CHUNKS):
        if n == CHUNKS // 2:
            if when == "at work":
                end()
                await asyncio.sleep(works)
            elif when == "between two chunks":
                asyncio.get_running_loop().call_soon(end)
        yield b"x" * SIZE
        if waits:
            await asyncio.sleep(0)


async def cancelled_by_itself(when, waits):
    async for chunk in chunks(asyncio.current_task().cancel, when, waits):
        yield chunk


async def in_a_timeout(when, waits):
    with anyio.fail_after(60) as scope:

        def passes():
            scope.deadline = anyio.current_time()

        async for chunk in chunks(passes, when, waits):
            yield chunk


async def in_a_group(when, waits):
    failing = asyncio.Event()

    async def fails():
        await failing.wait()
        raise OSError("the other half failed")

    async with asyncio.TaskGroup() as group:
        group.create_task(fails())
        async for chunk in chunks(failing.set, when, waits):
            yield chunk


def nothing_was_completed(server, limit):
    assert server.completed == []
    if limit == "in parts" and server.parts:
        assert server.aborted.wait(5)


ends = pytest.mark.parametrize(
    "source",
    [
        cancelled_by_itself,
        in_a_timeout,
        pytest.param(in_a_group, marks=pytest.mark.skipif(sys.version_info < (3, 11), reason="has no TaskGroup")),
    ],
)


async def test_a_source_that_is_read_to_its_end_is_uploaded_whole(client, limit, bound):
    server = Server()
    kyora, _ = client(server)
    assert (await kyora.files.upload_tar("sb_1", chunks(), **bound)).bytes == CHUNKS * SIZE
    assert server.completed == [CHUNKS * SIZE]


@pytest.mark.parametrize("when", ["at work", "between two chunks"])
@ends
async def test_a_source_that_is_cancelled_from_inside_completes_nothing(client, limit, bound, source, when):
    server = Server()
    kyora, _ = client(server)
    raised = await asyncio.gather(kyora.files.upload_tar("sb_1", source(when, True), **bound), return_exceptions=True)
    lost = sys.version_info < (3, 11) and source is cancelled_by_itself and when == "between two chunks"
    if lost and bound and limit == "in parts":
        # there a cancel while a part is sent can't be told from that of a timeout which is over by the next chunk
        assert server.completed == [CHUNKS * SIZE]
        return
    expected = {cancelled_by_itself: "CancelledError", in_a_timeout: "TimeoutError", in_a_group: "ExceptionGroup"}
    # without a deadline the source runs in the caller's task, where a cancel between two chunks can be the upload's
    also = {"CancelledError"} if not bound and when == "between two chunks" else set()
    assert type(raised[0]).__name__ in {expected[source], *also}
    await kyora.aclose()
    nothing_was_completed(server, limit)


@ends
async def test_a_source_that_never_waits_is_whole_or_fails(client, limit, source):
    server = Server()
    kyora, _ = client(server)
    upload = kyora.files.upload_tar("sb_1", source("between two chunks", False), timeout=30)
    raised = await asyncio.gather(upload, return_exceptions=True)
    await kyora.aclose()
    if isinstance(raised[0], BaseException):
        nothing_was_completed(server, limit)
    else:
        assert server.completed == [CHUNKS * SIZE]


@pytest.mark.parametrize("when", ["at work", "between two chunks"])
@pytest.mark.parametrize("end", ["cancelled", "closed"])
async def test_an_upload_that_is_left_completes_nothing(client, limit, bound, end, when):
    server = Server()
    kyora, _ = client(server)
    closing = []

    def ends():
        if end == "cancelled":
            upload.cancel()
        else:
            closing.append(asyncio.ensure_future(kyora.aclose()))

    # a closed client leaves a source at work alone, and gets the rest of its chunks
    source = chunks(ends, when, works=30 if end == "cancelled" else 0.5)
    upload = asyncio.ensure_future(kyora.files.upload_tar("sb_1", source, **bound))
    with pytest.raises(asyncio.CancelledError if end == "cancelled" else RuntimeError) as raised:
        await upload
    assert end == "cancelled" or "the client has been closed" in str(raised.value)
    await kyora.aclose()
    nothing_was_completed(server, limit)


@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
@pytest.mark.parametrize("end", ["raises", "deadline"])
async def test_a_source_that_fails_or_takes_too_long_completes_nothing(serve, limit, bound, end, kind):
    mine = ValueError("mine")

    def fails():
        if end == "raises":
            raise mine

    server = Server()
    kyora = kind(token="kyora_test", base_url=serve(server).url)
    options = {"timeout": 0.5} if end == "deadline" else bound
    with pytest.raises(KyoraError if end == "deadline" else ValueError) as raised:
        uploaded = kyora.files.upload_tar("sb_1", chunks(fails, "at work"), **options)
        if kind is AsyncKyora:
            await uploaded
    assert raised.value.code == "timeout" if end == "deadline" else raised.value is mine
    if kind is AsyncKyora:
        await kyora.aclose()
    else:
        kyora.close()
    nothing_was_completed(server, limit)


@pytest.mark.parametrize("when", ["at work", "between two chunks"])
@pytest.mark.parametrize("kind", ["own", "generator"])
def test_a_loop_that_ends_completes_nothing(serve, limit, bound, kind, when):
    server = Server()
    fake = serve(server)
    closed = []

    class Own:
        def __init__(self, chunks):
            self.chunks = chunks

        def __aiter__(self):
            return self

        async def __anext__(self):
            return await self.chunks.__anext__()

        async def aclose(self):
            closed.append("begins")
            await asyncio.sleep(0)
            closed.append("ends")

    async def main():
        kyora = AsyncKyora(token="kyora_test", base_url=fake.url)
        returns = asyncio.Event()
        source = chunks(returns.set, when)
        upload = asyncio.ensure_future(
            kyora.files.upload_tar("sb_1", Own(source) if kind == "own" else source, **bound)
        )
        await returns.wait()
        return upload

    upload = asyncio.run(main())
    if when == "at work" or not upload.done() or upload.cancelled():
        assert upload.cancelled()
        nothing_was_completed(server, limit)
    assert closed == (["begins", "ends"] if kind == "own" else [])


class Own:
    """a source that isn't a generator, whose close nobody else would call"""

    def __init__(self, stalls=False, close=lambda: asyncio.sleep(0)):
        self.stalls = stalls
        self.close = close
        self.asked = asyncio.Event()
        self.left = CHUNKS
        self.closes = []

    def __aiter__(self):
        return self

    async def __anext__(self):
        await asyncio.sleep(0)
        self.left -= 1
        if self.stalls and self.left < CHUNKS // 2:
            self.asked.set()
            await asyncio.sleep(30)
        if self.left < 0:
            raise StopAsyncIteration
        return b"x" * SIZE

    async def aclose(self):
        self.closes.append("begins")
        try:
            await self.close()
        finally:
            self.closes.append("ends")


def test_a_source_is_closed_when_its_loop_ends_right_after_the_cancel(serve, limit, bound):
    fake = serve(Server())
    source = Own(stalls=True)

    async def main():
        kyora = AsyncKyora(token="kyora_test", base_url=fake.url)
        upload = asyncio.ensure_future(kyora.files.upload_tar("sb_1", source, **bound))
        await source.asked.wait()
        # anyio cancels again and again until the scope is left
        for _ in range(3):
            upload.cancel()
            await asyncio.sleep(0)

    asyncio.run(main())
    assert source.closes == ["begins", "ends"]


@pytest.mark.parametrize("stalls", [True, False], ids=["at work", "between two chunks"])
def test_a_loop_that_ends_does_not_wait_for_a_close(serve, bound, stalls, monkeypatch):
    monkeypatch.setattr(_client, "JOINED_BYTES", SIZE)
    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", LIMITS["in parts"])
    sending, server = threading.Event(), Server()

    async def handler(r, i):
        if r.url.path.endswith("/parts/1") and not stalls:
            sending.set()
            await asyncio.sleep(30)
        return server(r, i)

    fake = serve(handler)
    source = Own(stalls, close=lambda: asyncio.sleep(30))

    async def main():
        kyora = AsyncKyora(token="kyora_test", base_url=fake.url)
        upload = asyncio.ensure_future(kyora.files.upload_tar("sb_1", source, **bound))
        while not (source.asked if stalls else sending).is_set():
            await asyncio.sleep(0.01)
        return upload, time.monotonic()

    upload, began = asyncio.run(main())
    assert upload.cancelled() and time.monotonic() - began < 3
    assert source.closes[0] == "begins"


def test_a_source_is_closed_when_the_cancel_comes_after_the_answer(serve, monkeypatch):
    """and before the native side has asked for the close"""
    take = _engine.Call._take

    async def cut(self, limit):
        raise asyncio.CancelledError

    monkeypatch.setattr(_engine.Call, "_closed", cut)
    monkeypatch.setattr(_engine.Call, "_take", lambda self, asked: asked[0] == "close" or take(self, asked))
    fake = serve(lambda r, i: json(400, {"error": "invalid_request", "message": "no"}))
    source = Own()

    async def main():
        kyora = AsyncKyora(token="kyora_test", base_url=fake.url)
        await asyncio.gather(kyora.files.upload_tar("sb_1", source), return_exceptions=True)

    asyncio.run(main())
    assert source.closes == ["begins", "ends"]


async def test_a_source_is_closed_when_the_loop_ends_as_it_is_asked_for_a_chunk(client, monkeypatch):
    """the task that is to ask it is cancelled before its first step, and the native side asks for the close too late"""
    take = _engine.Call._take

    def taken(self, asked):
        if asked[0] != "close":
            take(self, asked)
        if asked[0] == "pull":
            upload.cancel()
            self._worker.cancel()

    monkeypatch.setattr(_engine.Call, "_take", taken)
    kyora, _ = client(lambda r, i: json(400, {"error": "invalid_request", "message": "no"}))
    source = Own()
    upload = asyncio.ensure_future(kyora.files.upload_tar("sb_1", source, timeout=20))
    with pytest.raises(asyncio.CancelledError):
        await upload
    await kyora.aclose()
    assert source.closes == ["begins", "ends"]


async def test_a_source_is_closed_when_the_loop_ends_as_its_close_is_asked_for(client, monkeypatch):
    """then the task that is to close it is cancelled before its first step"""
    take = _engine.Call._take

    def taken(self, asked):
        take(self, asked)
        if asked[0] == "close":
            self._worker.cancel()

    monkeypatch.setattr(_engine.Call, "_take", taken)
    kyora, _ = client(lambda r, i: json(400, {"error": "invalid_request", "message": "no"}))
    source = Own()
    with pytest.raises(KyoraError):
        await kyora.files.upload_tar("sb_1", source)
    await kyora.aclose()
    assert source.closes == ["begins", "ends"]


async def test_a_source_that_has_failed_is_not_asked_again(client):
    """a generator says that it is at its end then"""
    said = []

    class Reply:
        def chunk(self, chunk):
            said.append(chunk)

        def failed(self):
            said.append("failed")

    async def source():
        yield b"x"
        raise ValueError

    kyora, _ = client(Server())
    call = _engine.Call(kyora._engine, _engine.INF, None, _client.PartSource(source()))
    for number in range(2):
        await call._answer(("pull", number, Reply()))
    assert said == ["failed", "failed"]


async def test_a_source_is_closed_once(client, limit, bound):
    """here before the cancel, since it was read to its end"""
    arrived = asyncio.Event()
    server = Server()

    async def handler(r, i):
        if r.method == "DELETE" or r.url.path.endswith("/uploads") or "/parts/" in r.url.path:
            return server(r, i)
        arrived.set()
        await asyncio.sleep(30)

    kyora, _ = client(handler)
    source = Own()
    upload = asyncio.ensure_future(kyora.files.upload_tar("sb_1", source, **bound))
    await arrived.wait()
    while len(source.closes) < 2:
        await asyncio.sleep(0.01)
    upload.cancel()
    with pytest.raises(asyncio.CancelledError):
        await upload
    await kyora.aclose()
    assert source.closes == ["begins", "ends"]


async def test_a_close_that_does_not_end_is_cut(client, bound, monkeypatch):
    monkeypatch.setattr(_engine, "CLEANUP_TIMEOUT", 0.2)
    kyora, _ = client(lambda r, i: json(400, {"error": "invalid_request", "message": "no"}))
    source = Own(close=lambda: asyncio.sleep(30))
    with pytest.raises(KyoraError):
        await kyora.files.upload_tar("sb_1", source, **bound)
    await asyncio.sleep(0.3)
    assert source.closes == ["begins", "ends"]
    assert not kyora._engine._tasks


@pytest.mark.skipif(sys.version_info < (3, 11), reason="has no asyncio.timeout")
@pytest.mark.parametrize("whole", [30, 0.2])
async def test_a_timeout_around_each_chunk_does_not_end_the_upload(client, monkeypatch, whole):
    """it passes while a part is sent, and by the next chunk it is left; one around all of them still counts"""
    monkeypatch.setattr(_client, "JOINED_BYTES", SIZE)
    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", LIMITS["in parts"])
    server = Server()

    async def slow(r, i):
        await asyncio.sleep(0.3 if r.url.path.endswith("/parts/2") else 0)
        return server(r, i)

    async def source():
        async with asyncio.timeout(whole):
            for _ in range(CHUNKS):
                async with asyncio.timeout(0.1):
                    yield b"x" * SIZE
                await asyncio.sleep(0)

    kyora, _ = client(slow)
    raised = (await asyncio.gather(kyora.files.upload_tar("sb_1", source(), timeout=30), return_exceptions=True))[0]
    assert isinstance(raised, TimeoutError) == (whole < 1)
    assert server.completed == ([] if whole < 1 else [CHUNKS * SIZE])


async def test_a_program_does_not_wait_for_the_end_of_a_source(serve, monkeypatch):
    """in a thread of its own, since a loop that ended wrongly would never come back"""
    monkeypatch.setattr(_client, "JOINED_BYTES", SIZE)
    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 2 * SIZE)
    go = threading.Event()

    async def stalled(r, i):
        await asyncio.to_thread(go.wait, 20)
        return json(204)

    fake = serve(stalled)
    seen = []

    async def source():
        try:
            async for chunk in chunks():
                yield chunk
        finally:
            seen.append("closing")
            await asyncio.sleep(20)

    async def main():
        kyora = AsyncKyora(token="kyora_test", base_url=fake.url)
        upload = asyncio.ensure_future(kyora.files.upload_tar("sb_1", source(), timeout=30))
        while not fake.requests:
            await asyncio.sleep(0.01)
        return upload

    try:
        upload = await asyncio.wait_for(asyncio.to_thread(asyncio.run, main()), 10)
    finally:
        go.set()
    assert upload.cancelled() and seen == ["closing"]
