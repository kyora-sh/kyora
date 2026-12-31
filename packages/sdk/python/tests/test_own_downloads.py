"""Downloads over an `http_client` of the caller's own, whose bodies Python reads straight from it."""

import asyncio
import contextvars
import gc
import sys
import time

import httpx
import pytest
from fakes import InMemory, Lines, SlowClose, released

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


class Cut(httpx.AsyncByteStream):
    """whose close ends a read, as over HTTP/1.1"""

    def __init__(self, raises):
        self.raises = raises
        self.cut = asyncio.Event()

    async def __aiter__(self):
        yield b"one"
        await self.cut.wait()
        if self.raises is not None:
            raise self.raises

    async def aclose(self):
        self.cut.set()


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


@pytest.mark.parametrize("raises", [httpx.ReadError("cut"), ValueError(), None], ids=["httpx", "own", "end"])
@bounds
async def test_a_read_ends_when_another_task_closes_its_download(download, bound, raises):
    """without a deadline with an error of the transport's own, if it raises one"""
    _, stream = await download(Cut(raises), **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    await stream.aclose()
    if isinstance(raises, ValueError) and not bound:
        with pytest.raises(ValueError):
            await reader
        return
    with pytest.raises(KyoraError, match="it was closed") as caught:
        await reader
    assert caught.value.code == "network_error"


async def test_a_read_goes_on_without_a_deadline_if_its_transport_ignores_the_close(download):
    """as over HTTP/2"""
    body = Lines(["one"], hang=True, broken=False)
    _, stream = await download(body)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    await stream.aclose()
    assert body.closed and not reader.done()
    reader.cancel()
    with pytest.raises(asyncio.CancelledError):
        await reader


async def test_a_close_with_a_deadline_ends_the_read_first(download):
    ended, closed = asyncio.Event(), []

    class Waits(httpx.AsyncByteStream):
        async def __aiter__(self):
            try:
                yield b"one"
                await asyncio.Event().wait()
            finally:
                ended.set()

        async def aclose(self):
            await ended.wait()
            closed.append(True)

    _, stream = await download(Waits(), timeout=20)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    await stream.aclose()
    assert closed
    with pytest.raises(KyoraError, match="it was closed"):
        await reader


async def test_a_close_with_a_deadline_waits_only_so_long_for_the_read(download, monkeypatch):
    """and then cancels it once more"""
    monkeypatch.setattr(_fetched, "CLEANUP_TIMEOUT", 0.2)
    ended = asyncio.Event()

    class Deaf(Lines):
        async def __aiter__(self):
            yield b"one"
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                try:
                    await asyncio.Event().wait()
                finally:
                    ended.set()

    body = Deaf([], hang=False, broken=False)
    _, stream = await download(body, timeout=20)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.05)
    await stream.aclose()
    assert body.closed
    with pytest.raises(KyoraError, match="it was closed"):
        await reader
    await asyncio.wait_for(ended.wait(), 10)


@bounds
async def test_a_close_that_stalls_is_cancelled(download, monkeypatch, bound):
    monkeypatch.setattr(_fetched, "CLEANUP_TIMEOUT", 0.2)
    ended = asyncio.Event()

    class Stalls(Lines):
        async def aclose(self):
            try:
                await asyncio.Event().wait()
            finally:
                ended.set()

    _, stream = await download(Stalls(["a"], hang=True, broken=False), **bound)
    assert await anext(stream) == b"a"
    await stream.aclose()
    await asyncio.wait_for(ended.wait(), 10)


@pytest.mark.parametrize("ends", [False, True], ids=["piece", "end"])
@pytest.mark.parametrize("paused", [False, True], ids=["read", "paused"])
async def test_a_cancel_by_the_transport_itself_comes_instead_of_a_piece_with_a_deadline(download, paused, ends):
    """but a body that has ended has ended. Either closes the download at once, so the deadline changes nothing"""

    class Cancels(Lines):
        async def __aiter__(self):
            yield b"one"
            asyncio.current_task().cancel()
            if not ends:
                yield b"two"

    body = Cancels([], hang=False, broken=False)
    _, stream = await download(body, timeout=20)
    assert await anext(stream) == b"one"
    if paused:
        body.grace = 10
        assert await released(body)
        stream._stream._bounded._expire()
    with pytest.raises(StopAsyncIteration if ends else asyncio.CancelledError):
        await anext(stream)
    if not ends:
        with pytest.raises(KyoraError, match="the answer broke off"):
            await anext(stream)
    await stream.aclose()
    assert body.closed


