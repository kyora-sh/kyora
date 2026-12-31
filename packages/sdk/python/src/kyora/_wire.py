"""What the methods of the client send: each one a call of the Rust SDK, its errors in this package's words."""

from __future__ import annotations

import asyncio
import json
import time
import weakref
from collections.abc import AsyncIterator, Callable, Mapping
from datetime import timedelta
from typing import Any

import httpx

from ._encoded import Decoded, Pieces, broke_off, decoded_whole, is_encoded
from ._engine import CLOSED, Engine, Failed, Hear, Source, Stream
from ._errors import ArgumentError
from ._fetched import Fetched
from ._http import (
    DEFAULT_RETRY,
    INF,
    TOKEN,
    CallOptions,
    JsonResponse,
    RequestParts,
    Retry,
    Transport,
    caller_key,
    end_of,
    read_json,
    timeout_error,
    url_of,
)
from ._operations import OPERATIONS
from ._problems import error, exec_error


class Settings:
    """`kyora.transport`: what a client was made with. Its request methods are those of the HTTP transport in
    Python, which is made when somebody uses them."""

    def __init__(
        self,
        *,
        base_url: str,
        token: str | None,
        client: httpx.AsyncClient | None,
        timeout: float,
        retry: Retry | bool,
        user_agent: str,
    ) -> None:
        if token is not None and not TOKEN.fullmatch(token):
            raise ArgumentError(
                "the kyora token has characters an HTTP header can't carry (spaces, line breaks or non-ASCII)"
            )
        self.base_url = base_url
        self._token = token
        self.timeout = timeout
        self.retry = retry
        self.user_agent = user_agent
        self._client = client
        self._python: Transport | None = None

    def __repr__(self) -> str:
        return f"Transport(base_url={self.base_url!r}, token={'[token]' if self._token else None})"

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__") or name in ("_python", "_client"):
            raise AttributeError(name)
        if self._python is None:
            self._python = Transport(
                base_url=self.base_url,
                token=self._token,
                client=self._client or httpx.AsyncClient(timeout=None, follow_redirects=False),
                timeout=self.timeout,
                retry=self.retry,  # type: ignore[arg-type]
                user_agent=self.user_agent,
            )
        return getattr(self._python, name)

    async def aclose(self) -> None:
        if self._python is not None:
            await self._python.drain()
            if self._client is None:
                await self._python.client.aclose()


