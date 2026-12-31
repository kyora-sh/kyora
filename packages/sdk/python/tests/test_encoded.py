"""Objects that are stored in an encoding of their own"""

import asyncio
import gzip
import random
import sys
import time
import weakref
import zlib
from types import SimpleNamespace

import httpx
import pytest
from fakes import sandbox

from kyora import AsyncKyora, Kyora, KyoraError
from kyora._client import ByteStream
from kyora._encoded import PIECE, Chain, Decoded, Pieces, decoded_whole
from kyora._engine import Failed
from kyora._http import INF

pytestmark = pytest.mark.anyio
DATA = b"".join(b"line %d of the object\n" % number for number in range(20_000))
FLIPPED = bytes(each ^ 1 for each in range(256))
OBJECT = {"name": "b", "objectKey": "k"}
GZIPPED = [(b"content-encoding", b"gzip")]


class StandIn:
    """what httpx finds for `br` when a module for it is installed. The last byte comes at the end"""

    held = b""

    def decode(self, data):
        data = self.held + data.translate(FLIPPED)
        self.held = data[-1:]
        return data[:-1]

    def flush(self):
        return self.held


@pytest.fixture(autouse=True)
def installed(monkeypatch):
    monkeypatch.setitem(httpx._decoders.SUPPORTED_DECODERS, "br", StandIn)
    monkeypatch.delitem(httpx._decoders.SUPPORTED_DECODERS, "zstd", raising=False)


def bare(data):
    """deflate without zlib's frame"""
    packer = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    return packer.compress(data) + packer.flush()


def flipped(data):
    return data.translate(FLIPPED)


class Sent(httpx.AsyncByteStream):
    """a body in pieces; before the second half it waits for `go`"""

    def __init__(self, body, go, size):
        self.body = body
        self.go = go
        self.size = size
        self.closed = False

    async def __aiter__(self):
        for start in range(0, len(self.body), self.size):
            if self.go is not None and start >= len(self.body) // 2:
                await self.go.wait()
            yield self.body[start : start + self.size]

    async def aclose(self):
        self.closed = True


def answer(encoding, body, go=None, size=5000):
    return httpx.Response(200, headers=[(b"content-encoding", encoding.encode())], stream=Sent(body, go, size))


READABLE = {
    "identity": ("identity", DATA),
    "gzip": ("gzip", gzip.compress(DATA)),
    "capitals": ("GZIP", gzip.compress(DATA)),
    "deflate": ("deflate", zlib.compress(DATA)),
    "bare deflate": ("Deflate", bare(DATA)),
    "module": ("br", flipped(DATA)),
    "several": ("gzip, br", flipped(gzip.compress(DATA))),
    "several, the other way round": ("br,gzip", gzip.compress(flipped(DATA))),
    "with an unknown one": ("aws-chunked, deflate", zlib.compress(DATA)),
    "rubbish after deflate": ("deflate", zlib.compress(DATA) + gzip.compress(DATA)),
}
AS_STORED = {
    "no module": ("zstd", flipped(DATA)),
    "unknown": ("x-gzip", gzip.compress(DATA)),
    "not ascii": ("gzíp", gzip.compress(DATA)),
}
JOINED = {
    "two members": ("gzip", gzip.compress(DATA[:300_000]) + gzip.compress(DATA[300_000:])),
    "many members": ("GZIP", b"".join(gzip.compress(DATA[at : at + 700]) for at in range(0, len(DATA), 700))),
    "zeros around members": ("gzip", gzip.compress(DATA[:9]) + bytes(20_000) + gzip.compress(DATA[9:]) + bytes(512)),
    "rubbish after gzip": ("gzip", gzip.compress(DATA) + b"\x1frubbish" * 1000),
}
UNFIT = {
    "no gzip": ("gzip", b"no such data"),
    "deflate as gzip": ("gzip", bare(DATA)),
    "no deflate": ("deflate", b"no such data"),
}
CUT = {name: READABLE[name] for name in ("gzip", "capitals", "deflate", "bare deflate", "several")}
CUT["two members"] = JOINED["two members"]


