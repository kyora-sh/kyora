"""Answers that the Rust SDK hands on as they were sent: objects in whatever encoding they are stored, and
others in one it didn't ask for. What can be read depends on the modules that httpx finds."""

from __future__ import annotations

import asyncio
import zlib
from collections.abc import AsyncIterator, Iterable, Iterator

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


class Stored(AsyncIterator[bytes]):
    """a stream's chunks as they were sent"""

    def __init__(self, stream: Stream) -> None:
        self._stream = stream

    async def __anext__(self) -> bytes:
        chunk = await self._stream.read()
        if chunk is None:
            raise StopAsyncIteration
        return chunk


class Inflated(AsyncIterator[bytes]):
    """Undoes deflate, with or without zlib's frame, or gzip with all of its members. Data that ends too early
    is an error, never a short file. What follows its end is left out, as httpx does."""

    def __init__(self, source: AsyncIterator[bytes], encoding: str) -> None:
        self._source = source
        self._more = encoding == "gzip"
        """another member can follow"""
        self._framed = encoding == "gzip"
        """deflate may still turn out to have no frame"""
        self._zlib = zlib.decompressobj(GZIP if self._more else zlib.MAX_WBITS)
        self._begun = False
        self._rest = b""

    async def __anext__(self) -> bytes:
        async for data in self._source:
            if piece := b"".join(self._decode(data)):
                return piece
        if self._begun and not self._zlib.eof:
            raise httpx.DecodingError("unexpected end of the compressed data")
        raise StopAsyncIteration

    def _decode(self, data: bytes) -> Iterator[bytes]:
        self._begun = True
        while data:
            if self._zlib.eof:
                data = self._next_member(data)
                if not data:
                    return
                self._zlib = zlib.decompressobj(GZIP)
            yield self._inflate(data)
            data = self._zlib.unused_data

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


class Pieces(httpx.AsyncByteStream):
    def __init__(self, source: AsyncIterator[bytes]) -> None:
        self._source = source

    def __aiter__(self) -> AsyncIterator[bytes]:
        return self._source


def decoded(headers: Pairs, source: AsyncIterator[bytes]) -> AsyncIterator[bytes]:
    """the data itself, the encoding that was applied last undone first; one that httpx doesn't know stays"""
    for encoding in reversed(httpx.Headers(list(headers)).get_list("content-encoding", split_commas=True)):
        encoding = encoding.strip().lower()
        if encoding in ("gzip", "deflate"):
            source = Inflated(source, encoding)
        else:
            source = httpx.Response(200, headers={"content-encoding": encoding}, stream=Pieces(source)).aiter_bytes()
    return source


async def decoded_whole(headers: Pairs, body: bytes) -> bytes:
    async def pieces() -> AsyncIterator[bytes]:
        for start in range(0, len(body), PIECE):
            yield body[start : start + PIECE]
            # a large one leaves the loop's other tasks their turns
            await asyncio.sleep(0)

    try:
        return b"".join([piece async for piece in decoded(headers, pieces())])
    except httpx.DecodingError as error:
        raise broke_off(error) from None


class Decoded:
    """a `Stream` whose chunks come decoded"""

    def __init__(self, stream: Stream, headers: Pairs) -> None:
        self._stream = stream
        self._chunks = decoded(headers, Stored(stream))

    async def read(self) -> bytes | None:
        try:
            async for chunk in self._chunks:
                return chunk
        except httpx.DecodingError as error:
            self.close()
            raise broke_off(error) from None
        return None

    def close(self) -> None:
        self._stream.close()

    async def aclose(self, until: float = INF) -> None:
        await self._stream.aclose(until)
