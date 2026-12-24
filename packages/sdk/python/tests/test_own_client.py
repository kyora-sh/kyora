"""What a client does over an `http_client` of the caller's own, which may end with the caller's loop."""

import asyncio
import contextvars
import sys
import time

import httpx
import pytest
from fakes import hang, json, sandbox

from kyora import AsyncKyora, KyoraError, _engine

pytestmark = pytest.mark.anyio


@pytest.mark.parametrize("fails", ["callback", "deadline"])
@pytest.mark.parametrize("call", ["create", "restore"])
async def test_a_sandbox_nobody_gets_is_deleted_before_the_call_raises(in_memory, call, fails):
    deleted = []

    async def handler(r, i):
        if r.method == "DELETE":
            await asyncio.sleep(0.1)
            deleted.append(r.url.path)
            return json(204)
        return json(201, sandbox("sb_1", status="starting"))

    async def told(_):
        if fails == "callback":
            raise ZeroDivisionError
        await hang()

    kyora, _ = in_memory(handler)
    with pytest.raises(ZeroDivisionError if fails == "callback" else KyoraError):
        if call == "create":
            await kyora.sandboxes.create({}, on_replayed=told, timeout=0.3)
        else:
            await kyora.snapshots.restore("snap_1", on_progress=told, timeout=0.3)
    assert deleted == ["/v1/sandboxes/sb_1"]


async def test_a_create_cancelled_as_it_returns_is_deleted_by_the_close(in_memory, monkeypatch):
    closed = _engine.Call._closed
    calls = []

    async def cancelled(self, limit):
        asyncio.get_running_loop().call_soon(calls[0].cancel)
        await closed(self, limit)

    def handler(r, i):
        return json(204) if r.method == "DELETE" else json(201, sandbox("sb_1"))

    kyora, requests = in_memory(handler)
    monkeypatch.setattr(_engine.Call, "_closed", cancelled)
    calls.append(asyncio.ensure_future(kyora.sandboxes.create({})))
    with pytest.raises(asyncio.CancelledError) as kept:
        await calls[0]
    monkeypatch.undo()
    await kyora.aclose()
    assert kept.value.__traceback__ is not None
    assert [r.method for r in requests] == ["POST", "DELETE"]


@pytest.mark.parametrize("ends", ["answer", "error", "deadline", "cancel"])
async def test_a_streamed_body_is_let_go_of_with_its_request(ends):
    """also when the transport has read only a part of it, and keeps the request"""
    kept, closed, reads = [], [], asyncio.Event()

    class Transport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request):
            chunks = aiter(request.stream)
            kept.append((request, chunks))
            for _ in range(2):
                await anext(chunks)
            reads.set()
            if ends == "answer":
                return json(200, {"ok": True})
            if ends == "error":
                raise ZeroDivisionError
            await hang()

    async def body():
        try:
            for _ in range(40):
                yield b"x"
                await asyncio.sleep(0)
        finally:
            closed.append(True)

    async with httpx.AsyncClient(transport=Transport()) as http:
        kyora = AsyncKyora(token="kyora_test", base_url="https://kyora.test", http_client=http)
        options = {"answer": {}, "error": {}, "deadline": {"timeout": 0.3}, "cancel": {"timeout": None}}[ends]
        call = asyncio.ensure_future(kyora.call("pushFiles", path={"id": "sb_1"}, body=body(), **options))
        await reads.wait()
        began = time.monotonic()
        if ends == "cancel":
            call.cancel()
        raised = (await asyncio.gather(call, return_exceptions=True))[0]
        expected = {"answer": dict, "error": ZeroDivisionError, "cancel": asyncio.CancelledError}
        assert isinstance(raised, expected.get(ends, KyoraError))
        await kyora.aclose()
        assert time.monotonic() - began < 3
        assert closed == [True] and not kyora._engine._tasks


async def test_a_stream_raises_what_the_transport_raises(in_memory):
    class Mine(Exception):
        pass

    class Breaks(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"one"
            raise Mine

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Breaks()))
    async with await kyora.storage.objects.get_stream("b", "k") as stream:
        with pytest.raises(Mine):
            async for _ in stream:
                pass
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    with pytest.raises(Mine):
        await response.aread()


@pytest.mark.parametrize("pause", [None, 0.05])
async def test_a_transport_is_read_and_closed_in_the_context_of_the_reader(in_memory, pause):
    """what is read ahead of a reader has the context of the last one, or of who opened the stream"""
    who, seen = contextvars.ContextVar("who"), []

    class Notes(httpx.AsyncByteStream):
        async def __aiter__(self):
            for _ in range(8):
                seen.append(who.get())
                yield b"x"

        async def aclose(self):
            seen.append(who.get())

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Notes()))
    who.set("opens")
    stream = await kyora.storage.objects.get_stream("b", "k")
    who.set("reads")
    for _ in range(8):
        if pause is not None:
            await asyncio.sleep(pause)
        assert await stream.__anext__() == b"x"
    who.set("closes")
    await stream.aclose()
    assert set(seen[:4]) <= {"opens", "reads"}
    assert set(seen[4:8]) == {"reads"} and seen[8] in ("reads", "closes")


async def test_a_transport_has_a_context_also_while_the_reader_changes_it(in_memory):
    who = contextvars.ContextVar("who")

    class Notes(httpx.AsyncByteStream):
        async def __aiter__(self):
            for _ in range(10):
                who.get()
                yield b"x"

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Notes()))

    async def read():
        who.set("reads")
        async with await kyora.storage.objects.get_stream("b", "k") as stream:
            return len([chunk async for chunk in stream])

    interval, until = sys.getswitchinterval(), time.monotonic() + 10
    sys.setswitchinterval(1e-6)
    try:
        for _ in range(400):
            assert await asyncio.gather(*[asyncio.create_task(read()) for _ in range(8)]) == [10] * 8
            if time.monotonic() > until:
                # where a switch between threads costs far more than that, as with x64 emulated on arm64
                break
    finally:
        sys.setswitchinterval(interval)


async def test_an_answer_with_a_control_character_in_a_header(in_memory):
    kyora, _ = in_memory(lambda r, i: json(200, {"ok": True}, headers={"x-odd": "a\x01b", "x-fine": "yes"}))
    assert await kyora.call("getMe") == {"ok": True}


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
async def test_a_stream_of_ones_own_client_is_read_on_the_loop_that_opened_it(in_memory, bound):
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, content=b"x"))
    stream = await kyora.storage.objects.get_stream("b", "k", **bound)

    async def read():
        with pytest.raises(RuntimeError, match="is bound to a different event loop"):
            await stream.__anext__()

    await asyncio.to_thread(asyncio.run, read())
