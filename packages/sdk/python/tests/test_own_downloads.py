"""Downloads over an `http_client` of the caller's own, whose bodies Python reads straight from it."""

import asyncio
import contextvars
import sys
import time

import httpx
import pytest
from fakes import Lines, SlowClose

from kyora import KyoraError, _engine, _fetched

pytestmark = pytest.mark.anyio
bounds = pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])


@pytest.fixture
def download(in_memory):
    async def opens(body, **options):
        kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=body))
        return kyora, await kyora.storage.objects.get_stream("b", "k", **options)

    return opens


class Slow(httpx.AsyncByteStream):
    """takes its time to end a read that is cancelled"""

    def __init__(self):
        self.did = []

    async def __aiter__(self):
        yield b"one"
        try:
            await asyncio.Event().wait()
        finally:
            await asyncio.sleep(0.3)
            self.did.append("ended the read")

    async def aclose(self):
        self.did.append("closed")


@bounds
async def test_only_a_read_with_a_deadline_runs_ahead_and_in_a_task_of_its_own(download, bound):
    tasks, begun = [], []

    class Notes(httpx.AsyncByteStream):
        async def __aiter__(self):
            for _ in range(8):
                tasks.append(asyncio.current_task())
                yield b"x"

    _, stream = await download(Notes(), **bound)
    async with stream:
        for _ in range(4):
            await asyncio.sleep(0.05)
            begun.append(len(tasks))
            await anext(stream)
        own = [task is asyncio.current_task() for task in tasks[:4]]
    assert (begun, own) == (([1, 2, 3, 4], [False] * 4) if bound else ([0, 1, 2, 3], [True] * 4))


