from __future__ import annotations

import asyncio
import json
import math
import re
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any, Literal, TypedDict, TypeVar
from urllib.parse import quote, urlencode

import httpx
from pydantic import BaseModel, ValidationError

from ._error_codes import SPEC_VERSION
from ._errors import ArgumentError, KyoraError, TransientError, from_response, make_error
from ._operations import OPERATIONS

DEFAULT_BASE_URL = "https://api.kyora.sh"
USER_AGENT = f"kyora-sdk-python (api {SPEC_VERSION})"

STREAM_TIMEOUT: float | None = None
ERROR_BODY_TIMEOUT = 30.0

T = TypeVar("T")
M = TypeVar("M", bound=BaseModel)


@dataclass(frozen=True, init=False)
class Retry:
    """How a call repeats a request that failed in a way that can succeed later."""

    max_attempts: int = 4
    """tries in all, the first included"""
    base_delay: float = 0.25
    """seconds: the first backoff when kyora sends no Retry-After; doubled per try"""
    max_delay: float = 5.0
    """seconds: the longest backoff"""
    max_retry_after: float = 30.0
    """seconds: a Retry-After longer than this is never waited out; the error is raised instead"""

    def __init__(
        self,
        max_attempts: int | None = None,
        base_delay: float | None = None,
        max_delay: float | None = None,
        max_retry_after: float | None = None,
    ) -> None:
        if max_attempts is not None:
            object.__setattr__(self, "max_attempts", max_attempts)
        if base_delay is not None:
            object.__setattr__(self, "base_delay", base_delay)
        if max_delay is not None:
            object.__setattr__(self, "max_delay", max_delay)
        if max_retry_after is not None:
            object.__setattr__(self, "max_retry_after", max_retry_after)

    def _over(self, client: Retry) -> Retry:
        """only explicitly set fields live on the instance, the defaults live on the class"""
        return replace(client, **vars(self))


DEFAULT_RETRY = Retry()


class WaitOptions(TypedDict, total=False):
    """Bounds on how long a call may take. Both bound the whole call, waits and retries included; a
    Retry-After that would end past them is raised as the error it came with instead of waited out.
    Cancel the task to stop a call."""

    timeout: float
    """seconds from the start of the call"""
    deadline: float | datetime
    """an absolute end: epoch seconds or an aware datetime"""


class CallOptions(WaitOptions, total=False):
    retry: Retry | Literal[False]
    """False: one try only"""
    headers: Mapping[str, str]


QueryValue = str | int | float | bool | Sequence[str] | None
Body = Any


@dataclass
class RequestParts:
    path: Mapping[str, str | int] | None = None
    query: Mapping[str, QueryValue] | None = None
    body: Body = None
    """a JSON body, or the raw body (bytes or an async iterable of bytes) of an operation that takes bytes"""
    content_type: str | None = None
    idempotency_key: str | None = None
    """an explicit Idempotency-Key; an operation that takes one gets a fresh key otherwise"""
    keyed: bool = False
    """the request carries its own idempotency (an exec `key`), so it repeats safely"""
    accept: tuple[int, ...] = ()
    """statuses besides 2xx to hand back instead of raising"""
    headers_timeout: float | None = None
    """for streamed answers: how long the response may take to start"""


REPEATABLE_METHODS = frozenset({"GET", "HEAD", "PUT", "DELETE", "PATCH"})
TOKEN = re.compile(r"^[\x21-\x7e]+$")
SEGMENT = re.compile(r"\{([A-Za-z0-9_]+)\}")
INF = math.inf


def end_of(options: WaitOptions, fallback: float | None = STREAM_TIMEOUT) -> float:
    """the epoch seconds a call must end by, or inf"""
    now = time.time()
    timeout = options.get("timeout", fallback)
    by_timeout = INF if timeout is None else now + timeout
    deadline = options.get("deadline")
    by_deadline = INF if deadline is None else deadline.timestamp() if isinstance(deadline, datetime) else deadline
    return min(by_timeout, by_deadline)


class ErrorBodyTimeout(TransientError):
    """The server answered, but its error body did not finish in time."""


def timeout_error(operation: str) -> KyoraError:
    return make_error(f"{operation}: the deadline passed", code="timeout", status=0, operation=operation)


