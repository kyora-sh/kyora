"""Open answers of the caller's own httpx client. The Rust SDK sends the request and judges the answer. What
is left of it is read here, straight from that client."""

from __future__ import annotations

import asyncio
import contextvars
import sys
import time
import weakref
from asyncio import current_task, get_running_loop
from collections.abc import Callable, Coroutine
from typing import Any

import httpx

from . import _engine
from ._encoded import broke_off, in_use, too_late
from ._engine import CLEANUP_TIMEOUT, Engine, Failed, Once
from ._http import INF

TURNS = 10
"""of the loop, more than httpx's own transports take to clean up after a read"""
COUNTS = sys.version_info >= (3, 11)
"""whether a task knows how many cancels it has not taken back"""


def let_go() -> Failed:
    """what the native module says of a stream that was closed"""
    fields = {"code": "cancelled", "class": "invalid", "status": 0, "retryable": False, "reason": {"kind": "released"}}
    return Failed(fields, None)


class Noted:
    """A read that notes for its answer when it is cancelled, for the Pythons whose tasks can't tell."""

    def __init__(self, answer: Answer, read: Any) -> None:
        self._answer = answer
        self._read = read

    def __await__(self) -> Noted:
        return self

    def __next__(self) -> Any:
        return self._read.send(None)

    def send(self, value: Any) -> Any:
        return self._read.send(value)

    def throw(self, *error: Any) -> Any:
        if isinstance(error[0], asyncio.CancelledError) or error[0] is asyncio.CancelledError:
            self._answer.cancels += 1
        return self._read.throw(*error)

    def close(self) -> None:
        self._read.close()


class Answer:
    """One without a deadline. A read runs in the task of its reader, because a switch of tasks takes longer than a
    small piece does. So a read that is cancelled ends once the transport has reacted to that."""

    def __init__(self, engine: Engine, number: int) -> None:
        self.loop = get_running_loop()
        self.closing: asyncio.Task[None] | None = None
        self._engine = engine
        self._number = number
        self._chunks = engine.chunks(number)
        self._over: Failed | None = None
        """why nothing is read any more, unless the body has ended or the caller's client raised something of its own"""
        self._reader: asyncio.Task[Any] | None = None
        self._cut: asyncio.Future[None] | None = None
        """there once a close has found a reader, and done when that read is over"""
        self._cuts = 0
        """how often a close has cancelled the reader"""
        self._before = 0
        """cancels that the reader had got before this read"""
        self.cancels = 0
        """those that came to this read, where its task can't tell"""

    async def read(self) -> bytes | None:
        """The next piece as the client gives it, None at the end. That and an error close the answer."""
        if self._reader is not None:
            raise in_use()
        if self.closing is not None:
            return self._rest()
        # no local variable has the task: an error that ends it would lead back to itself
        self._reader = current_task()
        assert self._reader is not None
        self._before = self._reader.cancelling() if COUNTS else 0
        self.cancels = 0
        try:
            if self._before:
                # one that waits to be delivered comes now, and is not taken for one that is over
                await asyncio.sleep(0)
            return await (self._chunks.__anext__() if COUNTS else Noted(self, self._chunks.__anext__()))
        except StopAsyncIteration:
            self.end(self._judged(None))
        except (httpx.HTTPError, httpx.StreamError, OSError) as error:
            self.end(self._judged(broke_off(error, self._engine.redacted)))
        except asyncio.CancelledError:
            self.end()
            if self._cuts == 0 or self._cancelled():
                raise
        except Exception:
            self.end()
            if self._cut is None:
                raise
        finally:
            if self._cut is not None:
                self._cut.set_result(None)
                for _ in range(self._cuts if COUNTS else 0):
                    self._reader.uncancel()
            self._reader = None
        return self._rest()

    def _judged(self, over: Failed | None) -> Failed | None:
        """what the end of the body, or an error of httpx, means as it comes"""
        return over

    def _cancelled(self) -> bool:
        """whether anybody but a close has cancelled the read"""
        assert self._reader is not None
        return (self._reader.cancelling() if COUNTS else self.cancels) > self._before + self._cuts

    def _rest(self) -> None:
        """what a read gets when nothing is read any more"""
        if self._over is not None:
            raise Failed(self._over.data, None)

    def end(self, over: Failed | None = None) -> None:
        """Closes the answer in the background, on its loop. The close of the client waits for that."""
        if self.closing is None:
            self._over = over
            reads = self._reader is not None and self._reader is not current_task()
            self.closing = self._engine.background(self._close(reads))
            self._engine.ends(self._closed())

    async def _closed(self) -> None:
        assert self.closing is not None
        await asyncio.wait({self.closing}, timeout=CLEANUP_TIMEOUT)

    async def _close(self, reads: bool) -> None:
        """Closes the answer under a read that goes on, and httpx's own transports then end that read. A cancel could
        meet them as they clean up, and the connection would never be free again. So only a read that goes on all the
        same is cancelled."""
        if reads:
            self._cut = self.loop.create_future()
            await self._ending()
        del self._chunks
        try:
            await self._engine.close_answer(self._number)
        finally:
            if reads:
                await self._ending()
                await self._stop()

    async def _ending(self) -> None:
        """leaves a read that is ending the time for it, and one that was cancelled a longer one"""
        for _ in range(TURNS):
            await asyncio.sleep(0)
            if self._reader is None:
                return
        if self._cancelled():
            assert self._cut is not None
            await asyncio.wait({self._cut}, timeout=CLEANUP_TIMEOUT)

    async def _stop(self) -> None:
        assert self._cut is not None
        for patience in (CLEANUP_TIMEOUT, None):
            if self._reader is not None:
                self._cuts += 1
                self._reader.cancel()
                await asyncio.wait({self._cut}, timeout=patience)


