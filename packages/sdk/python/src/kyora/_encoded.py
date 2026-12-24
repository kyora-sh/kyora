"""Answers in another encoding than gzip, which the Rust SDK hands on as they were sent. Which ones can be
read depends on the modules that httpx finds."""

from __future__ import annotations

import asyncio
import zlib
from collections.abc import AsyncIterator, Iterable

import httpx

from ._engine import Failed, Stream
from ._http import INF

Pairs = Iterable[tuple[bytes, bytes]]
"""headers as the native module gives them, their names in lowercase"""
PIECE = 64 * 1024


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
    """Undoes gzip, or deflate with or without zlib's frame, as httpx does. But data that ends before its end
    or goes on after it is an error, never a short file."""

    def __init__(self, source: AsyncIterator[bytes], encoding: str) -> None:
        self._source = source
        self._zlib = zlib.decompressobj(zlib.MAX_WBITS | (16 if encoding == "gzip" else 0))
        self._bare = encoding == "deflate"
        """it may still turn out to be without the frame"""
        self._begun = False

    async def __anext__(self) -> bytes:
        async for data in self._source:
            if piece := self._decode(data):
                return piece
        if self._begun and not self._zlib.eof:
            raise httpx.DecodingError("unexpected end of the compressed data")
        raise StopAsyncIteration

    def _decode(self, data: bytes) -> bytes:
        bare, self._bare = self._bare, False
        self._begun = True
        try:
            piece = self._zlib.decompress(data)
        except zlib.error as error:
            if not bare:
                raise httpx.DecodingError(str(error)) from None
            self._zlib = zlib.decompressobj(-zlib.MAX_WBITS)
            return self._decode(data)
        if self._zlib.unused_data:
            raise httpx.DecodingError("extra bytes after the compressed data")
        return piece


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