@bounds
async def test_a_close_leaves_the_clean_up_at_the_end_of_a_body_alone(download, bound):
    begun, go, did = asyncio.Event(), asyncio.Event(), []

    class Cleans(Lines):
        async def aclose(self):
            begun.set()
            await go.wait()
            did.append("cleaned up")

    _, stream = await download(Cleans(["one"], hang=False, broken=False), **bound)
    assert await anext(stream) == b"one"
    reader = asyncio.create_task(stream.__anext__())
    await begun.wait()
    closing = asyncio.create_task(stream.aclose())
    for _ in range(20):
        await asyncio.sleep(0)
    go.set()
    await closing
    with pytest.raises(KyoraError, match="it was closed"):
        await reader
    assert did == ["cleaned up"]


@pytest.mark.parametrize("first", ["cancel", "cancel before the read", "close"])
@bounds
async def test_a_reader_that_is_cancelled_as_its_download_is_closed_stays_cancelled(download, bound, first):
    body = Slow()
    _, stream = await download(body, **bound)
    assert await anext(stream) == b"one"

    async def read():
        if first == "cancel before the read":
            asyncio.current_task().cancel()
        await anext(stream)

    reader = asyncio.create_task(read())
    await asyncio.sleep(0 if first == "cancel before the read" else 0.05)
    if first == "cancel":
        reader.cancel()
    closing = asyncio.create_task(stream.aclose())
    if first == "close":
        await asyncio.sleep(0)
        reader.cancel()
    await closing
    with pytest.raises(asyncio.CancelledError):
        await reader
    # the transport's own clean-up is not cancelled in its turn
    assert sorted(body.did) == ["closed", "ended the read"]


ENDS = ["cancel, close", "close, cancel", "close", "cancel", "paused", "forgotten", "deadline"]


@pytest.mark.parametrize("ends", ENDS)
@bounds
async def test_however_a_download_ends_its_connection_is_free_again(client, bound, ends):
    """over httpx's own transport"""
    if ends == "deadline" and not bound:
        pytest.skip("it has none")
    async with httpx.AsyncClient(limits=httpx.Limits(max_connections=1), timeout=None) as http:
        # the first of two requests is for a body that stalls
        kyora, _ = client(
            lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=r.url.path.endswith("stalls"), broken=False)),
            http_client=http,
        )
        for turns in range(12 if "," in ends else 1):
            stream = await kyora.storage.objects.get_stream("b", "stalls", **bound)
            assert await anext(stream) == b"a"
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
            elif ends == "deadline":
                stream._stream._bounded._expire()
            else:
                del stream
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
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, timeout=1.5)
    chunks = aiter(response.stream)
    assert await anext(chunks) == b"a"
    await asyncio.sleep(1.6)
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
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Cut(httpx.ReadError("cut"))))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, **bound)
    chunks = aiter(response.stream)
    assert await anext(chunks) == b"one"
    first = asyncio.ensure_future(anext(chunks))
    await asyncio.sleep(0.05)
    with pytest.raises(KyoraError, match="is being read already"):
        await anext(aiter(response.stream))
    await response.aclose()
    with pytest.raises(httpx.ReadError, match="closed"):
        await first


async def test_an_open_response_without_a_deadline_is_closed_in_the_task_that_closes_it(in_memory):
    """and the client's close waits for that"""
    closed = []

    class Notes(SlowClose):
        async def aclose(self):
            await super().aclose()
            closed.append(asyncio.current_task())

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Notes(["a"], hang=True, broken=False)))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    closing = asyncio.create_task(response.aclose())
    await asyncio.sleep(0)
    await kyora.aclose()
    assert closed == [closing]