def random_key(prefix: str) -> str:
    return f"{prefix}{uuid.uuid4()}"


def merge_headers(defaults: Mapping[str, str] | None, overrides: Mapping[str, str]) -> dict[str, str]:
    """override across maps without hiding conflicting key spellings within a map"""
    names = {name.lower() for name in overrides}
    return {name: value for name, value in (defaults or {}).items() if name.lower() not in names} | dict(overrides)


def caller_key(operation: str, idempotency_key: str | None, headers: Mapping[str, str] | None) -> str | None:
    """the Idempotency-Key a caller gave, as `idempotency_key` or as a header in any casing; two that differ
    are a ValueError"""
    keys = [value for name, value in (headers or {}).items() if name.lower() == "idempotency-key" and value]
    if idempotency_key:
        keys.append(idempotency_key)
    if len(set(keys)) > 1:
        values = " and ".join(map(repr, dict.fromkeys(keys)))
        raise ArgumentError(f"{operation}: two different idempotency keys, {values}")
    return keys[0] if keys else None


def left(until: float) -> float | None:
    """seconds to `until`, None for no bound"""
    return None if until == INF else until - time.time()


Reader = Callable[[httpx.Response, int], Awaitable[T]]

CLEANUP_TIMEOUT = 5.0
"""seconds a best-effort cleanup (an upload's abort, a ticket's cancel) may take"""
SETTLE = 0.5
"""seconds a cleanup has to finish once it was cancelled"""


class Bounded(httpx.AsyncByteStream):
    """A response body read within the call's deadline. Closed when the reading fails, and at the deadline
    whether or not anyone reads it, so a paused reader never keeps the connection."""

    def __init__(self, response: httpx.Response, transport: Transport, until: float, operation: str) -> None:
        self.stream: httpx.AsyncByteStream = response.stream  # type: ignore[assignment]
        self.transport = transport
        self.until = until
        self.operation = operation
        self.expired = False
        self._closing: asyncio.Future[Any] | None = None

        def expire() -> None:
            self.expired = True
            transport.cleanup(response.aclose())

        self.timer = asyncio.get_running_loop().call_later(max(0.0, until - time.time()), expire)

    def check_deadline(self) -> None:
        if self.expired or time.time() >= self.until:
            raise timeout_error(self.operation) from None

    async def __aiter__(self) -> AsyncIterator[bytes]:
        chunks = self.stream.__aiter__()
        try:
            while True:
                self.check_deadline()
                try:
                    chunk = await self.transport.within(chunks.__anext__(), self.until, self.operation)
                except (httpx.HTTPError, httpx.StreamError, OSError):
                    self.check_deadline()
                    raise
                except StopAsyncIteration:
                    self.check_deadline()
                    self.timer.cancel()
                    return
                self.check_deadline()
                yield chunk
        except BaseException:
            await self.aclose()
            raise

    async def aclose(self) -> None:
        if self._closing is None:
            self.timer.cancel()
            self._closing = self.transport.cleanup(self.stream.aclose())
        await asyncio.wait({self._closing}, timeout=max(0.0, self.until - time.time()))


def url_of(base_url: str, operation: str, parts: RequestParts | None = None) -> str:
    """the URL of an operation with its path and query parameters filled in"""
    parts = parts or RequestParts()
    spec = OPERATIONS[operation]

    def invalid(message: str) -> KyoraError:
        return make_error(
            f"{operation}: {message}",
            code="invalid_request",
            status=0,
            class_="invalid",
            retryable=False,
            operation=operation,
        )

    def fill(match: re.Match[str]) -> str:
        name = match.group(1)
        value = (parts.path or {}).get(name)
        if value is None or value == "":
            raise invalid(f"{name} is required")
        # an object key takes the rest of the path, its slashes included
        segments = str(value).split("/") if name == "objectKey" else [str(value)]
        if any(segment in (".", "..") for segment in segments):
            raise invalid(f'{name} may not have "." or ".." segments')
        return "/".join(quote(segment, safe="") for segment in segments)

    path = SEGMENT.sub(fill, spec["path"])
    pairs: list[tuple[str, str]] = []
    for name, value in (parts.query or {}).items():
        if value is None:
            continue
        if isinstance(value, (list, tuple)):
            pairs.extend((name, str(item)) for item in value)
        elif isinstance(value, bool):
            pairs.append((name, "true" if value else "false"))
        else:
            pairs.append((name, str(value)))
    text = urlencode(pairs, quote_via=quote)
    return f"{base_url}{path}{'?' + text if text else ''}"