class Wire:
    def __init__(self, engine: Engine, settings: Settings) -> None:
        self.engine = engine
        self.settings = settings

    @property
    def base_url(self) -> str:
        return self.settings.base_url

    @property
    def timeout(self) -> float:
        return self.settings.timeout

    def options(self, options: Mapping[str, Any], fallback: float | None) -> CallOptions:
        """a call's options with the client's own filled in"""
        ours, theirs = self.settings.retry, options.get("retry")
        retry = False if ours is False or theirs is False else (theirs or DEFAULT_RETRY)._over(ours)  # type: ignore[arg-type,union-attr]
        timeout = options.get("timeout", fallback)
        return {**options, "timeout": timeout, "retry": retry}  # type: ignore[typeddict-item]

    async def run(
        self,
        method: str,
        operation: str,
        args: Mapping[str, Any],
        options: Mapping[str, Any],
        *,
        fallback: float | None = None,
        data: bytes | Source | None = None,
        hear: Hear | None = None,
    ) -> Any:
        """one of the crate's methods; `fallback` is the timeout of a call whose caller names none"""
        filled = self.options(options, fallback)
        try:
            return await self.engine.run(method, args, filled, data=data, hear=hear)
        except Failed as failed:
            if failed.kind == "closed":
                raise RuntimeError(CLOSED) from None
            problem = error(failed, operation, self.base_url)
            raise problem from problem.__cause__

    async def exec(self, sandbox: str, args: Mapping[str, Any], options: Mapping[str, Any], hear: Hear) -> Any:
        """a command's exit as JSON, and its output"""
        limits: CallOptions = {name: options[name] for name in ("timeout", "deadline") if name in options}  # type: ignore[assignment]
        until = end_of(limits)
        try:
            return await self.engine.run("exec", args, self.options(limits, None), hear=hear)
        except Failed as failed:
            if failed.kind == "closed":
                raise RuntimeError(CLOSED) from None
            raise exec_error(failed, sandbox, self.base_url, time.time() >= until) from None

    async def _request(
        self, method: str, operation: str, parts: RequestParts | None, options: Mapping[str, Any] | None
    ) -> Any:
        spec = OPERATIONS[operation]
        parts, options = parts or RequestParts(), options or {}
        headers = dict(options.get("headers") or {})
        if spec["idempotency_key"]:
            key = caller_key(operation, parts.idempotency_key, headers)
            headers = {name: value for name, value in headers.items() if name.lower() != "idempotency-key"}
            if key:
                headers["Idempotency-Key"] = key
        args: dict[str, Any] = {"operation": operation, "path": texts(parts.path), "query": texts(parts.query)}
        data: bytes | Source | None = None
        if parts.body is not None and spec["body"] == "json":
            args["contentType"] = "application/json"
            data = json.dumps(parts.body, separators=(",", ":")).encode()
        elif parts.body is not None and spec["body"] == "binary":
            args["contentType"] = parts.content_type or next(iter(spec["content_types"]), "application/octet-stream")
            data = (
                parts.body.encode()
                if isinstance(parts.body, str)
                else parts.body
                if isinstance(parts.body, bytes)
                else Chunks(parts.body)
            )
        streamed = spec["response"] in ("ndjson", "binary")
        fallback = None if streamed else self.timeout
        return await self.run(method, operation, args, {**options, "headers": headers}, fallback=fallback, data=data)

    async def json(
        self, operation: str, parts: RequestParts | None = None, options: Mapping[str, Any] | None = None
    ) -> JsonResponse:
        """a call whose answer is JSON (or None, on a 204)"""
        status, _, body = await self._whole(operation, parts, options)
        return read_json(operation, status, body)

    async def read(
        self, operation: str, parts: RequestParts, options: Mapping[str, Any]
    ) -> tuple[int, httpx.Headers, bytes]:
        """a call whose answer is read whole"""
        status, headers, body = await self._whole(operation, parts, options)
        return status, httpx.Headers(headers), body

    async def _whole(
        self, operation: str, parts: RequestParts | None, options: Mapping[str, Any] | None
    ) -> tuple[int, list[tuple[bytes, bytes]], bytes]:
        until = end_of(options or {})  # type: ignore[arg-type]
        status, headers, body = await self._request("request", operation, parts, options)
        if body and is_encoded(headers):
            try:
                body = await decoded_whole(headers, body, until)
            except TimeoutError:
                raise timeout_error(operation) from None
            except Failed as failed:
                raise error(failed, operation, self.base_url) from None
        return status, headers, body

    async def _opened(
        self, operation: str, parts: RequestParts, options: Mapping[str, Any], until: float
    ) -> tuple[int, list[tuple[bytes, bytes]], Any]:
        """an answer's status and headers, and what reads its body"""
        if self.engine.client is None:
            return await self._request("open", operation, parts, options)
        status, headers, number = await self._request("fetch", operation, parts, options)
        return status, headers, Fetched(self.engine, number, until, operation)

    async def open(self, operation: str, parts: RequestParts, options: Mapping[str, Any]) -> Stream | Decoded | Fetched:
        """a call whose answer the caller reads, and closes"""
        until = end_of(options)  # type: ignore[arg-type]
        _, headers, stream = await self._opened(operation, parts, options, until)
        return Decoded(stream, headers, operation, until) if is_encoded(headers) else stream

    async def send(self, operation: str, parts: RequestParts, options: Mapping[str, Any]) -> httpx.Response:
        """`open`, or a HEAD's answer, as the httpx.Response that `call` hands out"""
        spec = OPERATIONS[operation]
        request = httpx.Request(spec["method"], url_of(self.base_url, operation, parts))
        begun = time.perf_counter()
        if spec["method"] == "HEAD":
            status, headers, content = await self._request("request", operation, parts, options)
            response = httpx.Response(status, headers=headers, request=request, content=content)
            response.elapsed = timedelta(seconds=time.perf_counter() - begun)
            return response
        until = end_of(options)  # type: ignore[arg-type]
        status, headers, stream = await self._opened(operation, parts, options, until)
        # httpx decodes each piece in one go
        source = Pieces(stream, operation, until) if is_encoded(headers) else stream
        body = Body(source, operation, self.base_url, until, begun)
        response = httpx.Response(status, headers=headers, request=request, stream=body)
        body.belongs_to(response, self.engine)
        return response

    async def deleted(self, operation: str, path: Mapping[str, str], options: Mapping[str, Any]) -> bool:
        """a DELETE that is False when the thing was already gone, unless an earlier try may have deleted it"""
        return await self._request("delete", operation, RequestParts(path=path), options)


