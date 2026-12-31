"""Downloads over an `http_client` of the caller's own, whose bodies Python reads straight from it."""

import asyncio
import contextvars
import gc
import sys
import time

import httpx
import pytest
from fakes import InMemory, Lines, SlowClose

from kyora import AsyncKyora, KyoraError, _engine, _fetched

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
    assert sorted(body.did) == ["closed", "ended the read"]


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
    assert sorted(body.did) == ["closed", "ended the read"]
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


@pytest.mark.parametrize("first", ["cancel", "close"])
@bounds
async def test_a_reader_that_is_cancelled_as_its_download_is_closed_stays_cancelled(download, bound, first):
    body = Slow()
    _, stream = await download(body, **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    if first == "cancel":
        reader.cancel()
        await stream.aclose()
    else:
        closing = asyncio.create_task(stream.aclose())
        await asyncio.sleep(0)
        reader.cancel()
        await closing
    with pytest.raises(asyncio.CancelledError):
        await reader
    # the transport's own clean-up is not cancelled in its turn
    assert sorted(body.did) == ["closed", "ended the read"]
    assert sys.version_info < (3, 11) or reader.cancelling() == 1


async def test_a_cancel_that_comes_after_that_of_a_close_is_not_lost(download):
    body = Slow()
    _, stream = await download(body)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    closing = asyncio.create_task(stream.aclose())
    await asyncio.sleep(0.1)
    reader.cancel()
    await closing
    with pytest.raises(asyncio.CancelledError):
        await reader
    assert body.did == ["closed"]


@bounds
async def test_an_error_that_a_transport_gets_over_is_no_cancel(download, bound):
    """a close would wait for a read that was cancelled"""

    class Retries(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"one"
            cut = asyncio.get_running_loop().create_future()
            asyncio.get_running_loop().call_soon(cut.set_exception, OSError("cut"))
            with pytest.raises(OSError):
                await cut
            await asyncio.Event().wait()

    _, stream = await download(Retries(), **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    await asyncio.wait_for(stream.aclose(), 2)
    with pytest.raises(KyoraError, match="it was closed"):
        await reader


@pytest.mark.parametrize("caught", [False, True])
@bounds
async def test_a_cancel_from_before_a_read_counts_until_it_is_caught(download, bound, caught):
    """also when another task closes the download then"""
    _, stream = await download(Slow(), **bound)
    assert await anext(stream) == b"one"

    async def read():
        asyncio.current_task().cancel()
        if caught:
            with pytest.raises(asyncio.CancelledError):
                await asyncio.sleep(0)
        await anext(stream)

    reader = asyncio.create_task(read())
    await asyncio.sleep(0.05 if caught else 0)
    await stream.aclose()
    with pytest.raises(KyoraError if caught else asyncio.CancelledError):
        await reader


@pytest.mark.parametrize("ended_by", ["the server", "the close"])
@pytest.mark.parametrize("turns", range(4))
@bounds
async def test_a_close_leaves_a_read_that_ends_by_itself_its_clean_up(download, bound, turns, ended_by):
    did, cut = [], asyncio.Event()

    class Cleans(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"one"
            await cut.wait()
            for _ in range(3):
                await asyncio.sleep(0)
            did.append("cleaned up")
            # what a transport raises whose body is closed under a read is not the reader's concern
            raise (httpx.ReadError if ended_by == "the server" else ValueError)("cut")

        async def aclose(self):
            did.append("closed")
            cut.set()

    _, stream = await download(Cleans(), **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    if ended_by == "the server":
        cut.set()
        for _ in range(turns):
            await asyncio.sleep(0)
    await stream.aclose()
    with pytest.raises(KyoraError, match="the answer broke off"):
        await reader
    assert did == (["cleaned up", "closed"] if ended_by == "the server" else ["closed", "cleaned up"])


@bounds
async def test_a_body_that_cannot_be_closed_while_it_is_read_is_cancelled(download, bound):
    ended = []

    async def lines():
        try:
            yield b"one"
            await asyncio.Event().wait()
        finally:
            ended.append(True)

    class Generated(httpx.AsyncByteStream):
        def __init__(self):
            self.lines = lines()

        def __aiter__(self):
            return self.lines

        async def aclose(self):
            await self.lines.aclose()

    _, stream = await download(Generated(), **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    await stream.aclose()
    assert ended
    with pytest.raises(KyoraError, match="it was closed"):
        await reader


ENDS = ["cancel, close", "close, cancel", "close", "cancel", "paused", "forgotten", "deadline"]


@pytest.mark.parametrize("ends", ENDS)
@bounds
async def test_however_a_download_ends_its_connection_is_free_again(client, bound, ends):
    """over httpx's own transport, for a request that waits for the connection already and for a later one"""
    if ends == "deadline":
        if not bound:
            pytest.skip("it has none")
        bound = {"timeout": 0.3}
    async with httpx.AsyncClient(limits=httpx.Limits(max_connections=1), timeout=None) as http:
        # the first of two requests is for a body that stalls
        kyora, _ = client(
            lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=r.url.path.endswith("stalls"), broken=False)),
            http_client=http,
        )
        for turns in range(12 if "," in ends else 1):
            stream = await kyora.storage.objects.get_stream("b", "stalls", **bound)
            assert await anext(stream) == b"a"
            waits = asyncio.create_task(kyora.storage.objects.get("b", "k"))
            reader = None if ends in ("paused", "forgotten", "deadline") else asyncio.create_task(stream.__anext__())
            await asyncio.sleep(0.02)
            if ends in ("cancel", "cancel, close"):
                reader.cancel()
            closing = asyncio.create_task(stream.aclose()) if ends == "close, cancel" else None
            for _ in range(turns):
                await asyncio.sleep(0)
            if closing is not None:
                reader.cancel()
                await closing
            elif ends in ("cancel, close", "close", "paused"):
                await stream.aclose()
            if ends != "deadline":
                del stream
            await asyncio.wait_for(waits, 5)
            await asyncio.wait_for(kyora.storage.objects.get("b", "k"), 5)
            if reader is not None:
                await asyncio.wait({reader}, timeout=5)
                assert reader.done() and (reader.cancelled() or isinstance(reader.exception(), KyoraError))


async def test_a_piece_that_was_read_ahead_is_not_handed_out_after_the_deadline(download):
    _, stream = await download(Lines(["a", "b"], hang=True, broken=False), timeout=1.5)
    await asyncio.sleep(0.05)
    # the loop is held up, and its timers with it
    time.sleep(1.6)
    with pytest.raises(KyoraError) as caught:
        await anext(stream)
    assert caught.value.code == "timeout"


SAYS = {"end": None, "httpx": httpx.ReadError("cut"), "oserror": OSError(5, "io"), "own": ZeroDivisionError()}


@pytest.mark.parametrize("paused", [False, True], ids=["read", "paused"])
@pytest.mark.parametrize("says", SAYS.values(), ids=SAYS)
async def test_the_end_or_an_error_that_comes_after_the_deadline_is_a_timeout(download, says, paused):
    """but for an error of the transport's own"""
    come = asyncio.Event()

    class Says(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"a"
            await come.wait()
            if says is not None:
                raise says

    _, stream = await download(Says(), timeout=0.6)
    assert await anext(stream) == b"a"
    reader = None if paused else asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    come.set()
    # the loop is held up
    time.sleep(0.8)
    await asyncio.sleep(0.05)
    with pytest.raises((KyoraError, ZeroDivisionError)) as caught:
        await (reader or anext(stream))
    assert getattr(caught.value, "code", None) == (None if isinstance(says, ZeroDivisionError) else "timeout")


@pytest.mark.parametrize("fails", [False, True])
async def test_a_read_of_an_open_response_after_the_deadline_is_a_timeout(in_memory, fails):
    """whatever was read ahead"""

    class Notes(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"a"
            if fails:
                raise ZeroDivisionError

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Notes()))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, timeout=0.3)
    chunks = aiter(response.stream)
    assert await anext(chunks) == b"a"
    await asyncio.sleep(0.5)
    with pytest.raises(KyoraError) as caught:
        await anext(chunks)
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


@pytest.mark.skipif(sys.version_info < (3, 12), reason="asyncio has no eager tasks")
@bounds
async def test_a_transports_own_error_comes_through_with_eager_tasks(download, bound):
    class Breaks(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"a"
            raise ZeroDivisionError

    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        _, stream = await download(Breaks(), **bound)
        assert await anext(stream) == b"a"
        with pytest.raises(ZeroDivisionError):
            await anext(stream)
    finally:
        loop.set_task_factory(None)


@bounds
def test_a_loop_that_is_closed_under_a_read_raises_nothing_more(monkeypatch, bound):
    ignored = []
    monkeypatch.setattr(sys, "unraisablehook", lambda ignores: ignored.append(repr(ignores.exc_value)))
    transport = InMemory(lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=True, broken=False)))

    async def reads():
        http = httpx.AsyncClient(transport=transport)
        kyora = AsyncKyora(token="kyora_test", base_url="https://kyora.test", http_client=http)
        stream = await kyora.storage.objects.get_stream("b", "k", **bound)
        assert await anext(stream) == b"a"
        reader = asyncio.ensure_future(stream.__anext__())
        await asyncio.sleep(0.05)
        return reader

    loop = asyncio.new_event_loop()
    reader = loop.run_until_complete(reads())
    loop.close()
    del reader
    gc.collect()
    assert ignored == []
