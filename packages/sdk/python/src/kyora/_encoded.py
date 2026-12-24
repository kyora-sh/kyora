"""Answers that the Rust SDK hands on as they were sent: objects in whatever encoding they are stored, and
others in one it didn't ask for. What can be read depends on the modules that httpx finds."""

from __future__ import annotations

import asyncio
import sys
import time
import types
import zlib
from collections.abc import AsyncIterator, Generator, Iterable
from typing import Any

import httpx

from ._engine import Failed, Stream
from ._http import INF

Pairs = Iterable[tuple[bytes, bytes]]
"""headers as the native module gives them, their names in lowercase"""
PIECE = 64 * 1024
GZIP = zlib.MAX_WBITS | 16
MAGIC = b"\x1f\x8b"


def is_encoded(headers: Pairs) -> bool:
    return any(name == b"content-encoding" for name, _ in headers)


def broke_off(caught: Exception) -> Failed:
    reason = {"kind": "brokeOff", "detail": str(caught) or type(caught).__name__}
    fields = {"code": "network_error", "class": "transient", "status": 0, "retryable": True, "reason": reason}
    return Failed(fields, None)


def too_late(operation: str) -> Failed:
    message = f"{operation}: the deadline passed"
    return Failed({"code": "timeout", "class": "transient", "status": 0, "retryable": True, "message": message}, None)


def in_use() -> Failed:
    """what the native module says to a second reader"""
    fields = {"code": "internal", "class": "invalid", "status": 0, "retryable": False, "reason": {"kind": "internal"}}
    return Failed({**fields, "message": "the stream is being read already"}, None)


class Inflate:
    """Undoes deflate, with or without zlib's frame, or gzip with all of its members. Data that ends too early
    is an error, never a short file. What follows its end is left out, as httpx does."""

    def __init__(self, encoding: str) -> None:
        self._more = encoding == "gzip"
        """another member can follow"""
        self._framed = encoding == "gzip"
        """deflate may still turn out to have no frame"""
        self._zlib = zlib.decompressobj(GZIP if self._more else zlib.MAX_WBITS)
        self._begun = False
        self._rest = b""

    def decode(self, data: bytes) -> bytes:
        self._begun = True
        read = []
        while data:
            if self._zlib.eof:
                data = self._next_member(data)
                if not data:
                    break
                self._zlib = zlib.decompressobj(GZIP)
            read.append(self._inflate(data))
            data = self._zlib.unused_data
        return b"".join(read)

    def flush(self) -> bytes:
        if self._rest or (self._begun and not self._zlib.eof):
            raise httpx.DecodingError("unexpected end of the compressed data")
        return b""

    def _next_member(self, data: bytes) -> bytes:
        """what follows the end from its next member on. There can be zeros before it"""
        if not self._more:
            return b""
        data = (self._rest + data).lstrip(b"\0")
        # a piece can end in the middle of the magic number
        self._rest = data if data == MAGIC[:1] else b""
        self._more = data.startswith(MAGIC) or data == self._rest
        return data if data.startswith(MAGIC) else b""

    def _inflate(self, data: bytes) -> bytes:
        framed, self._framed = self._framed, True
        try:
            return self._zlib.decompress(data)
        except zlib.error as error:
            if framed:
                raise httpx.DecodingError(str(error)) from None
        self._zlib = zlib.decompressobj(-zlib.MAX_WBITS)
        return self._inflate(data)


@types.coroutine
def wanted() -> Generator[None, bytes | None, bytes | None]:
    return (yield)


class Fed(httpx.AsyncByteStream):
    """a body whose pieces are sent into the coroutine that reads it, None at the end"""

    def __aiter__(self) -> AsyncIterator[bytes]:
        return self

    async def __anext__(self) -> bytes:
        data = await wanted()
        if data is None:
            raise StopAsyncIteration
        return data


