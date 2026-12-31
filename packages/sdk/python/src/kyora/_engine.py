"""The Rust SDK behind a client, and one driver per call that answers what it asks: callbacks, the data of
an upload, requests for the caller's own httpx client."""

from __future__ import annotations

import asyncio
import atexit
import contextvars
import functools
import itertools
import json
import os
import sys
import threading
import time
import weakref
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine, Mapping
from typing import Any, Literal, Protocol

import httpx

from . import _native
from ._errors import KyoraError
from ._http import INF, CallOptions, Retry, WaitOptions, end_of

CLEANUP_TIMEOUT = 5.0
"""seconds a call that has ended waits for the caller's own source and connections to be closed"""
OWED = {"create": CLEANUP_TIMEOUT, "restore": 30.0}
"""seconds a failed call waits for the delete of what it made where the end of the program can't"""
CLOSED = "Cannot send a request, as the client has been closed."
CLOSE_TIMEOUT = 30.0
"""seconds a client's close and the end of the program wait for cleanups"""

RUNNING: contextvars.ContextVar[list[Call] | None] = contextvars.ContextVar("kyora_calls", default=None)
"""where the blocking client collects the calls it may have to wait for"""

forks = 0
"""how many forks this process is away from the one that imported the package"""
_pumps: dict[int, _native.Pump] = {}
"""one for each process, by its number of forks: a child may neither use nor drop its parent's"""
_ending: int | None = None
"""the thread that ends the program, once no call gets an answer any more"""
_left: list[threading.Thread] = []
"""the threads that were there as the exit handlers began. Python waits for them all, so a Ctrl-C ended that wait"""


def over() -> bool:
    """whether a call would keep the program from ending. Only the thread that ends it is told so: any other one
    waits for its answer until Python stops it"""
    return _ending == threading.get_ident() or sys.is_finalizing()


def pump() -> _native.Pump:
    if over():
        raise RuntimeError(CLOSED)
    pump = _pumps.get(forks)
    if pump is None:
        made = _native.Pump()
        pump = _pumps.setdefault(forks, made)
        if pump is made:
            _begin()
    if pump.here():
        # the collector can run a __del__ on any thread
        raise RuntimeError("a call on the thread that hands over the answers of all calls would wait for itself")
    return pump


def on_pump() -> bool:
    """whether this is the pump's own thread, which can't wait for an answer"""
    pump = _pumps.get(forks)
    return pump is not None and pump.here()


def _after_fork() -> None:
    global forks
    forks += 1


def _clean_up() -> None:
    """lets cleanups finish, in short steps so that Ctrl-C ends the wait"""
    until = time.monotonic() + CLOSE_TIMEOUT
    try:
        while (remaining := until - time.monotonic()) > 0:
            begun = time.monotonic()
            _native.exit(min(0.1, remaining))
            if time.monotonic() - begun < 0.05:
                break
    except (KeyboardInterrupt, SystemExit):
        pass


def _begin() -> None:
    """Sees to the end of a process whose parent's exit handlers don't count for it. A fork's child also takes
    over its parent's thread for the end, which must not start there: each would wait for the other."""
    if forks:
        atexit.register(_Last())
    if sys.version_info < (3, 13) and in_child():
        # it may run no exit handlers there, but it waits for its threads
        process, end = forks, threading.Thread(target=_end_child, name="kyora-end", daemon=False)
        if not _before_waiting(lambda: end.start() if forks == process else None):
            end.start()


def in_child() -> bool:
    """whether multiprocessing started this process. A pool ends its processes as soon as their work is done"""
    process = sys.modules.get("multiprocessing.process")
    return process is not None and process.parent_process() is not None


def _before_waiting(work: Callable[[], None]) -> bool:
    """Does this as the main thread is done and Python begins to wait for the others; false if it does already.
    What is registered last comes first, so before the wait of an executor, where a Ctrl-C would skip it."""
    try:
        import concurrent.futures.thread  # noqa: F401

        threading._register_atexit(work)  # type: ignore[attr-defined]
    except RuntimeError:
        return False
    return True


def _wait() -> None:
    """has `_see` run before all other exit handlers"""
    atexit.register(_see)


def _see() -> None:
    _left[:] = _threads()


