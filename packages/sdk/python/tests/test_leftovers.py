import asyncio
import contextvars
import gc
import time
import weakref

import httpx
import pytest
from fakes import ID, Lines, error, hang, json, ndjson, sandbox

from kyora import AsyncKyora, Kyora, KyoraError, _engine, _fetched, _native

pytestmark = pytest.mark.anyio


def handler(r, i):
    if r.url.path.endswith("/sb_endless/exec"):
        return ndjson([{"type": "started", "id": ID}, {"type": "stdout", "data": "x"}], hang=True)
    if r.url.path.endswith("/endless"):
        return httpx.Response(200, stream=Lines(["x"], hang=True, broken=False))
    if r.url.path.endswith("/exec"):
        frames = [{"type": "started", "id": ID}, {"type": "stdout", "data": "x"}, {"type": "exit", "code": 0}]
        return ndjson(frames)
    if r.url.path.endswith("/sb_none"):
        return error(404, "not_found")
    if r.url.path.endswith("/sb_slow"):
        return hang()
    return json(200, sandbox("sb_1"))


others = weakref.WeakSet()


def calls():
    """and the open answers of a client of the caller's own, which go on without their call"""
    kinds = (_engine.Call, _fetched.Answer)
    return [each for each in gc.get_objects() if isinstance(each, kinds) and each not in others]


@pytest.fixture(autouse=True)
def only_its_own():
    """other tests may have left some: anyio never forgets a task whose scope was closed in another one"""
    others.update(calls())


async def left():
    """how many calls are still in memory, after a second at most"""
    for _ in range(50):
        # what the native threads dropped last is only released by the next native call
        _native.Session(b'{"baseUrl":"http://localhost","userAgent":"test","timeoutMs":null}', None)
        gc.collect()
        count = len(calls())
        if count == 0:
            break
        await asyncio.sleep(0.02)
    return count


def fail(*_):
    raise ValueError("mine")


async def answered(kyora):
    await kyora.sandboxes.get("sb_1")


async def refused(kyora):
    with pytest.raises(KyoraError):
        await kyora.sandboxes.get("sb_none")


async def late(kyora):
    with pytest.raises(KyoraError):
        await kyora.sandboxes.get("sb_slow", timeout=0.05)


async def cancelled(kyora):
    call = asyncio.ensure_future(kyora.sandboxes.get("sb_slow"))
    await asyncio.sleep(0.05)
    call.cancel()
    with pytest.raises(asyncio.CancelledError):
        await call


async def ran(kyora):
    await kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=lambda *_: None)


async def raised(kyora):
    with pytest.raises(ValueError):
        await kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=fail)


async def downloaded(kyora):
    async with await kyora.storage.objects.get_stream("b", "k") as stream:
        assert [chunk async for chunk in stream]


async def half_read(kyora):
    async with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
        await anext(stream)


async def half_downloaded(kyora):
    async with await kyora.storage.objects.get_stream("b", "endless") as stream:
        await anext(stream)


USES = [answered, refused, late, cancelled, ran, raised, downloaded, half_read, half_downloaded]


@pytest.mark.parametrize("use", USES)
async def test_a_call_that_is_over_leaves_nothing_in_memory(either, use):
    kyora, _ = either(handler, retry=False)
    for _ in range(3):
        await use(kyora)
    assert await left() == 0
    assert not kyora._engine._answers and not kyora._engine._tasks


@pytest.mark.parametrize("open_one", ["exec", "download"])
async def test_a_forgotten_stream_goes_with_its_client(client, open_one):
    said = []
    asyncio.get_running_loop().set_exception_handler(lambda _, context: said.append(context["message"]))
    kyora, _ = client(handler, retry=False)
    if open_one == "exec":
        stream = kyora.exec.stream("sb_endless", {"cmd": ["x"]})
    else:
        stream = await kyora.storage.objects.get_stream("b", "endless")
    await anext(stream)
    del stream
    await kyora.aclose()
    assert await left() == 0
    assert not [message for message in said if "never retrieved" in message]


REQUEST = contextvars.ContextVar("request")


@pytest.mark.parametrize("ends", ["read", "closed", "forgotten"])
@pytest.mark.parametrize("opens", ["get_stream", "get_stream with a deadline", "call"])
async def test_a_stream_that_its_callers_context_leads_to_is_freed(either, opens, ends):
    """as in a web application that keeps the state of a request in a context variable"""
    kyora, _ = either(handler, retry=False)

    async def request():
        state = {}
        REQUEST.set(state)
        if opens == "call":
            state["it"] = answer = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
            stream = answer.aiter_bytes()
        else:
            bound = {"timeout": 20} if "deadline" in opens else {}
            state["it"] = answer = stream = await kyora.storage.objects.get_stream("b", "k", **bound)
        if ends == "read":
            assert [chunk async for chunk in stream]
        if ends != "forgotten":
            await answer.aclose()

    for _ in range(3):
        await asyncio.create_task(request())
    assert await left() == 0


@pytest.mark.parametrize("opens", ["get_stream", "call"])
async def test_a_stream_that_its_transport_breaks_is_freed(in_memory, opens):
    class Breaks(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"one"
            raise ValueError("mine")

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Breaks()))

    async def request():
        with pytest.raises(ValueError):
            if opens == "call":
                await (await kyora.call("getObject", path={"name": "b", "objectKey": "k"})).aread()
            else:
                async with await kyora.storage.objects.get_stream("b", "k") as stream:
                    assert not [chunk async for chunk in stream]

    for _ in range(3):
        await request()
    assert await left() == 0


async def test_a_blocking_call_that_is_over_leaves_nothing_in_memory(serve):
    kyora = Kyora(token="kyora_test", base_url=serve(handler).url, retry=False)
    for _ in range(3):
        kyora.sandboxes.get("sb_1")
        kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=lambda *_: None)
        with pytest.raises(KyoraError):
            kyora.sandboxes.get("sb_none")
        with pytest.raises(ValueError):
            kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=fail)
        with kyora.exec.stream("sb_endless", {"cmd": ["x"]}) as stream:
            next(stream)
        with kyora.storage.objects.get_stream("b", "endless") as stream:
            next(stream)
        del stream
    assert await left() == 0
    kyora.close()


@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
async def test_closing_a_client_closes_its_connections(serve, kind):
    fake = serve(handler)
    kyora = kind(token="kyora_test", base_url=fake.url)
    if kind is Kyora:
        kyora.sandboxes.get("sb_1")
        assert len(fake.connections) == 1
        kyora.close()
    else:
        await kyora.sandboxes.get("sb_1")
        assert len(fake.connections) == 1
        await kyora.aclose()
    until = time.monotonic() + 2
    while fake.connections and time.monotonic() < until:
        await asyncio.sleep(0.02)
    assert not fake.connections