@pytest.mark.parametrize("read", ["none", "cancelled", "own error"])
async def test_a_close_of_an_open_response_without_a_deadline_has_no_limit(in_memory, monkeypatch, read):
    """also after a read that was cancelled, or that raised an error of the transport's own"""
    monkeypatch.setattr(_fetched, "CLEANUP_TIMEOUT", 0.05)

    class Fails(SlowClose):
        async def __aiter__(self):
            yield b"a"
            if read == "own error":
                raise ZeroDivisionError
            await asyncio.Event().wait()

    body = Fails([], hang=False, broken=False)
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=body))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    if read != "none":
        chunks = response.aiter_raw()
        assert await anext(chunks) == b"a"
        reader = asyncio.ensure_future(chunks.__anext__())
        if read == "cancelled":
            await asyncio.sleep(0.05)
            reader.cancel()
        with pytest.raises((asyncio.CancelledError, ZeroDivisionError)):
            await reader
    await response.aclose()
    assert body.closed


async def test_a_close_with_a_deadline_does_not_wait_for_ever_for_an_open_response(in_memory, monkeypatch):
    monkeypatch.setattr(_engine, "CLEANUP_TIMEOUT", 0.2)
    go = asyncio.Event()

    class Holds(Lines):
        async def aclose(self):
            await go.wait()
            await super().aclose()

    body = Holds(["a"], hang=True, broken=False)
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=body))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, timeout=20)
    await asyncio.wait_for(response.aclose(), 10)
    assert not body.closed
    go.set()
    await kyora.aclose()
    assert body.closed


async def test_an_open_response_that_another_loop_closes_is_closed_on_its_own(in_memory):
    loops = []

    class Notes(Lines):
        async def aclose(self):
            loops.append(asyncio.get_running_loop())

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Notes(["a"], hang=True, broken=False)))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    await asyncio.to_thread(asyncio.run, response.aclose())
    assert loops == [asyncio.get_running_loop()]


@bounds
async def test_a_read_of_an_open_response_ends_with_the_close_of_another_task(in_memory, monkeypatch, bound):
    """not only once a close is given up"""
    monkeypatch.setattr(_engine, "CLEANUP_TIMEOUT", 60)
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Cut(None)))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, **bound)
    chunks = response.aiter_raw()
    assert await anext(chunks) == b"one"
    reader = asyncio.ensure_future(chunks.__anext__())
    await asyncio.sleep(0.05)
    await response.aclose()
    with pytest.raises(httpx.ReadError, match="closed"):
        await asyncio.wait_for(reader, 10)


@pytest.mark.parametrize("close", ["raises", "stalls"])
@pytest.mark.parametrize("read", ["cancelled", "own error"])
async def test_a_failed_read_of_an_open_response_leaves_the_close_to_who_holds_it(in_memory, read, close):
    """without a deadline, so what that close does is not in the way of what the read says"""
    begun, go = asyncio.Event(), asyncio.Event()

    class Fails(Lines):
        async def __aiter__(self):
            yield b"a"
            if read == "own error":
                raise ZeroDivisionError
            await asyncio.Event().wait()

        async def aclose(self):
            begun.set()
            if close == "raises":
                raise ValueError("mine")
            await go.wait()
            await super().aclose()

    body = Fails([], hang=False, broken=False)
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=body))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    chunks = response.aiter_raw()
    assert await anext(chunks) == b"a"
    reader = asyncio.ensure_future(chunks.__anext__())
    if read == "cancelled":
        await asyncio.sleep(0.05)
        reader.cancel()
    await asyncio.wait({reader}, timeout=10)
    with pytest.raises(asyncio.CancelledError if read == "cancelled" else ZeroDivisionError):
        reader.result()
    assert not begun.is_set()
    closing = asyncio.ensure_future(response.aclose())
    if close == "raises":
        with pytest.raises(ValueError):
            await closing
    else:
        await begun.wait()
        go.set()
        await closing
        assert body.closed