async def read(kyora, way):
    if way == "object":
        return await kyora.storage.objects.get("b", "k")
    if way == "call":
        return await (await kyora.call("getObject", path=OBJECT)).aread()
    opened = kyora.storage.objects.get_stream("b", "k") if way == "stream" else kyora.files.download_tar("sb_1", ["a"])
    async with await opened as stream:
        return b"".join([chunk async for chunk in stream])


def read_blocking(kyora, way):
    if way == "object":
        return kyora.storage.objects.get("b", "k")
    if way == "call":
        return kyora.call("getObject", path=OBJECT).read()
    opened = kyora.storage.objects.get_stream("b", "k") if way == "stream" else kyora.files.download_tar("sb_1", ["a"])
    with opened as stream:
        return b"".join(stream)


@pytest.mark.parametrize("way", ["object", "stream", "tar", "call"])
@pytest.mark.parametrize("name", [*READABLE, *AS_STORED])
async def test_an_encoded_object_is_read_as_httpx_reads_it(either, name, way):
    encoding, stored = {**READABLE, **AS_STORED}[name]
    kyora, requests = either(lambda r, i: answer(encoding, stored))
    assert await read(kyora, way) == (DATA if name in READABLE else stored)
    assert len(requests) == 1


@pytest.mark.parametrize("way", ["object", "stream"])
@pytest.mark.parametrize("name", JOINED)
async def test_all_that_was_joined_to_one_object_is_read(client, name, way):
    encoding, stored = JOINED[name]
    kyora, _ = client(lambda r, i: answer(encoding, stored))
    assert await read(kyora, way) == DATA


@pytest.mark.parametrize("way", ["object", "stream", "tar", "call"])
def test_the_blocking_client_reads_them_too(serve, way):
    answers = {**READABLE, **AS_STORED}
    waiting = list(answers.values())
    with Kyora(token="kyora_test", base_url=serve(lambda r, i: answer(*waiting[i])).url) as kyora:
        for name, (_, stored) in answers.items():
            assert read_blocking(kyora, way) == (DATA if name in READABLE else stored), name