@bounds
async def test_a_cancelled_read_waits_for_its_transport_only_without_a_deadline(download, bound):
    body = Slow()
    _, stream = await download(body, **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    reader.cancel()
    with pytest.raises(asyncio.CancelledError):
        await reader
    assert body.did[:1] == ([] if bound else ["ended the read"])
    with pytest.raises(KyoraError, match="the answer broke off"):
        await anext(stream)
    await stream.aclose()
    assert body.did == ["ended the read", "closed"]


@bounds
async def test_a_read_ends_when_another_task_closes_its_download(download, bound):
    body = Slow()
    _, stream = await download(body, **bound)
    assert await anext(stream) == b"one"

    async def read():
        with pytest.raises(KyoraError, match="it was closed") as caught:
            await anext(stream)
        assert caught.value.code == "network_error"
        # its task was not cancelled, and goes on
        await asyncio.sleep(0.01)
        return asyncio.current_task().cancelling() if sys.version_info >= (3, 11) else 0

    reader = asyncio.create_task(read())
    await asyncio.sleep(0.05)
    await stream.aclose()
    assert body.did == ["ended the read", "closed"]
    assert await reader == 0


@bounds
async def test_a_transport_that_ignores_the_cancel_of_a_close_is_cancelled_again(download, monkeypatch, bound):
    monkeypatch.setattr(_fetched, "CLEANUP_TIMEOUT", 0.2)

    class Deaf(Lines):
        async def __aiter__(self):
            yield b"one"
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                await asyncio.Event().wait()

    body = Deaf([], hang=False, broken=False)
    _, stream = await download(body, **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    await stream.aclose()
    assert body.closed
    with pytest.raises(KyoraError, match="it was closed"):
        await reader


@pytest.mark.skipif(sys.version_info < (3, 11), reason="a task can't tell how often it was cancelled")
@bounds
async def test_a_reader_that_is_cancelled_as_its_download_is_closed_stays_cancelled(download, bound):
    _, stream = await download(Slow(), **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    reader.cancel()
    await stream.aclose()
    with pytest.raises(asyncio.CancelledError):
        await reader
    assert reader.cancelling() == 1


async def test_a_piece_that_was_read_ahead_is_not_handed_out_after_the_deadline(download):
    _, stream = await download(Lines(["a", "b"], hang=True, broken=False), timeout=1.5)
    await asyncio.sleep(0.05)
    # the loop is held up, and its timers with it
    time.sleep(1.6)
    with pytest.raises(KyoraError) as caught:
        await anext(stream)
    assert caught.value.code == "timeout"


async def test_the_deadline_closes_a_download_in_the_context_of_its_last_reader(download):
    who, seen, closed = contextvars.ContextVar("who"), [], asyncio.Event()

    class Notes(Lines):
        async def aclose(self):
            seen.append(who.get(None))
            closed.set()

    who.set("opens")
    _, stream = await download(Notes(["a", "b"], hang=True, broken=False), timeout=1.5)
    who.set("reads")
    await anext(stream)
    who.set("pauses")
    await asyncio.wait_for(closed.wait(), 10)
    assert seen == ["reads"]


@pytest.mark.parametrize("raises", [ZeroDivisionError, asyncio.CancelledError])
async def test_what_a_transport_raises_during_a_pause_closes_a_download_and_is_kept(download, raises):
    class Breaks(Lines):
        async def __aiter__(self):
            yield b"a"
            raise raises

    body = Breaks([], hang=False, broken=False)
    _, stream = await download(body, timeout=20)
    assert await anext(stream) == b"a"
    await asyncio.sleep(0.05)
    assert body.closed
    with pytest.raises(raises):
        await anext(stream)
    with pytest.raises(KyoraError, match="the answer broke off"):
        await anext(stream)


@bounds
async def test_a_download_that_is_read_or_closed_keeps_nothing_open(download, bound):
    """also while somebody still holds it"""
    ended = []

    class Notes(httpx.AsyncByteStream):
        async def __aiter__(self):
            try:
                for _ in range(4):
                    yield b"a"
            finally:
                ended.append(True)

    for whole in (True, False):
        kyora, stream = await download(Notes(), **bound)
        assert await anext(stream) == b"a"
        if whole:
            assert [chunk async for chunk in stream] == [b"a"] * 3
        else:
            await stream.aclose()
        until = time.monotonic() + 5
        while (kyora._engine._answers or not ended) and time.monotonic() < until:
            await asyncio.sleep(0.01)
        assert not kyora._engine._answers and ended.pop()


@bounds
async def test_closing_the_client_waits_until_a_forgotten_download_is_closed(download, bound):
    body = SlowClose(["a"], hang=True, broken=False)
    kyora, stream = await download(body, **bound)
    assert await anext(stream) == b"a"
    # with a deadline the next read has begun
    await asyncio.sleep(0.05)
    del stream
    await kyora.aclose()
    assert body.closed and not kyora._engine._answers


@bounds
async def test_an_answer_that_comes_with_the_cancel_of_its_call_is_closed(in_memory, monkeypatch, bound):
    body, take = Lines(["a"], hang=True, broken=False), _engine.Call._take

    def cancels(call, message):
        take(call, message)
        if message[0] == "ended":
            opening.cancel()

    monkeypatch.setattr(_engine.Call, "_take", cancels)
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=body))
    opening = asyncio.create_task(kyora.storage.objects.get_stream("b", "k", **bound))
    with pytest.raises(asyncio.CancelledError):
        await opening
    await kyora.aclose()
    assert body.closed and not kyora._engine._answers


@bounds
async def test_a_download_can_be_closed_from_another_loop(download, bound):
    body = SlowClose(["a"], hang=True, broken=False)
    _, stream = await download(body, **bound)
    assert await anext(stream) == b"a"
    await asyncio.to_thread(asyncio.run, stream.aclose())
    assert body.closed


@bounds
async def test_a_second_reader_of_an_open_response_is_refused(in_memory, bound):
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=True, broken=False)))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, **bound)
    chunks = aiter(response.stream)
    assert await anext(chunks) == b"a"
    first = asyncio.ensure_future(anext(chunks))
    await asyncio.sleep(0.05)
    with pytest.raises(KyoraError, match="is being read already"):
        await anext(aiter(response.stream))
    # which closes it, as an error does
    with pytest.raises(KyoraError, match="it was closed"):
        await first


@bounds
async def test_what_a_transport_says_is_shown_without_the_token(download, bound):
    class Broken(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"x"
            raise httpx.ReadError("reset kyora_test")

    _, stream = await download(Broken(), **bound)
    with pytest.raises(KyoraError, match=r"the answer broke off \(reset \[token\]\)") as caught:
        [chunk async for chunk in stream]
    error = caught.value
    while error is not None:
        assert "kyora_test" not in str(error)
        error = error.__cause__ or error.__context__


@pytest.mark.parametrize("eager", [False, True], ids=["", "eager"])
@bounds
async def test_a_body_that_is_all_there_leaves_the_loop_its_turns(download, bound, eager):
    if eager and sys.version_info < (3, 12):
        pytest.skip("asyncio has no eager tasks here")

    class Ready(httpx.AsyncByteStream):
        async def __aiter__(self):
            for n in range(2000):
                yield b"%d," % n

    turns = 0

    async def others():
        nonlocal turns
        while True:
            turns += 1
            await asyncio.sleep(0)

    _, stream = await download(Ready(), **bound)
    if eager:
        asyncio.get_running_loop().set_task_factory(asyncio.eager_task_factory)
    other = asyncio.create_task(others())
    begun = turns
    whole = b"".join([chunk async for chunk in stream])
    # the end of the body cancels nobody
    await asyncio.sleep(0)
    asyncio.get_running_loop().set_task_factory(None)
    other.cancel()
    assert whole == b"".join(b"%d," % n for n in range(2000))
    assert turns - begun >= 10