def _end_child() -> None:
    threading.main_thread().join()
    while threads := _threads():
        for thread in threads:
            thread.join()
    _clean_up()


def _threads() -> list[threading.Thread]:
    """the other threads that a program waits for"""
    own = (threading.main_thread(), threading.current_thread())
    return [thread for thread in threading.enumerate() if not thread.daemon and thread not in own]


class _Last:
    """An exit handler that does its work when Python lets go of it: once all handlers have run, whatever their
    order. So until then each of them can make calls, and what they leave to clean up is waited for once.
    Afterwards the pump may not be in the interpreter any more: a thread that is there when the interpreter
    ends can crash the process. It is no argument of a handler, since Python 3.14.0 to 3.14.3 never lets go
    of those. Each process has its own: a fork's child may only drop its parent's. Without the GIL only the
    thread that made it lets go of it at once, so the one that runs the handlers makes a new one."""

    def __init__(self) -> None:
        self.process: int | None = forks

    def __call__(self) -> None:
        if self.process == forks:
            self.process = None
            atexit.register(_Last())

    def __del__(self) -> None:
        global _ending
        if self.process != forks or sys.is_finalizing():
            return
        try:
            _clean_up()
        finally:
            if sys.version_info >= (3, 15) and any(thread not in _left for thread in _threads()):
                # an exit handler started them: Python waits for them now, and then runs the handlers once more
                atexit.register(_Last())
                atexit.register(_see)
            else:
                _ending = threading.get_ident()
                if (pump := _pumps.get(forks)) is not None:
                    pump.pause(1.0)


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_after_fork)
atexit.register(_Last())
if not _before_waiting(_wait) and threading.current_thread() is not threading.main_thread():
    # Python waits already. On the main thread an exit handler imports this, and what it has started is new
    _wait()


class Source(Protocol):
    """what the native side reads chunk by chunk"""

    @property
    def unsent(self) -> bool:
        """whether the native side only holds what it has so far, so that no time passes between two chunks"""
        ...

    async def chunk(self) -> bytes | None: ...

    async def close(self) -> None: ...


class Failed(Exception):
    """a call's error as plain data, which `_problems.error` turns into what the caller sees"""

    def __init__(self, data: dict[str, Any], body: bytes | None) -> None:
        super().__init__(data.get("message"))
        self.data = data
        self.body = body

    @property
    def kind(self) -> str | None:
        return (self.data.get("reason") or {}).get("kind")


Hear = Callable[..., Awaitable[None]]


