"""An upload is completed only with all that its source has: whatever else ends the source fails the upload."""

import asyncio
import re
import sys
import threading

import anyio
import pytest
from fakes import json

from kyora import AsyncKyora, Kyora, KyoraError, _client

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
            closed.append(True)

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
    assert closed == ([True] if kind == "own" else [])


async def test_a_program_does_not_wait_for_the_end_of_a_source(serve, monkeypatch):
    """in a thread of its own, since a loop that ended wrongly would never come back"""
    monkeypatch.setattr(_client, "JOINED_BYTES", SIZE)
    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 2 * SIZE)
    go = threading.Event()
    fake = serve(lambda r, i: asyncio.to_thread(go.wait, 20))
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
