from __future__ import annotations

import asyncio
import inspect
import json
from collections import deque
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

from typing_extensions import Unpack

from ._engine import endless
from ._errors import CLASSES, KyoraError
from ._http import CallOptions, RequestParts, WaitOptions, random_key
from ._models import ExecCancelResponse, ExecRequest

if TYPE_CHECKING:
    from ._wire import Wire

Stream = Literal["stdout", "stderr"]
OnOutput = Callable[[Stream, bytes], None | Awaitable[None]]
ExecInput = ExecRequest | Mapping[str, Any]


class ExecOptions(WaitOptions, total=False):
    on_output: OnOutput
    """each chunk of output as it arrives; may be async"""
    max_output_bytes: int
    """bytes of each stream kept in the result; output past it still streams to on_output (default 16 MiB)"""
    reattach_window: float
    """seconds a broken stream is reattached to before the call gives up (default 120)"""
    idle: float
    """seconds a stream may say nothing, not even a keepalive, before it counts as broken (default 60)"""
    cancel_on_cancel: bool
    """cancelling the call's task also cancels the command (default True); the deadline never does"""


@dataclass
class ByteOffsets:
    stdout: int = 0
    stderr: int = 0


@dataclass
class Truncated:
    stdout: bool = False
    stderr: bool = False


@dataclass
class ExecResult:
    exit_code: int | None
    """the command's exit code; None when a signal ended it"""
    signal: str | int | None
    """the signal that ended the command (a Linux name or number), or None"""
    timed_out: bool
    """the exec's timeout_seconds stopped the command"""
    duration_ms: float
    stdout: bytes
    stderr: bytes
    truncated: Truncated
    """output the result is missing, per stream: past max_output_bytes, dropped while nothing was attached
    (the sandbox keeps the latest output of each stream), or short of the totals the exit reports"""
    exec_id: str | None
    """the command's id, for attach and cancel"""
    key: str | None
    """the exec key the command ran under"""


class ExecDetachedError(KyoraError):
    """The call ended without an exit frame. If the command is still running, reattach with
    `exec.attach(sandbox, exec_id, from_=offsets)`, or rerun the same request with the same key."""

    def __init__(
        self, message: str, *, exec_id: str | None, key: str | None, offsets: ByteOffsets, **fields: Any
    ) -> None:
        super().__init__(message, **fields)
        self.exec_id = exec_id
        self.key = key
        self.offsets = offsets
        """bytes of each stream read so far"""


# a terminal exec error can be caught by its usual class or by its recovery details
_DETACHED_ERRORS: dict[str, type[ExecDetachedError]] = {
    name: type(f"Exec{cls.__name__}", (ExecDetachedError, cls), {}) for name, cls in CLASSES.items()
}

DEFAULT_MAX_OUTPUT = 16 * 1024 * 1024
DEFAULT_WINDOW = 120.0
DEFAULT_IDLE = 60.0
BASE_DELAY = 0.25
START_TIMEOUT = 120.0
"""how long the first line of an exec may take: the machine gets 60 s to start the command"""
ATTACH_TIMEOUT = 30.0
"""how long a reattach's first line may take"""


def request_body(request: ExecInput) -> dict[str, Any]:
    model = request if isinstance(request, ExecRequest) else ExecRequest.model_validate(dict(request))
    return model.model_dump(mode="json", by_alias=True, exclude_unset=True)


@dataclass
class Output:
    stream: Stream
    data: bytes


class Enqueue:
    """an ExecStream's on_output: each chunk onto its queue"""

    def __init__(self, limit: int) -> None:
        self.queue: asyncio.Queue[Output] = asyncio.Queue(limit)
        self.arrived = asyncio.Event()
        self.next: deque[Output] = deque()
        """what a reader has asked for and not taken yet"""

    async def __call__(self, stream: Stream, data: bytes) -> None:
        await self.queue.put(Output(stream, data))
        self.arrived.set()


