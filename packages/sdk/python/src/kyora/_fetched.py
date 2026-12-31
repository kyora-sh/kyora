"""Open answers of the caller's own httpx client. The Rust SDK sends the request and judges the answer. What
is left of it is read here, straight from that client."""

from __future__ import annotations

import asyncio
import contextvars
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


def let_go() -> Failed:
    """what the native module says of a stream that was closed"""
    fields = {"code": "cancelled", "class": "invalid", "status": 0, "retryable": False, "reason": {"kind": "released"}}
    return Failed(fields, None)


class Answer:
    """One without a deadline. A read runs in the task of its reader, because a switch of tasks takes longer than a
    small piece does. So a read that is cancelled ends once the transport has reacted to that. A close does not
    cancel the read: it ends once the transport notices, over HTTP/1.1 at once, over HTTP/2 maybe much later."""

    def __init__(self, engine: Engine, number: int) -> None:
        self.loop = get_running_loop()
        self.closing: asyncio.Future[None] | None = None
        self._engine = engine
        self._number = number
        self._chunks = engine.chunks(number)
        self._over: Failed | None = None
        """why nothing is read any more, unless the body has ended or the caller's client raised something of its own"""
        self._reader: asyncio.Task[Any] | None = None
        """kept only while it reads, because its context may lead to whoever holds the answer"""

    async def read(self) -> bytes | None:
        """The next piece as the client gives it, None at the end. That and an error of httpx close the answer. After
        any other error, or a cancel, whoever holds it closes it. The error of httpx is the cause of ours for this read
        only, because it holds its frames."""
        if self._reader is not None:
            raise in_use()
        if self.closing is not None:
            return self._rest()
        self._reader = current_task()
        try:
            return await self._chunks.__anext__()
        except StopAsyncIteration:
            self.end(self._judged(None))
        except (httpx.HTTPError, httpx.StreamError, OSError) as error:
            broken = broke_off(error, self._engine.redacted)
            self.end(self._judged(broken))
            if self._over is broken:
                raise Failed(broken.data, None) from error
        finally:
            self._reader = None
        return self._rest()

    def _judged(self, over: Failed | None) -> Failed | None:
        """what the end of the body, or an error of httpx, means as it comes"""
        return over

    def _rest(self) -> None:
        """what a read gets when nothing is read any more"""
        if self._over is not None:
            raise Failed(self._over.data, None)

    def end(self, over: Failed | None = None) -> None:
        """Closes the answer in the background, on its loop. The close of the client waits for that."""
        if self.closing is None:
            self._over = over
            self.closing = self._engine.background(self._close())
            self._engine.ends(self._closed())

    async def close(self, over: Failed) -> None:
        """like `end`, but in the task that asks for it and for as long as that takes, as httpx does it"""
        self._over, self.closing = over, self.loop.create_future()
        self._engine.ends(self._closed())
        try:
            await self._free()
        finally:
            self.closing.set_result(None)

    async def _closed(self) -> None:
        assert self.closing is not None
        await asyncio.wait({self.closing}, timeout=CLEANUP_TIMEOUT)

    async def _close(self) -> None:
        """cancelled once it takes too long, so that the finalizers of a transport run"""
        task = current_task()
        assert task is not None
        late = self.loop.call_later(CLEANUP_TIMEOUT, task.cancel)
        try:
            await self._free()
        finally:
            late.cancel()

    async def _free(self) -> None:
        del self._chunks
        await self._engine.close_answer(self._number)


class Bounded(Answer):
    """One with a deadline, which closes it also while nobody reads. The client is read in a task of its own for each
    piece, so that neither the deadline nor a cancel waits for the transport. It begins as soon as the piece before is
    handed out: what fails during a pause is then known before the deadline. A close cancels that task."""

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
        if self._held is not None and self._held[1] is not None:
            raise self._taken()[1]  # type: ignore[misc]
        if self._held is None or self._over is not None:
            return self._rest()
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
            piece = await super().read()
            if piece is not None:
                # if the transport has cancelled this task, that comes out here
                await asyncio.sleep(0)
            self._held = piece, None
        except GeneratorExit:
            raise
        except BaseException as error:
            if self._over is None or isinstance(error, Failed):
                self._held = None, error
                self.end()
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

    async def _close(self) -> None:
        if self._reader is not None:
            # a cancel that meets the clean-up at the end of the body would leave the connection taken
            if not self._engine.ended(self._number):
                self._reader.cancel()
            await asyncio.wait({self._reader}, timeout=CLEANUP_TIMEOUT)
            if self._reader is not None:
                self._reader.cancel()
        await super()._close()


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

    async def aclose(self, until: float | None = None) -> None:
        """Lets go of it and waits until its connection is free, up to `until`. That is INF for an open response
        without a deadline. Its close begins at once, before a cancel that comes with it can reach the read."""
        answer, done = self._answer, Once()
        if until == INF and answer.closing is None and self._process == _engine.forks and done.loop is answer.loop:
            await answer.close(let_go())
            return

        def close() -> None:
            answer.end(let_go())
            assert answer.closing is not None
            answer.closing.add_done_callback(lambda _: done("closed"))

        if self._there(close):
            await done.within(INF if until is None else until)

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