@pytest.mark.parametrize("way", ["object", "stream", "tar"])
@pytest.mark.parametrize("name", CUT)
async def test_one_that_was_stored_cut_is_never_a_short_file(client, name, way):
    encoding, stored = CUT[name]
    kyora, _ = client(lambda r, i: answer(encoding, stored[: len(stored) // 2]))
    with pytest.raises(KyoraError, match="the answer broke off") as caught:
        await read(kyora, way)
    assert (caught.value.code, caught.value.retryable) == ("network_error", True)


@pytest.mark.parametrize("way", ["object", "stream"])
@pytest.mark.parametrize("name", UNFIT)
async def test_data_that_does_not_fit_its_encoding_is_an_error(client, name, way):
    kyora, _ = client(lambda r, i: answer(*UNFIT[name]))
    with pytest.raises(KyoraError, match="the answer broke off") as caught:
        await read(kyora, way)
    assert caught.value.code == "network_error"


@pytest.mark.parametrize("encoding", ["gzip", "deflate", "br"])
@pytest.mark.parametrize("way", ["object", "stream"])
async def test_an_empty_one_is_empty(client, encoding, way):
    kyora, _ = client(lambda r, i: answer(encoding, b""))
    assert await read(kyora, way) == b""


@pytest.mark.parametrize("size", [1, 7])
def test_members_are_found_however_the_pieces_fall(size):
    joined = [gzip.compress(b"a"), bytes(9), gzip.compress(b""), gzip.compress(b"bc")]
    stored = b"".join([*joined, b"\x1f and more", gzip.compress(b"d")])
    chain = Chain(GZIPPED)
    read = [chain.decode(stored[at : at + size]) for at in range(0, len(stored), size)]
    assert b"".join([*read, chain.flush()]) == b"abc"


@pytest.mark.parametrize("size", range(1, 21))
def test_a_member_that_was_cut_anywhere_is_an_error(size):
    stored = gzip.compress(b"a") + gzip.compress(b"b")[:size]
    for step in (1, len(stored)):
        chain = Chain(GZIPPED)
        assert b"".join(chain.decode(stored[at : at + step]) for at in range(0, len(stored), step)) in (b"a", b"ab")
        with pytest.raises(httpx.DecodingError):
            chain.flush()


@pytest.mark.parametrize("way", ["object", "stream"])
async def test_one_byte_of_a_second_member_is_not_passed_over(client, way):
    kyora, _ = client(lambda r, i: answer("gzip", gzip.compress(DATA) + b"\x1f"))
    with pytest.raises(KyoraError, match="the answer broke off"):
        await read(kyora, way)


class InOneChunk:
    """a stream that gives all it has at once"""

    def __init__(self, data):
        self.chunks = [data, None]
        self.closed = False

    async def read(self):
        return self.chunks.pop(0)

    def close(self):
        self.closed = True

    async def aclose(self, until):
        self.closed = True


@pytest.mark.parametrize(
    ("way", "first"),
    [
        *[(way, first) for way in ("as it is", "decoded") for first in ("waits for data", "has its data", "cancelled")],
        ("decoded", "waits for its turn"),
    ],
)
async def test_a_download_has_one_reader_at_a_time(way, first):
    data, source = random.Random(0).randbytes(4 * PIECE), asyncio.Queue()
    closed = []
    given = SimpleNamespace(read=source.get, close=lambda: closed.append(True))
    decoded = Decoded(given, [(b"content-encoding", b"identity")], "getObject")
    transport = SimpleNamespace(base_url="", engine=SimpleNamespace(redacted=str))
    stream = ByteStream(given if way == "as it is" else decoded, transport, "getObject")
    source.put_nowait(data[: 2 * PIECE])
    read = await anext(stream)
    while first != "waits for its turn" and len(read) < 2 * PIECE:
        read += await anext(stream)
    reading = asyncio.ensure_future(anext(stream))
    await asyncio.sleep(0)
    if first == "cancelled":
        reading.cancel()
        await asyncio.wait([reading])
        assert closed
        with pytest.raises(KyoraError, match="the answer broke off"):
            await anext(stream)
        return
    if first != "waits for data":
        source.put_nowait(data[2 * PIECE :])
    for _ in range(2):
        with pytest.raises(KyoraError, match="the stream is being read already"):
            await anext(stream)
    if first == "waits for data":
        source.put_nowait(data[2 * PIECE :])
    source.put_nowait(None)
    read += await reading
    assert read + b"".join([chunk async for chunk in stream]) == data


async def test_a_read_that_waits_for_its_turn_gets_nothing_of_a_closed_stream():
    stream = Pieces(InOneChunk(bytes(2 * PIECE)), "getObject")
    assert await stream.read()
    waiting = asyncio.ensure_future(stream.read())
    await asyncio.sleep(0)
    stream.close()
    assert await waiting is None


@pytest.mark.parametrize("how", ["close", "aclose", "damaged"])
async def test_a_stream_that_is_over_lets_go_of_its_chunk(how):
    class Chunk(bytearray):
        """bytes that a weak reference can point to"""

    chunk = Chunk((b"no gzip" if how == "damaged" else gzip.compress(DATA)) + bytes(PIECE))
    left = weakref.ref(chunk)
    stream = Decoded(InOneChunk(chunk), GZIPPED, "getObject")
    del chunk
    if how == "damaged":
        with pytest.raises(Failed):
            await stream.read()
    else:
        assert await stream.read()
        assert left() is not None
        stream.close() if how == "close" else await stream.aclose()
    assert left() is None


@pytest.mark.parametrize("way", ["object", "stream"])
async def test_a_large_one_is_decoded_in_pieces_with_turns_for_other_tasks(way):
    turns = 0

    async def other():
        nonlocal turns
        while True:
            turns += 1
            await asyncio.sleep(0)

    data = random.Random(0).randbytes(1 << 20)
    stored = gzip.compress(data)
    task = asyncio.create_task(other())
    if way == "object":
        pieces = [await decoded_whole(GZIPPED, stored, INF)]
    else:
        stream = Decoded(InOneChunk(stored), GZIPPED, "getObject")
        pieces = []
        while (piece := await stream.read()) is not None:
            pieces.append(piece)
        assert max(map(len, pieces)) < 2 * PIECE
    task.cancel()
    assert b"".join(pieces) == data
    assert turns >= len(data) // PIECE - 1


@pytest.mark.parametrize("way", ["object", "stream", "call"])
async def test_a_decoder_never_gets_a_large_chunk_at_once(client, monkeypatch, way):
    class Seen(StandIn):
        def decode(self, data):
            sizes.append(len(data))
            return super().decode(data)

    sizes = []
    monkeypatch.setitem(httpx._decoders.SUPPORTED_DECODERS, "br", Seen)
    kyora, _ = client(lambda r, i: answer("br", flipped(DATA * 20), size=1 << 22))
    assert await read(kyora, way) == DATA * 20
    assert max(sizes) <= PIECE


@pytest.mark.parametrize("way", ["object", "decoded", "as it is"])
@pytest.mark.parametrize("passes", ["while it is decoded", "in another task's turn"])
async def test_nothing_is_handed_out_after_the_deadline(monkeypatch, way, passes):
    now = 0

    class Late(StandIn):
        def decode(self, data):
            nonlocal now
            now += passes == "while it is decoded" and way != "as it is"
            return super().decode(data)

    async def other():
        nonlocal now
        now = 2

    monkeypatch.setitem(httpx._decoders.SUPPORTED_DECODERS, "br", Late)
    monkeypatch.setattr("kyora._encoded.time", SimpleNamespace(time=lambda: now))
    headers = [(b"content-encoding", b"br")]
    if way == "object":
        turn = asyncio.ensure_future(other()) if passes == "in another task's turn" else None
        with pytest.raises(TimeoutError):
            await decoded_whole(headers, bytes(2 * PIECE), 2)
    else:
        source = InOneChunk(bytes(3 * PIECE))
        stream = Decoded(source, headers, "getObject", 2) if way == "decoded" else Pieces(source, "getObject", 2)
        assert await stream.read()
        turn = asyncio.ensure_future(other()) if passes == "in another task's turn" or way == "as it is" else None
        with pytest.raises(Failed) as caught:
            await stream.read()
        assert caught.value.data["code"] == "timeout"
        assert source.closed
    assert turn is None or turn.done()


@pytest.mark.parametrize("way", ["stream", "call"])
@pytest.mark.parametrize("held", [False, True], ids=["idle loop", "held loop"])
async def test_a_slow_reader_gets_nothing_more_of_a_chunk_after_the_deadline(client, monkeypatch, way, held):
    monkeypatch.setattr("kyora._encoded.PIECE", 100)
    kyora, _ = client(lambda r, i: answer("br", flipped(DATA)))
    if way == "stream":
        chunks = await kyora.storage.objects.get_stream("b", "k", timeout=2)
    else:
        chunks = (await kyora.call("getObject", path=OBJECT, timeout=2)).aiter_bytes()
    assert await anext(chunks)
    time.sleep(2.1) if held else await asyncio.sleep(2.1)
    with pytest.raises(KyoraError) as caught:
        await anext(chunks)
    assert caught.value.code == "timeout"


async def test_the_deadline_holds_while_an_object_is_decoded(client, monkeypatch):
    class Slow(StandIn):
        def decode(self, data):
            time.sleep(0.1)
            return super().decode(data)

    monkeypatch.setitem(httpx._decoders.SUPPORTED_DECODERS, "br", Slow)
    kyora, _ = client(lambda r, i: answer("br", flipped(DATA)))
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.objects.get("b", "k", timeout=0.3)
    assert caught.value.code == "timeout"


@pytest.mark.parametrize("name", ["identity", "gzip", "module", "several", "several, the other way round"])
def test_a_stream_begun_on_one_loop_is_read_on_by_another(serve, name):
    go = asyncio.Event()
    encoding, stored = READABLE[name]
    fake = serve(lambda r, i: answer(encoding, stored, go))
    kyora = AsyncKyora(token="kyora_test", base_url=fake.url)

    async def begin():
        stream = await kyora.storage.objects.get_stream("b", "k")
        return stream, await anext(stream)

    async def rest():
        read = b"".join([chunk async for chunk in stream])
        await kyora.aclose()
        return read

    stream, begun = asyncio.run(begin())
    assert len(begun) < len(DATA)
    fake.loop.call_soon_threadsafe(go.set)
    assert begun + asyncio.run(rest()) == DATA


@pytest.mark.parametrize("name", ["identity", "gzip", "deflate", "bare deflate", "module", "several"])
async def test_a_stream_decodes_each_piece_as_it_comes(either, name):
    go = asyncio.Event()
    encoding, stored = READABLE[name]
    kyora, _ = either(lambda r, i: answer(encoding, stored, go))
    async with await kyora.storage.objects.get_stream("b", "k") as stream:
        begun = await asyncio.wait_for(anext(stream), 10)
        assert begun and DATA.startswith(begun)
        go.set()
        assert begun + b"".join([chunk async for chunk in stream]) == DATA


@pytest.mark.parametrize("name", ["identity", "deflate", "module", "several"])
async def test_the_deadline_holds_while_an_encoded_stream_is_read(client, name):
    encoding, stored = READABLE[name]
    kyora, _ = client(lambda r, i: answer(encoding, stored, asyncio.Event()))
    with pytest.raises(KyoraError) as caught:
        async with await kyora.storage.objects.get_stream("b", "k", timeout=0.2) as stream:
            [chunk async for chunk in stream]
    assert caught.value.code == "timeout"


@pytest.mark.parametrize("name", ["identity", "deflate", "module", "several"])
async def test_a_forgotten_encoded_stream_is_let_go(client, name):
    encoding, stored = READABLE[name]
    sent = answer(encoding, stored, asyncio.Event())
    kyora, _ = client(lambda r, i: sent)
    stream = await kyora.storage.objects.get_stream("b", "k")
    assert await anext(stream)
    del stream
    for _ in range(100):
        if sent.stream.closed:
            break
        await asyncio.sleep(0.02)
    assert sent.stream.closed


async def test_a_stream_that_cannot_be_decoded_is_let_go_at_once(client):
    sent = answer("gzip", b"no such data" * 1000, asyncio.Event())
    kyora, _ = client(lambda r, i: sent)
    stream = await kyora.storage.objects.get_stream("b", "k")
    with pytest.raises(KyoraError, match="the answer broke off"):
        await anext(stream)
    for _ in range(100):
        if sent.stream.closed:
            break
        await asyncio.sleep(0.02)
    assert sent.stream.closed


async def test_the_loop_goes_on_looking_after_other_generators(client):
    hooks = sys.get_asyncgen_hooks()
    kyora, _ = client(lambda r, i: answer(*READABLE["module"]))
    assert await read(kyora, "stream") == DATA
    assert sys.get_asyncgen_hooks() == hooks


async def test_json_that_was_deflated_unasked_is_read(either):
    body = zlib.compress(httpx.Response(200, json=sandbox("sb_1")).content)
    kyora, _ = either(lambda r, i: answer("deflate", body))
    assert (await kyora.sandboxes.get("sb_1")).id == "sb_1"