class ByHttpx:
    """Undoes an encoding as httpx does, with the modules it finds; one it doesn't know stays. The generator of
    httpx is driven by hand and hidden from the event loop, which would close it at its own end: a stream can
    be begun on one loop and read on another."""

    def __init__(self, encoding: str) -> None:
        # as bytes, because a server can write what isn't ascii
        headers = [(b"content-encoding", encoding.encode())]
        self._chunks = httpx.Response(200, headers=headers, stream=Fed()).aiter_bytes()
        self._step: Any = None

    def decode(self, data: bytes) -> bytes:
        return self._send(data)

    def flush(self) -> bytes:
        return self._send(None)

    def _send(self, data: bytes | None) -> bytes:
        read: list[bytes] = []
        hooks = sys.get_asyncgen_hooks()
        sys.set_asyncgen_hooks(None, None)
        try:
            if self._step is None:
                self._next(None, read)
            self._next(data, read)
        except StopAsyncIteration:
            pass
        finally:
            sys.set_asyncgen_hooks(*hooks)
        return b"".join(read)

    def _next(self, data: bytes | None, read: list[bytes]) -> None:
        """goes on until the generator wants its next piece"""
        while True:
            self._step = self._step or self._chunks.__anext__()
            try:
                self._step.send(data)
                return
            except StopIteration as chunk:
                read.append(chunk.value)
            self._step = data = None


class Chain:
    """undoes the encodings of an answer, the one that was applied last first"""

    def __init__(self, headers: Pairs) -> None:
        names = httpx.Headers(list(headers)).get_list("content-encoding", split_commas=True)
        encodings = [name.strip().lower() for name in reversed(names)]
        self._decoders = [Inflate(name) if name in ("gzip", "deflate") else ByHttpx(name) for name in encodings]

    def decode(self, data: bytes) -> bytes:
        for decoder in self._decoders:
            data = decoder.decode(data) if data else b""
        return data

    def flush(self) -> bytes:
        data = b""
        for decoder in self._decoders:
            data = (decoder.decode(data) if data else b"") + decoder.flush()
        return data


async def decoded_whole(headers: Pairs, body: bytes, until: float) -> bytes:
    """TimeoutError when it takes longer than `until`"""
    chain = Chain(headers)
    read = []
    try:
        for start in range(0, len(body), PIECE):
            # a large one leaves the loop's other tasks their turns
            await asyncio.sleep(0)
            read.append(chain.decode(body[start : start + PIECE]))
            if time.time() >= until:
                raise TimeoutError
        return b"".join([*read, chain.flush()])
    except httpx.DecodingError as error:
        raise broke_off(error) from None


class Pieces:
    """A `Stream` whose large chunks come in pieces, with turns for the loop's other tasks between them. None
    comes after `until`, and a second reader is refused while one reads."""

    def __init__(self, stream: Stream, operation: str, until: float = INF) -> None:
        self._stream = stream
        self._operation = operation
        self._until = until
        self._held = memoryview(b"")
        self._reading = False

    async def read(self) -> bytes | None:
        if self._reading:
            raise in_use()
        self._reading = True
        try:
            piece = await self._next()
            if piece is not None and time.time() >= self._until:
                self.close()
                raise too_late(self._operation)
            return piece
        finally:
            self._reading = False

    async def _next(self) -> bytes | None:
        if self._held:
            await asyncio.sleep(0)
        if not self._held:
            chunk = await self._stream.read()
            if chunk is None:
                return None
            self._held = memoryview(chunk)
        piece, self._held = bytes(self._held[:PIECE]), self._held[PIECE:]
        return piece

    def close(self) -> None:
        self._held = memoryview(b"")
        self._stream.close()

    async def aclose(self, until: float = INF) -> None:
        self._held = memoryview(b"")
        await self._stream.aclose(until)


class Decoded(Pieces):
    """a `Stream` whose chunks come decoded"""

    def __init__(self, stream: Stream, headers: Pairs, operation: str, until: float = INF) -> None:
        super().__init__(stream, operation, until)
        self._chain = Chain(headers)
        self._ended = False

    async def _next(self) -> bytes | None:
        while not self._ended:
            data = await super()._next()
            self._ended = data is None
            try:
                piece = self._chain.flush() if data is None else self._chain.decode(data)
            except httpx.DecodingError as error:
                self._ended = True
                self.close()
                raise broke_off(error) from None
            if piece:
                return piece
        return None