class Call:
    """One native call. Its messages come on the loop that started it, in the context of its caller. With a
    deadline the caller's code runs in tasks of its own, so that the call can end without it: each report in
    one, a source or on_output in one from its start to its end, which keeps what it sets in its context.
    Without one it runs in the caller's own task, only a source is closed in another."""

    def __init__(self, engine: Engine, until: float, hear: Hear | None, source: Source | None) -> None:
        self.engine = engine
        self.loop = asyncio.get_running_loop()
        self.context: contextvars.Context | None = contextvars.copy_context()
        self.streams = weakref.ref(self.context)
        """the context once the call is an open stream, which keeps it"""
        self.until = until
        self.bounded = until != INF
        self.hear = hear
        self.source = source
        self.native: _native.Call | None = None
        """its host is this call, a cycle that Python's collector can't see: None once the call is over"""
        self.settling: asyncio.Task[None] | None = None
        """for the blocking client, whose interrupted call waits for what a cancelled one cleans up"""
        self.ending: asyncio.Task[None] | None = None
        """takes the end of a cancelled call, also when its caller is cancelled once more"""
        self.raised: BaseException | None = None
        self.over = False
        self._messages: deque[tuple[Any, ...]] = deque()
        self._waiter: asyncio.Future[None] | None = None
        self._asked: dict[int, asyncio.Task[None] | None] = {}
        self._callers: set[int] = set()
        self._own: tuple[Any, ...] | None = None
        """the question that the caller's own task answers"""
        self._settling: list[asyncio.Future[None]] = []
        self._closing: asyncio.Task[None] | None = None
        """closes the source, once: the worker as the native side asks for it, or a task of its own that a cancelled
        call and a loop that ends don't wait for"""
        self._questions: asyncio.Queue[tuple[Any, ...] | None] = asyncio.Queue()
        self._worker: asyncio.Task[None] | None = None
        self._working: int | None = None
        """the question that the worker answers"""
        self._spent = False
        """whether the source has failed or was closed: a generator then says that it is at its end, which would
        complete an upload with half of its data. So it isn't asked any more"""

    def __call__(self, *message: Any) -> None:
        """on the native thread; what a closed loop can't take is dropped, and Rust cleans up after it"""
        try:
            self.loop.call_soon_threadsafe(self._take, message, context=self._current())
        except RuntimeError:
            pass

    def _current(self) -> contextvars.Context:
        """An open stream's context, which its reader may replace at this very moment: then the new one. Of a
        stream that nobody holds any more there is none, so an empty one."""
        context = self.context
        while context is None:
            streams = self.streams
            context = streams()
            if context is None and streams is self.streams:
                return contextvars.Context()
        return context

    def _take(self, message: tuple[Any, ...]) -> None:
        kind = message[0]
        if kind == "settled":
            for waiting in self._settling:
                if not waiting.done():
                    waiting.set_result(None)
            self._settling.clear()
        elif kind == "withdrawn":
            self._withdraw(message[1])
        elif kind == "fetch":
            self._ask(message, self.engine.fetch(self, message[2], message[3]))
        elif kind == "close" and message[3] != 0:
            self._ask(message, self._close(message[2], message[3]))
        elif kind == "pull" and message[3] != 0:
            self._ask(message, self.engine.pull(self, message[2], message[3]))
        elif kind == "close":
            self._queue(message)
        elif kind in ("report", "output", "pull") and (self.bounded or self.over):
            if not self.over:
                self._callers.add(message[1])
                if kind == "report":
                    self._ask(message, self._answer(message))
                else:
                    self._queue(message)
        else:
            if kind in ("ended", "failed"):
                self._end()
            self._messages.append(message)
            if self._waiter is not None and not self._waiter.done():
                self._waiter.set_result(None)

    def _ask(self, message: tuple[Any, ...], work: Coroutine[Any, Any, None]) -> None:
        # known before it begins: with asyncio's eager tasks it may even end here
        self._asked[message[1]] = None
        task = self._asked[message[1]] = self.engine.background(work)

        def ended(_: asyncio.Task[None]) -> None:
            self._forget(message[1])
            # one that was cancelled before its first step has not answered
            message[2].failed()

        task.add_done_callback(ended)

    def _queue(self, message: tuple[Any, ...]) -> None:
        self._asked[message[1]] = None
        self._questions.put_nowait(message)
        if self._worker is None:
            self._worker = self.engine.background(self._work())
            self._worker.add_done_callback(self._worked)

    async def _work(self) -> None:
        """Answers what is asked of a source until its close, or of on_output until the call is over. A cancel
        between two questions is their own, of a timeout around a yield for example: on_output ends its call,
        a source gets it with the next chunk that is asked of it. Or it is the loop's, which ends and waits for
        this task, but not for the source's close."""
        cancelled: Callable[[], object] | None = None
        while True:
            try:
                message = await self._questions.get()
            except asyncio.CancelledError as error:
                if self.source is None:
                    if not self.over:
                        self.raised = error
                        self.cancel()
                    raise
                if self._alone():
                    self._shut()
                    raise
                cancelled = cancelled or cancels_again(error.args, self.source.unsent)
                continue
            if message is None:
                return
            kind, number, reply = message[:3]
            self._working = number
            if number not in self._asked:
                reply.failed()
            else:
                if cancelled is not None and kind != "close":
                    self.loop.call_soon(cancelled)
                    cancelled = None
                await (self._close(reply, 0) if kind == "close" else self._answer(message))
            self._working = None
            self._forget(number)
            if kind == "close":
                return
            if self._spent and self._alone():
                self._shut()
                return

    def _alone(self) -> bool:
        """whether the call or its loop ends, so that nothing waits for the source any more"""
        return self.over or self._waiter is not None and self._waiter.cancelled()

    def _worked(self, _: asyncio.Task[None]) -> None:
        self._worker = self._working = None
        if self._alone():
            self._shut()
        while not self._questions.empty():
            message = self._questions.get_nowait()
            if message is None:
                continue
            if message[0] == "close":
                # the loop ends, and the worker was cancelled before its first step
                self._shut()
            message[2].failed()

    def _forget(self, number: int) -> asyncio.Task[None] | None:
        self._callers.discard(number)
        return self._asked.pop(number, None)

    def _withdraw(self, number: int) -> None:
        works = number in self._asked and number == self._working
        task = self._forget(number)
        if works:
            task = self._worker
        if task is not None:
            stopped = task

            def stop() -> None:
                if stopped is not self._worker or self._working == number:
                    stopped.cancel()

            stop()
            again = self.loop.call_later(CLEANUP_TIMEOUT, stop)
            task.add_done_callback(lambda _: again.cancel())
        elif self._own is not None and self._own[1] == number and self._own[0] != "pull":
            # the callback goes on in its caller's task, and closing the client doesn't wait for it
            self._own[2].failed()

    def _end(self) -> None:
        """from here on none of the caller's code runs for this call"""
        self.over = True
        for number in list(self._callers):
            self._withdraw(number)
        if self.source is None:
            self._questions.put_nowait(None)

    async def _close(self, reply: _native.Reply, source: int) -> None:
        try:
            if source != 0:
                await self.engine.close_answer(source)
            elif self._closing is not None:
                await asyncio.wait({self._closing})
            else:
                self._closing = asyncio.current_task()
                await self._close_source()
        finally:
            reply.done()

    async def _close_source(self) -> None:
        assert self.source is not None
        self._spent = True
        task = asyncio.current_task()
        assert task is not None
        late = self.loop.call_later(CLEANUP_TIMEOUT, task.cancel)
        try:
            await self.source.close()
        finally:
            late.cancel()

    def _shut(self) -> None:
        """closes a source that isn't at work, in the background"""
        if self.source is not None and self._closing is None:
            self._spent = True
            self._closing = self.engine.background(self._close_source())

    async def _answer(self, message: tuple[Any, ...]) -> None:
        """runs the caller's code for one question; what it raises is kept for the caller"""
        kind, _, reply, *rest = message
        try:
            if kind == "pull":
                assert self.source is not None
                if self._spent:
                    reply.failed()
                    return
                self._spent = True
                chunk = await self.source.chunk()
                self._spent = False
                reply.chunk(chunk)
                return
            assert self.hear is not None
            if kind == "report":
                await self.hear(*rest)
            else:
                while (chunk := rest[0].next()) is not None:
                    await self.hear(*chunk)
            if self.bounded:
                # where the task gets a cancel of its own, before the call goes on
                await asyncio.sleep(0)
            reply.done()
        except BaseException as error:
            # one that was withdrawn has nothing to say any more
            if message[1] in self._asked or not self.bounded:
                self.raised = error
                if isinstance(error, asyncio.CancelledError):
                    self.cancel()
            reply.failed()

    async def _receive(self) -> tuple[Any, ...]:
        while not self._messages:
            self._waiter = self.loop.create_future()
            await self._waiter
        return self._messages.popleft()

    async def _outcome(self) -> tuple[Any, ...]:
        while True:
            message = await self._receive()
            if message[0] in ("ended", "failed"):
                return message
            self._own = message
            await self._answer(message)
            self._own = None
            if isinstance(self.raised, asyncio.CancelledError):
                raise self.raised

    def cancel(self) -> None:
        if self.native is not None:
            self.native.cancel()

    def taken(self) -> BaseException | None:
        """what was raised, to raise it once"""
        raised, self.raised = self.raised, None
        return raised

    async def run(self, owes: float | None) -> Any:
        """The call's output, what a callback raised, or Failed. A call that makes a sandbox owes its delete
        if it fails. That goes in the background, where the end of the program waits for it. It can't over the
        caller's own client or in a pool, so then the call waits, `owes` seconds and past its deadline."""
        try:
            message = await self._outcome()
        except asyncio.CancelledError:
            self._end()
            self.cancel()
            if self._worker is None:
                self._shut()
            self.ending = self.engine.ends(self._leave())
            await asyncio.shield(self.ending)
            raise
        output = message[1]
        if message[0] == "ended" and isinstance(output, tuple):
            if isinstance(output[-1], _native.Reading):
                return *output[:-1], Stream(output[-1], self)
            if isinstance(output[-1], _native.Returned):
                return *output[:-1], output[-1].take()
        limit = min(CLEANUP_TIMEOUT, self.until - time.time())
        if owes is not None and message[0] == "failed" and (self.engine.client is not None or in_child()):
            limit = owes
        elif self.source is None and self.engine.client is None or owes is not None and self.raised is not None:
            limit = 0
        try:
            await self._closed(limit)
        except asyncio.CancelledError:
            if self._worker is None:
                self._shut()
            discard(message)
            raise
        if isinstance(self.raised, asyncio.CancelledError):
            discard(message)
            raise self.raised
        if message[0] == "ended":
            return output
        failed = Failed(json.loads(output), message[2])
        if self.raised is None or failed.kind not in ("failed", None):
            raise failed
        if isinstance(self.raised, KyoraError) and failed.data.get("sandboxId"):
            self.raised.sandbox_id = failed.data["sandboxId"]
        raise self.raised

    async def _closed(self, limit: float) -> None:
        """waits for the close of the caller's own source and connections, and for an owed delete"""
        if limit > 0:
            await asyncio.wait({asyncio.ensure_future(self.settled())}, timeout=limit)

    async def _receive_end(self) -> tuple[Any, ...]:
        while True:
            message = await self._receive()
            if message[0] in ("ended", "failed"):
                return message

    async def _leave(self) -> None:
        discard(await self._receive_end())

    async def settled(self) -> None:
        """waits until nothing runs in the background for this call; ask once it has ended"""
        if self.native is None:
            return
        waiting = self.loop.create_future()
        self._settling.append(waiting)
        self.native.settled()
        await waiting

    async def settle(self) -> None:
        try:
            if self.ending is not None:
                await asyncio.wait({self.ending})
            await self.settled()
        finally:
            self.native = None