class ExecStream:
    """A running command's output as it arrives, Output(stream, data) by Output; `.result` once it ends.
    Use it as `async with kyora.exec.stream(...) as stream: async for chunk in stream: ...`. Leaving early
    cancels the call, and with it the command unless cancel_on_cancel=False."""

    def __init__(self, start: Callable[[OnOutput], Awaitable[ExecResult]], buffer: int = 64) -> None:
        self._output = Enqueue(buffer)
        self._start = start
        self._task: asyncio.Task[ExecResult] | None = None
        self.result: ExecResult | None = None

    def __aiter__(self) -> ExecStream:
        return self

    async def __anext__(self) -> Output:
        if not await self._more():
            raise StopAsyncIteration
        return self._output.next.popleft()

    async def _more(self) -> bool:
        """Waits until the next chunk is there to be taken, so a read that is interrupted here loses none. False
        once the command has ended."""
        output = self._output
        if self._task is None:
            self._task = asyncio.ensure_future(self._start(output))
            self._task.add_done_callback(_seen)
            self._task.add_done_callback(lambda _: output.arrived.set())
        while not output.next:
            if not output.queue.empty():
                output.next.append(output.queue.get_nowait())
            elif self._task.done():
                self.result = self._task.result()
                return False
            else:
                output.arrived.clear()
                await output.arrived.wait()
        return True

    async def __aenter__(self) -> ExecStream:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        task = self._task
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass


def _seen(task: asyncio.Task[Any]) -> None:
    """a stream that nobody reads to its end has nobody to tell how it ended"""
    if not task.cancelled():
        task.exception()


class Exec:
    def __init__(self, transport: Wire) -> None:
        self._transport = transport

    async def run(self, sandbox: str, request: ExecInput, **options: Unpack[ExecOptions]) -> ExecResult:
        """Runs a command and collects its output. The command is resumable under its key: when the stream
        breaks it keeps running, and this reattaches from the bytes already read, so the output is
        continuous. At the deadline it stops waiting (ExecDetachedError) and the command keeps running."""
        body = request_body(request)
        key = body.get("key") or random_key("sdk-")
        stdin = len((body.get("stdin") or "").encode())
        body = {**body, "resumable": True, "key": key}
        return await self._follow(sandbox, {"run": {"body": body, "key": key, "stdin": stdin}}, options)

    def stream(self, sandbox: str, request: ExecInput, **options: Unpack[ExecOptions]) -> ExecStream:
        """`run`, with the output as an async iterator of Output(stream, data); `.result` once it ends"""
        return ExecStream(lambda on_output: self.run(sandbox, request, **{**options, "on_output": on_output}))

    async def attach(
        self, sandbox: str, exec_id: str, *, from_: ByteOffsets | None = None, **options: Unpack[ExecOptions]
    ) -> ExecResult:
        """The rest of a running or finished command's output, from `from_` (default the start), to its exit."""
        offsets = from_ or ByteOffsets()
        attach = {"attach": exec_id, "from": {"stdout": offsets.stdout, "stderr": offsets.stderr}}
        return await self._follow(sandbox, attach, options)

    async def cancel(self, sandbox: str, exec_id: str, **options: Unpack[CallOptions]) -> ExecCancelResponse:
        """stops a resumable command"""
        answer = await self._transport.json(
            "cancelExec", RequestParts(path={"id": sandbox, "execId": exec_id}), options
        )
        if (
            not isinstance(answer.body, dict)
            or not isinstance(answer.body.get("cancelled"), bool)
            or ("running" in answer.body and not isinstance(answer.body["running"], bool))
        ):
            raise answer.invalid("invalid cancellation flags")
        return answer.load(ExecCancelResponse)

    async def _follow(self, sandbox: str, command: Mapping[str, Any], options: ExecOptions) -> ExecResult:
        on_output = options.get("on_output")

        async def hear(stream: Stream, data: bytes) -> None:
            assert on_output is not None
            answer = on_output(stream, data)
            if inspect.isawaitable(answer):
                await answer

        args: dict[str, Any] = {
            "sandbox": sandbox,
            **command,
            "maxOutputBytes": max(0, min(options.get("max_output_bytes", DEFAULT_MAX_OUTPUT), 2**63 - 1)),
            "reattachWindowMs": endless(options.get("reattach_window", DEFAULT_WINDOW)),
            "idleMs": endless(options.get("idle", DEFAULT_IDLE)),
            "cancelOnAbort": bool(options.get("cancel_on_cancel", True)),
        }
        if on_output is not None:
            # an ExecStream's chunk counts once its queue took it, so the offsets never pass what its reader can get
            args["output"] = "taken" if isinstance(on_output, Enqueue) else "handed"
        data, stdout, stderr = await self._transport.exec(sandbox, args, options, hear)
        ended = json.loads(data)
        exit = ended["exit"]
        return ExecResult(
            exit_code=exit.get("code"),
            signal=exit.get("signal"),
            timed_out=exit.get("timedOut") is True,
            duration_ms=exit.get("durationMs", 0),
            stdout=stdout,
            stderr=stderr,
            truncated=Truncated(ended["truncated"]["stdout"], ended["truncated"]["stderr"]),
            exec_id=ended["execId"],
            key=ended["key"],
        )