async def test_who_stops_reading_an_open_response_gives_its_connection_back(client):
    """also if the response is still held"""
    async with httpx.AsyncClient(limits=httpx.Limits(max_connections=1), timeout=None) as http:
        kyora, _ = client(
            lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=r.url.path.endswith("stalls"), broken=False)),
            http_client=http,
        )
        response = await kyora.call("getObject", path={"name": "b", "objectKey": "stalls"})
        async for _ in response.aiter_raw():
            break
        assert await asyncio.wait_for(kyora.storage.objects.get("b", "k"), 10) == b"a"
        await response.aclose()


@pytest.mark.parametrize("first", ["cancel", "close"])
async def test_a_request_that_waits_gets_the_connection_of_an_open_response(client, first):
    """whose read is cancelled as it is closed"""
    async with httpx.AsyncClient(limits=httpx.Limits(max_connections=1), timeout=None) as http:
        kyora, _ = client(
            lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=r.url.path.endswith("stalls"), broken=False)),
            http_client=http,
        )
        response = await kyora.call("getObject", path={"name": "b", "objectKey": "stalls"})
        chunks = response.aiter_raw()
        assert await anext(chunks) == b"a"
        waits = asyncio.create_task(kyora.storage.objects.get("b", "k"))
        reader = asyncio.ensure_future(chunks.__anext__())
        await asyncio.sleep(0.1)
        if first == "cancel":
            reader.cancel()
            await response.aclose()
        else:
            closing = asyncio.create_task(response.aclose())
            reader.cancel()
            await closing
        await asyncio.wait_for(waits, 5)
        with pytest.raises(asyncio.CancelledError):
            await reader


@pytest.mark.parametrize("kind", [httpx.ReadError, ValueError])
@bounds
async def test_what_a_transport_says_is_shown_without_the_token(download, bound, kind):
    """an error of its own comes through as it is, but only once"""

    class Broken(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"x"
            raise kind("reset kyora_test")

    _, stream = await download(Broken(), **bound)
    if kind is ValueError:
        with pytest.raises(ValueError):
            [chunk async for chunk in stream]
    with pytest.raises(KyoraError, match=r"the answer broke off \(reset \[token\]\)") as caught:
        [chunk async for chunk in stream]
    error = caught.value
    while error is not None:
        assert "kyora_test" not in str(error)
        error = error.__cause__ or error.__context__


@pytest.mark.parametrize("kind", [httpx.ReadTimeout, httpx.RemoteProtocolError, OSError])
@bounds
async def test_an_error_of_the_client_comes_out_of_an_open_response_as_it_is(in_memory, bound, kind):
    """and what is read after it is an error too, not the end"""

    class Breaks(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"a"
            raise error

    error = kind("cut")
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=Breaks()))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, **bound)
    with pytest.raises(kind) as caught:
        await response.aread()
    assert caught.value is error
    chain = [error]
    while (cause := chain[-1].__cause__ or chain[-1].__context__) is not None:
        assert cause not in chain
        chain.append(cause)
    with pytest.raises(httpx.ReadError, match="cut"):
        [chunk async for chunk in response.stream]


@bounds
async def test_an_open_response_with_broken_gzip_is_a_decoding_error(in_memory, bound):
    body = Lines(["no gzip"], hang=False, broken=False)
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, headers={"content-encoding": "gzip"}, stream=body))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, **bound)
    with pytest.raises(httpx.DecodingError):
        await response.aread()
    await response.aclose()
    assert body.closed


@pytest.mark.skipif(sys.version_info < (3, 12), reason="asyncio has no eager tasks")
@pytest.mark.parametrize("pieces", [0, 1])
@bounds
async def test_a_transports_own_error_comes_through_with_eager_tasks(download, bound, pieces):
    class Breaks(Lines):
        async def __aiter__(self):
            for _ in range(pieces):
                yield b"a"
            raise ZeroDivisionError

    body = Breaks([], hang=False, broken=False)
    loop = asyncio.get_running_loop()
    loop.set_task_factory(asyncio.eager_task_factory)
    try:
        _, stream = await download(body, **bound)
        for _ in range(pieces):
            assert await anext(stream) == b"a"
        with pytest.raises(ZeroDivisionError):
            await anext(stream)
        await stream.aclose()
    finally:
        loop.set_task_factory(None)
    assert body.closed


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