class Bounded(Answer):
    """One with a deadline, which closes it also while nobody reads. The client is read in a task of its own for each
    piece, so that neither the deadline nor a cancel waits for the transport. It begins as soon as the piece before is
    handed out: what fails during a pause is then known before the deadline."""

    def __init__(self, engine: Engine, number: int, until: float, operation: str) -> None:
        super().__init__(engine, number)
        self.context: Callable[[], contextvars.Context | None] = contextvars.Context
        """of who used the answer last, as long as somebody holds it"""
        left = max(0.0, until - time.time())
        self._late = too_late(operation)
        self._until = self.loop.time() + left
        # the loop keeps its context until then, so it has none
        self._timer = self.loop.call_later(left, self._expire, context=contextvars.Context())
        self._waiter: asyncio.Future[None] | None = None
        self._held: tuple[bytes | None, BaseException | None] | None = None
        engine.background(self._keep())

    def _expire(self) -> None:
        (self.context() or contextvars.Context()).run(self.end, self._late)

    async def read(self) -> bytes | None:
        if self._waiter is not None:
            raise in_use()
        if self._held is None and self.closing is None:
            self._waiter = self.loop.create_future()
            try:
                await self._waiter
            finally:
                self._waiter = None
        if self._held is None or self._over is not None:
            return self._rest()
        if self._held[1] is not None:
            raise self._taken()[1]  # type: ignore[misc]
        piece = self._taken()[0]
        if piece is not None:
            if self.loop.time() >= self._until:
                # the loop was held up
                self.end(self._late)
                raise Failed(self._late.data, None)
            self._engine.background(self._keep())
        return piece

    def _judged(self, over: Failed | None) -> Failed | None:
        return self._late if self.loop.time() >= self._until else over

    async def _keep(self) -> None:
        try:
            self._held = await super().read(), None
        except GeneratorExit:
            raise
        except BaseException as error:
            if self._over is None:
                self._held = None, error
        self._wake()

    def _taken(self) -> tuple[bytes | None, BaseException | None]:
        assert self._held is not None
        held, self._held = self._held, None
        return held

    def _wake(self) -> None:
        if self._waiter is not None and not self._waiter.done():
            self._waiter.set_result(None)

    def end(self, over: Failed | None = None) -> None:
        super().end(over)
        self._timer.cancel()
        self._wake()


class Fetched:
    """What the reader of an answer holds, in place of a `Stream`. The answer, its tasks and its timer don't know it,
    so one that nobody holds any more is closed. Only this holds the context of who used it last, which may lead
    back here."""

    def __init__(self, engine: Engine, number: int, until: float, operation: str) -> None:
        self._process = _engine.forks
        self._bounded = None if until == INF else Bounded(engine, number, until, operation)
        self._answer = self._bounded or Answer(engine, number)
        self._asked()

    def _asked(self) -> None:
        if self._bounded is not None:
            self._context = contextvars.copy_context()
            self._bounded.context = weakref.ref(self._context)

    def read(self) -> Coroutine[Any, Any, bytes | None]:
        if get_running_loop() is not self._answer.loop:
            raise RuntimeError(f"{self!r} is bound to a different event loop")
        self._asked()
        return self._answer.read()

    def close(self) -> None:
        self._there(self._answer.end, let_go())

    async def aclose(self, until: float = INF) -> None:
        """lets go of it and waits until its connection is free, up to `until`"""
        answer, done = self._answer, Once()

        def close() -> None:
            answer.end(let_go())
            assert answer.closing is not None
            answer.closing.add_done_callback(lambda _: done("closed"))

        if self._there(close):
            await done.within(until)

    def _there(self, work: Callable[..., None], *args: Any) -> bool:
        """does this on the answer's loop, at once where that runs; false if there is none any more"""
        if self._process != _engine.forks:
            return False
        try:
            here = get_running_loop()
        except RuntimeError:
            here = None
        if here is self._answer.loop:
            work(*args)
            return True
        try:
            self._answer.loop.call_soon_threadsafe(work, *args)
        except RuntimeError:
            return False
        return True

    def __del__(self) -> None:
        if self._answer.closing is None and self._process == _engine.forks and not _engine.over():
            try:
                # not at once: the collector runs this anywhere
                self._answer.loop.call_soon_threadsafe(self._answer.end, let_go(), context=contextvars.Context())
            except RuntimeError:
                pass