class Chunks:
    """an async iterable as the body of one request, sent as it is read"""

    unsent = False

    def __init__(self, body: Any) -> None:
        self._chunks = body.__aiter__()

    async def chunk(self) -> bytes | None:
        try:
            return bytes(await self._chunks.__anext__())
        except StopAsyncIteration:
            return None

    async def close(self) -> None:
        closer = getattr(self._chunks, "aclose", None)
        if closer is not None:
            await closer()


FAULTS = {"encoding": httpx.DecodingError, "protocol": httpx.RemoteProtocolError}


class Body(httpx.AsyncByteStream):
    """The body of an open answer. One that breaks off, or is closed under a read, is an error of httpx, as with a
    client of its own. At the deadline its response is closed, whether or not anyone reads it."""

    def __init__(
        self, stream: Stream | Pieces | Fetched, operation: str, base_url: str, until: float, begun: float
    ) -> None:
        self.stream = stream
        self.operation = operation
        self.base_url = base_url
        self.until = until
        self.begun = begun
        self.expired = False
        self._response: weakref.ref[httpx.Response] | None = None
        self._timer: asyncio.TimerHandle | None = None

    def belongs_to(self, response: httpx.Response, engine: Engine) -> None:
        self._response = weakref.ref(response)

        def expire() -> None:
            self.expired = True
            engine.background(response.aclose())

        if self.until != INF:
            self._timer = asyncio.get_running_loop().call_later(max(0.0, self.until - time.time()), expire)

    async def __aiter__(self) -> AsyncIterator[bytes]:
        try:
            while not self.expired and (chunk := await self.stream.read()) is not None:
                yield chunk
            if self.expired:
                raise timeout_error(self.operation)
        except Failed as failed:
            if self.expired or time.time() >= self.until:
                raise timeout_error(self.operation) from None
            if (caught := failed.__cause__) is not None:
                # it gets `failed` as its context, so the two would lead to each other for ever
                failed.__cause__ = None
                raise caught from caught.__cause__
            if failed.kind in ("brokeOff", "released", "closed"):
                reason = failed.data["reason"]
                kind = FAULTS.get(reason.get("fault"), httpx.ReadError)
                raise kind(reason.get("detail", "it was closed")) from None
            raise error(failed, self.operation, self.base_url) from None
        except GeneratorExit:
            # nobody reads on, so the connection goes back
            await self.aclose()
            raise
        finally:
            # without a deadline httpx closes nothing after a cancel or an error: a close may raise or stall
            if self.until != INF or not isinstance(self.stream, Fetched):
                await self.aclose()

    async def aclose(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
        await self.stream.aclose(self.until)
        if self._response is not None and (response := self._response()) is not None:
            response.elapsed = timedelta(seconds=time.perf_counter() - self.begun)
            self._response = None


async def read_whole(operation: str, response: httpx.Response, redacted: Callable[[str], str]) -> None:
    """reads the body of `Wire.send`'s answer into it and closes it, its errors those of the call"""
    try:
        await response.aread()
    except (httpx.HTTPError, httpx.StreamError, OSError) as caught:
        if isinstance(response.stream, Body) and response.stream.expired:
            raise timeout_error(operation) from None
        raise error(broke_off(caught, redacted), operation, "") from None
    finally:
        await response.aclose()


def texts(values: Mapping[str, Any] | None) -> dict[str, Any]:
    """path or query parameters as they go into a URL"""

    def text(value: Any) -> str:
        return ("true" if value else "false") if isinstance(value, bool) else str(value)

    return {
        name: [str(item) for item in value] if isinstance(value, (list, tuple)) else text(value)
        for name, value in (values or {}).items()
        if value is not None
    }