def cancels_again(args: tuple[Any, ...], unsent: bool) -> Callable[[], object] | None:
    """Cancels this task once more, for the code that waits in it then, unless what has cancelled it has taken
    that back: a timeout that was left. Python 3.10 can't tell. There a timeout around each chunk is as good as
    never over between two of them while nothing is sent, and most likely is after that."""
    task = asyncio.current_task()
    assert task is not None
    if sys.version_info < (3, 11):
        return functools.partial(task.cancel, *args) if unsent else None
    cancels = task.cancelling()

    def again() -> None:
        if task.cancelling() >= cancels:
            task.uncancel()
            task.cancel(*args)

    return again


def discard(message: tuple[Any, ...]) -> None:
    """an answer nobody takes: its sandbox is deleted, its stream closed"""
    output = message[1]
    if isinstance(output, _native.Placed):
        output.release()
    elif isinstance(output, tuple) and isinstance(output[-1], _native.Reading):
        output[-1].close()


class Once:
    """a host for one message"""

    def __init__(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.answer: asyncio.Future[tuple[Any, ...]] = self.loop.create_future()

    def __call__(self, *message: Any) -> None:
        try:
            self.loop.call_soon_threadsafe(self._take, message)
        except RuntimeError:
            pass

    def _take(self, message: tuple[Any, ...]) -> None:
        if not self.answer.done():
            self.answer.set_result(message)

    async def within(self, until: float) -> None:
        """Waits for a close. Past the deadline a moment is left for the way there and back."""
        await asyncio.wait({self.answer}, timeout=max(0.1, min(CLEANUP_TIMEOUT, until - time.time())))


class Engine:
    """a client's session with the Rust SDK"""

    def __init__(self, config: Callable[[], Mapping[str, Any]], client: httpx.AsyncClient | None) -> None:
        self.client = client
        """the caller's own client, which then sends every request"""
        self.config = config
        self._session: _native.Session | None = None
        self._tasks: set[asyncio.Task[Any]] = set()
        self._ending: set[asyncio.Task[Any]] = set()
        self._answers: dict[int, tuple[httpx.Response, AsyncIterator[bytes], _native.Reading | None]] = {}
        self._numbers = itertools.count(1)
        self.closed = False

    def session(self) -> _native.Session:
        """made for the first call"""
        if self._session is None:
            config = dict(self.config())
            roots = config.pop("roots", None)
            config["fetch"] = self.client is not None
            try:
                self._session = _native.Session(json.dumps(config).encode(), roots)
            except RuntimeError as error:
                reason = {"kind": "unreachable", "detail": str(error)}
                fields = {"code": "network_error", "class": "transient", "status": 0, "retryable": True}
                raise Failed({**fields, "message": str(error), "reason": reason}, None) from None
        return self._session

    def background(self, work: Coroutine[Any, Any, Any]) -> asyncio.Task[Any]:
        task = asyncio.get_running_loop().create_task(work)

        def finished(done: asyncio.Task[Any]) -> None:
            self._tasks.discard(done)
            if not done.cancelled():
                done.exception()

        self._tasks.add(task)
        task.add_done_callback(finished)
        return task

    def ends(self, end: Coroutine[Any, Any, None]) -> asyncio.Task[None]:
        """waits for a cancelled call's end in the background; closing the client waits for it too"""
        task = self.background(end)
        self._ending.add(task)
        task.add_done_callback(self._ending.discard)
        return task

    async def run(
        self,
        method: str,
        args: Mapping[str, Any],
        options: CallOptions,
        *,
        data: bytes | Source | None = None,
        hear: Hear | None = None,
    ) -> Any:
        """one of the crate's methods"""
        source = None if data is None or isinstance(data, bytes) else data
        call = Call(self, end_of(options), hear, source)
        given = 0 if source is not None else data
        try:
            if self.closed:
                raise RuntimeError(CLOSED)
            sent = json.dumps({**named(args), **native_options(options)}, separators=(",", ":"), default=str).encode()
            call.native = self.session().start(method, sent, given, call, pump())  # type: ignore[arg-type]
        except BaseException:
            if source is not None:
                await source.close()
            raise
        calls = RUNNING.get()
        if calls is not None:
            calls.append(call)
        try:
            return await call.run(owes=OWED.get(method))
        except asyncio.CancelledError:
            if calls is not None:
                call.settling = self.background(call.settle())
            raise
        finally:
            if call.settling is None:
                call.native = None

    async def fetch(self, call: Call, reply: _native.Reply, request: tuple[Any, ...]) -> None:
        """Sends one request with the caller's own client. That one, or its transport, may keep the request, so
        what the body is read from is closed here: with the answer, or at once if there is none."""
        assert self.client is not None
        method, url, headers, body = request
        reading = body if isinstance(body, _native.Reading) else None
        content = body if reading is None else chunks(reading)
        try:
            built = self.client.build_request(method, url, headers=httpx.Headers(headers), content=content)
            response = await self.client.send(built, stream=True, follow_redirects=False)
        except (httpx.HTTPError, OSError) as error:
            reply.lost(str(error) or type(error).__name__)
            release(reading)
        except BaseException as error:
            if not isinstance(error, asyncio.CancelledError):
                call.raised = error
            reply.failed()
            release(reading)
        else:
            number = next(self._numbers)
            encoded = "content-encoding" in response.headers
            # where there is nothing to decode both give the same pieces, the raw ones in less time
            pieces = response.aiter_bytes() if encoded or response.is_stream_consumed else response.aiter_raw()
            self._answers[number] = (response, pieces, reading)
            answered = response.headers.raw
            if encoded and method != "HEAD":
                # httpx decodes the body, so neither describes it any more
                answered = [
                    pair for pair in answered if pair[0].lower() not in (b"content-encoding", b"content-length")
                ]
            reply.fetched(response.status_code, answered, number)

    async def pull(self, call: Call, reply: _native.Reply, number: int) -> None:
        """the next chunk of an answer of the caller's own client"""
        try:
            reply.chunk(await self._answers[number][1].__anext__())
        except StopAsyncIteration:
            reply.chunk(None)
        except (httpx.HTTPError, httpx.StreamError, OSError) as error:
            reply.lost(str(error) or type(error).__name__)
        except BaseException as error:
            if not isinstance(error, asyncio.CancelledError):
                call.raised = error
            reply.failed()

    def chunks(self, number: int) -> AsyncIterator[bytes]:
        """what is left of an answer of the caller's own client"""
        return self._answers[number][1]

    def redacted(self, words: str) -> str:
        return self.session().redacted(words)

    async def close_answer(self, number: int) -> None:
        response, _, reading = self._answers.pop(number)
        try:
            await response.aclose()
        finally:
            release(reading)

    async def close(self) -> None:
        """Waits for cleanups. What still runs ends, except over the caller's own client, which stays open."""
        self.closed = self.client is None
        if self._session is None:
            return
        loop = asyncio.get_running_loop()
        done = Once()
        if not self.closed:
            until = loop.time() + CLOSE_TIMEOUT
            # an answer that was just forgotten is closed in the loop's next turn
            await asyncio.sleep(0)
            if ending := {task for task in self._ending if task.get_loop() is loop}:
                await asyncio.wait(ending, timeout=CLOSE_TIMEOUT)
            self._session.settled(done, pump())
            await asyncio.wait({done.answer}, timeout=max(0.0, until - loop.time()))
            return
        self._session.close(done, pump())
        await asyncio.wait({done.answer}, timeout=CLOSE_TIMEOUT)
        # the connections go with it
        self._session = None
        if tasks := {task for task in self._tasks if task.get_loop() is loop}:
            await asyncio.wait(tasks, timeout=CLEANUP_TIMEOUT)


class Stream:
    """An open answer of the SDK's own client. The native side keeps its call for as long, where Python's
    collector can't see it. So that call holds nothing that may lead back here: what a read raised only until it
    is raised, and the context, that of whoever opened, read or closed last, not at all."""

    def __init__(self, reading: _native.Reading, call: Call) -> None:
        self._reading = reading
        self._call = call
        assert call.context is not None
        self._context = call.context
        call.context = None

    def _asked(self) -> None:
        context = contextvars.copy_context()
        self._call.streams = weakref.ref(context)
        self._context = context

    async def read(self) -> bytes | None:
        self._asked()
        return await read(self._reading, self._call)

    def close(self) -> None:
        self._reading.close()

    async def aclose(self, until: float = INF) -> None:
        """lets go of it and waits until its connection is free, up to `until`"""
        self._asked()
        self._reading.close()
        done = Once()
        self._reading.settled(done, pump())
        await done.within(until)


async def read(reading: _native.Reading, call: Call | None = None) -> bytes | None:
    """the next chunk of a stream, None at its end"""
    once = Once()
    reading.next(once, pump())
    message = await once.answer
    if message[0] == "failed":
        if call is not None and call.raised is not None:
            raise call.taken()
        raise Failed(json.loads(message[1]), message[2])
    return message[1]


def release(reading: _native.Reading | None) -> None:
    if reading is not None:
        reading.close()


async def chunks(reading: _native.Reading) -> AsyncIterator[bytes]:
    try:
        while (chunk := await read(reading)) is not None:
            yield chunk
    finally:
        reading.close()


def named(args: Mapping[str, Any]) -> dict[str, Any]:
    """A call's arguments, those that become part of a path as text. One that is None counts as missing, which is
    what an environment variable gives that isn't set."""
    names = [name for name in ("sandbox", "attach", "bucket", "key") if name in args]
    return {**args, **{name: "" if args[name] is None else str(args[name]) for name in names}}


def native_options(options: CallOptions) -> dict[str, Any]:
    sent: dict[str, Any] = {}
    if "timeout" in options:
        sent["timeoutMs"] = millis(options["timeout"])
    if options.get("deadline") is not None:
        until = end_of(WaitOptions(deadline=options["deadline"]), None)
        if until != INF:
            sent["endsInMs"] = (until - time.time()) * 1000
    if options.get("retry") is not None:
        sent["retry"] = native_retry(options["retry"])
    if options.get("headers"):
        sent["headers"] = dict(options["headers"])
    return sent


def millis(seconds: float | None) -> float | None:
    """null, no limit, for None and for infinity"""
    return None if seconds is None or seconds == INF else seconds * 1000


def endless(seconds: float) -> float:
    """where null would be the default: no limit is a number too large for any clock"""
    return min(seconds * 1000, 1e300)


def native_retry(retry: Retry | Literal[False]) -> dict[str, Any] | Literal[False]:
    if retry is False:
        return False
    return {
        "maxAttempts": int(max(0, min(retry.max_attempts, 2**32 - 1))),
        "baseDelayMs": endless(retry.base_delay),
        "maxDelayMs": endless(retry.max_delay),
        "maxRetryAfterMs": min(retry.max_retry_after * 1000, 1e300),
    }