class Transport:
    def __init__(
        self,
        *,
        base_url: str,
        token: str | None,
        client: httpx.AsyncClient,
        timeout: float,
        retry: Retry | Literal[False],
        user_agent: str,
    ) -> None:
        if token is not None and not TOKEN.fullmatch(token):
            raise ArgumentError(
                "the kyora token has characters an HTTP header can't carry (spaces, line breaks or non-ASCII)"
            )
        self.base_url = base_url
        self._token = token
        self.client = client
        self.timeout = timeout
        self.retry = retry
        self.user_agent = user_agent
        self._cleanups: set[asyncio.Future[Any]] = set()

    def __repr__(self) -> str:
        return f"Transport(base_url={self.base_url!r}, token={'[token]' if self._token else None})"

    def cleanup(self, awaitable: Awaitable[Any]) -> asyncio.Future[Any]:
        """runs a best-effort cleanup in the background, cancelled once it takes CLEANUP_TIMEOUT; `drain` waits
        for it"""
        task = asyncio.ensure_future(awaitable)
        timer = asyncio.get_running_loop().call_later(CLEANUP_TIMEOUT, task.cancel)

        def finished(done: asyncio.Future[Any]) -> None:
            timer.cancel()
            self._cleanups.discard(done)
            if not done.cancelled():
                done.exception()

        self._cleanups.add(task)
        task.add_done_callback(finished)
        return task

    async def closing(self, awaitable: Awaitable[Any], until: float = INF) -> None:
        """a close run as a cleanup and waited for until `until`, at most CLEANUP_TIMEOUT; one that takes
        longer finishes in the background"""
        task = self.cleanup(awaitable)
        remaining = left(until)
        await asyncio.wait({task}, timeout=CLEANUP_TIMEOUT if remaining is None else max(0.0, remaining))

    async def race(
        self,
        awaitable: Awaitable[T],
        timeout: float | None,
        on_discard: Callable[[T], Awaitable[Any]] | None = None,
    ) -> T:
        """`awaitable`, or asyncio.TimeoutError after `timeout` seconds. Unlike asyncio.wait_for it never
        waits for the cancelled work: work past its time, or cancelled with its caller, is cancelled and
        left to finish as a cleanup, so a slow finalizer can't hold the caller past its deadline. A result
        that comes anyway, too late or as the caller is cancelled, goes to `on_discard` as a cleanup."""
        if timeout is None:
            return await awaitable
        task = asyncio.ensure_future(awaitable)
        try:
            done, _ = await asyncio.wait({task}, timeout=max(0.0, timeout))
        except BaseException:
            self.abandon(task, on_discard)
            raise
        if not done:
            self.abandon(task, on_discard)
            raise asyncio.TimeoutError
        return task.result()

    def abandon(self, task: asyncio.Future[T], on_discard: Callable[[T], Awaitable[Any]] | None = None) -> None:
        """cancels `task` without waiting for it; it finishes as a cleanup, its result (if it still has one)
        handed to `on_discard`"""
        if on_discard is not None:

            def discarded(done: asyncio.Future[T]) -> None:
                if not done.cancelled() and done.exception() is None:
                    self.cleanup(on_discard(done.result()))

            task.add_done_callback(discarded)
        task.cancel()
        self.cleanup(task)

    async def within(self, awaitable: Awaitable[T], until: float, operation: str) -> T:
        """`awaitable`, or a timeout error at `until`"""
        try:
            return await self.race(awaitable, left(until))
        except asyncio.TimeoutError:
            raise timeout_error(operation) from None

    async def drain(self) -> None:
        """waits for the cleanups still running and for those that they start, up to three in a row: an upload's
        abort, its request, the close of an answer that comes late. One that goes on for SETTLE after its limit
        is cancelled once more and then left behind, so a cleanup that won't end never holds up the close"""
        waited: set[asyncio.Future[Any]] = set()
        for _ in range(3):
            running = self._cleanups - waited
            if not running:
                return
            waited |= running
            _, pending = await asyncio.wait(running, timeout=CLEANUP_TIMEOUT + SETTLE)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.wait(pending, timeout=SETTLE)

    def redact(self, text: str) -> str:
        """an error text with the token taken out"""
        return text.replace(self._token, "[token]") if self._token else text

    def url(self, operation: str, parts: RequestParts | None = None) -> str:
        """the URL of an operation with its path and query parameters filled in"""
        return url_of(self.base_url, operation, parts)

    async def send(
        self, operation: str, parts: RequestParts | None = None, options: CallOptions | None = None
    ) -> httpx.Response:
        """a call whose open response the caller reads (a stream) and closes"""
        return await self._request(operation, parts or RequestParts(), options or {}, None)

    async def json(
        self, operation: str, parts: RequestParts | None = None, options: CallOptions | None = None
    ) -> JsonResponse:
        """a call whose answer is JSON (or None, on a 204)"""

        async def read(response: httpx.Response, _: int) -> JsonResponse:
            return read_json(operation, response.status_code, await response.aread())

        return await self._request(operation, parts or RequestParts(), options or {}, read)

    async def read(self, operation: str, parts: RequestParts, options: CallOptions, reader: Reader[T]) -> T:
        """a call whose response `reader` reads, inside the call's retries and deadline"""
        return await self._request(operation, parts, options, reader)

    async def _request(self, operation: str, parts: RequestParts, options: CallOptions, reader: Reader[Any] | None):
        """One call: retried while the error is retryable and the request is safe to repeat (a read, a
        PUT, PATCH or DELETE, or a request carrying an idempotency key), honouring Retry-After within
        the call's deadline."""
        spec = OPERATIONS[operation]
        streamed = spec["response"] in ("ndjson", "binary")
        until = end_of(options, STREAM_TIMEOUT if streamed else self.timeout)
        override = options.get("retry")
        retry = None if override is False or self.retry is False else self.retry
        if retry and override:
            retry = override._over(retry)
        headers = dict(options.get("headers") or {})
        keyed = parts.keyed
        if spec["idempotency_key"]:
            headers = {name: value for name, value in headers.items() if name.lower() != "idempotency-key"}
            key = caller_key(operation, parts.idempotency_key, options.get("headers"))
            headers["Idempotency-Key"] = key or random_key("sdk-")
            keyed = True
        replayable = spec["body"] != "binary" or isinstance(parts.body, (bytes, str, type(None)))

        def repeatable(error: KyoraError) -> bool:
            if not replayable or not error.retryable:
                return False
            if keyed or spec["method"] in REPEATABLE_METHODS:
                return True
            # an unkeyed write is repeated only when kyora refused it outright
            return error.status == 429

        attempt = 0
        while True:
            attempt += 1
            try:
                return await self._answer(operation, parts, headers, until, reader, attempt)
            except KyoraError as caught:
                error = caught
            if retry is None or attempt >= retry.max_attempts or not repeatable(error) or error._is_timeout:
                raise error
            backoff = min(retry.max_delay, retry.base_delay * 2 ** (attempt - 1))
            wait = error.retry_after if error.retry_after is not None else backoff
            if wait > retry.max_retry_after or time.time() + wait >= until:
                raise error
            await asyncio.sleep(wait)

    async def _answer(
        self,
        operation: str,
        parts: RequestParts,
        headers: Mapping[str, str],
        until: float,
        reader: Reader[Any] | None,
        attempt: int,
    ):
        """one try: the response read by `reader`, the open response without one, or a KyoraError"""
        headers_until = until if parts.headers_timeout is None else min(until, time.time() + parts.headers_timeout)
        response = await self._once(operation, parts, headers, headers_until)
        keep = False
        try:
            if response.is_success or response.status_code in parts.accept:
                if reader is None:
                    # the deadline keeps bounding a body the caller reads later
                    if until != INF:
                        response.stream = Bounded(response, self, until, operation)
                    keep = True
                    return response
                return await self.within(reader(response, attempt), until, operation)
            until = min(headers_until, time.time() + ERROR_BODY_TIMEOUT) if until == INF else headers_until
            interrupted = False
            try:
                text = (await self.race(response.aread(), left(until))).decode("utf-8", "replace")
            except (asyncio.TimeoutError, httpx.TimeoutException):
                raise ErrorBodyTimeout(
                    f"{operation}: error body timed out", code="timeout", operation=operation
                ) from None
            except (httpx.HTTPError, httpx.StreamError, OSError):
                text = ""
                interrupted = True
            error = from_response(
                operation, response.status_code, text, response.headers.get("retry-after"), time.time()
            )
            error._body_interrupted = interrupted
            raise error
        except (httpx.HTTPError, httpx.StreamError, OSError) as caught:
            raise self._wrap(operation, "the answer broke off", caught) from None
        finally:
            if not keep:
                await self.closing(response.aclose(), until)

    async def read_stream(
        self, operation: str, response: httpx.Response, read: Callable[[], Awaitable[bytes]]
    ) -> bytes:
        stream = response.stream
        if isinstance(stream, Bounded):
            stream.check_deadline()
        try:
            return await read()
        except (httpx.HTTPError, httpx.StreamError, OSError) as error:
            if isinstance(stream, Bounded) and stream.expired:
                raise timeout_error(operation) from None
            raise self._wrap(operation, "the answer broke off", error) from None

    def _wrap(self, operation: str, what: str, error: BaseException) -> KyoraError:
        detail = self.redact(str(error) or type(error).__name__)
        return make_error(f"{operation}: {what} ({detail})", code="network_error", status=0, operation=operation)

    async def _once(
        self, operation: str, parts: RequestParts, extra: Mapping[str, str], until: float
    ) -> httpx.Response:
        """one request and its answer's headers; never retried. Failures are KyoraErrors."""
        try:
            return await self._attempt(operation, parts, extra, until)
        except KyoraError:
            raise
        except (httpx.HTTPError, OSError) as error:
            raise self._wrap(operation, f"can't reach {self.base_url}", error) from None

    async def _attempt(self, operation: str, parts: RequestParts, extra: Mapping[str, str], until: float):
        spec = OPERATIONS[operation]
        headers = httpx.Headers({"user-agent": self.user_agent})
        for name, value in extra.items():
            headers[name] = value
        if self._token:
            headers["authorization"] = f"Bearer {self._token}"
        content: Any = None
        if parts.body is not None and spec["body"] == "json":
            headers["content-type"] = "application/json"
            content = json.dumps(parts.body, separators=(",", ":")).encode()
        elif parts.body is not None and spec["body"] == "binary":
            headers["content-type"] = parts.content_type or next(
                iter(spec["content_types"]), "application/octet-stream"
            )
            content = parts.body
        url = self.url(operation, parts)
        remaining = left(until)
        if remaining is not None and remaining <= 0:
            raise timeout_error(operation)
        request = self.client.build_request(spec["method"], url, headers=headers, content=content)
        try:
            sending = self.client.send(request, stream=True, follow_redirects=False)
            response = await self.race(sending, remaining, lambda late: late.aclose())
        except asyncio.TimeoutError:
            raise timeout_error(operation) from None
        if 300 <= response.status_code < 400:
            await self.closing(response.aclose(), until)
            # a redirect would carry the token to wherever it points
            raise make_error(
                f"{operation}: unexpected redirect, check base_url",
                code="bad_response",
                status=response.status_code,
                operation=operation,
            )
        return response


@dataclass
class JsonResponse:
    operation: str
    status: int
    body: Any

    def invalid(self, reason: str) -> KyoraError:
        return make_error(
            f"{self.operation}: {reason}",
            code="bad_response",
            status=self.status,
            operation=self.operation,
            body=self.body,
        )

    def load(self, model: type[M]) -> M:
        try:
            return model.model_validate(self.body)
        except ValidationError as error:
            raise self.invalid(f"the answer does not match the API's schema ({error.error_count()} errors)") from error


def read_json(operation: str, status: int, data: bytes) -> JsonResponse:
    try:
        return JsonResponse(operation, status, json.loads(data) if status != 204 and data else None)
    except (ValueError, RecursionError):
        raise make_error(
            f"{operation}: the answer is not JSON", code="bad_response", status=status, operation=operation
        ) from None
