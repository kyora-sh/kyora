"""What the server sees of an exec stream that nobody reads to its end."""

import asyncio
import gc
import subprocess
import sys
import time

import httpx
import pytest
from fakes import ID, Lines, json, released

from kyora import AsyncKyora, Kyora

pytestmark = pytest.mark.anyio

PROGRAM = """
import asyncio, signal, sys, time
import httpx
from kyora import AsyncKyora, Kyora

url, kind, how, *flags = sys.argv[1:]
own = {"http_client": httpx.AsyncClient(timeout=None)} if "own" in flags else {}
options = {"cancel_on_cancel": False} if "keep" in flags else {}
command = ("sb_1", {"cmd": ["x"]})

def end():
    if how == "exit":
        sys.exit(0)
    if how == "raise":
        raise ValueError("boom")
    if how == "interrupt":
        signal.raise_signal(signal.SIGINT)

async def main():
    global kyora, stream
    kyora = AsyncKyora(token="kyora_test", base_url=url, **own)
    stream = kyora.exec.stream(*command, **options)
    await anext(stream)
    if how == "close":
        await kyora.aclose()
        print("closed", flush=True)
        await asyncio.sleep(0.5)
    end()
    if how == "interrupt":
        await asyncio.sleep(9)

def blocking():
    global kyora, stream
    kyora = Kyora(token="kyora_test", base_url=url, **own)
    stream = kyora.exec.stream(*command, **options)
    next(stream)
    if how == "close":
        kyora.close()
    end()
    if how == "interrupt":
        time.sleep(9)

if kind == "Kyora":
    blocking()
elif how == "loop":
    asyncio.new_event_loop().run_until_complete(main())
else:
    asyncio.run(main())
"""


class Commands:
    """a server whose commands print a line and never end"""

    def __init__(self):
        self.streams = []
        self.cancels = []

    def __call__(self, r, i):
        if r.url.path.endswith("/cancel"):
            self.cancels.append(r.url.path)
            return json(200, {"cancelled": True, "running": False})
        frames = [{"type": "started", "id": ID, "resumable": True}, {"type": "stdout", "data": "x"}]
        self.streams.append(Lines(frames, hang=True, broken=False))
        return httpx.Response(200, headers={"x-kyora-keepalive-ms": "60000"}, stream=self.streams[-1])


async def run(url, kind, how, *flags):
    command = [sys.executable, "-c", PROGRAM, url, kind, how, *flags]
    return await asyncio.to_thread(subprocess.run, command, capture_output=True, text=True, timeout=30)


async def first(stream):
    return next(stream) if hasattr(stream, "__next__") else await anext(stream)


@pytest.fixture(params=[AsyncKyora, Kyora])
async def open_stream(request, serve):
    """a client with a stream that has one chunk read"""
    commands = Commands()
    fake = serve(commands)
    kyora = request.param(token="kyora_test", base_url=fake.url)
    stream = kyora.exec.stream("sb_1", {"cmd": ["x"]})
    assert (await first(stream)).data == b"x"
    yield kyora, stream, commands
    await end(kyora)


async def end(opened):
    """closes a client or a stream"""
    if hasattr(opened, "aclose"):
        await opened.aclose()
    else:
        opened.close()


async def test_a_stream_that_is_forgotten_stays_open_until_its_client_is_closed(open_stream):
    kyora, stream, commands = open_stream
    # its task ends with an error that nobody is there to take
    asyncio.get_running_loop().set_exception_handler(lambda *_: None)
    del stream, open_stream
    gc.collect()
    await asyncio.sleep(0.3)
    assert [body.closed for body in commands.streams] == [False]
    begun = time.monotonic()
    await end(kyora)
    assert time.monotonic() - begun < 2
    assert await released(*commands.streams)
    assert commands.cancels == []


async def test_a_stream_that_is_left_cancels_its_command(open_stream):
    _, stream, commands = open_stream
    await end(stream)
    assert commands.cancels == [f"/v1/sandboxes/sb_1/execs/{ID}/cancel"]
    assert await released(*commands.streams)


@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
async def test_a_stream_nobody_reads_holds_the_server_up(serve, kind):
    sent = 0

    class Endless(Lines):
        async def __aiter__(self):
            nonlocal sent
            yield b'{"type":"started","id":"%s","resumable":true}\n' % ID.encode()
            line = b'{"type":"stdout","data":"%s"}\n' % (b"x" * 16000)
            while True:
                yield line
                sent += 1

    body = Endless([], hang=False, broken=False)
    kyora = kind(
        token="kyora_test",
        base_url=serve(lambda r, i: httpx.Response(200, stream=body) if i == 0 else json(200, {"cancelled": True})).url,
    )
    stream = kyora.exec.stream("sb_1", {"cmd": ["x"]})
    await first(stream)
    until = time.monotonic() + 10
    before = -1
    while sent != before and time.monotonic() < until:
        before = sent
        await asyncio.sleep(0.4)
    assert sent == before and sent * 16000 < 32 * 1024 * 1024
    assert (await first(stream)).data == b"x" * 16000
    await end(stream)
    assert await released(body)
    await end(kyora)


@pytest.mark.parametrize("how", ["return", "exit", "raise", "interrupt"])
async def test_the_end_of_asyncio_run_cancels_the_command(serve, how):
    commands = Commands()
    await run(serve(commands).url, "AsyncKyora", how)
    assert len(commands.cancels) == 1
    assert await released(*commands.streams)


@pytest.mark.parametrize(
    "kind, how, flags, cancels",
    [
        ("AsyncKyora", "return", ["keep"], 0),
        ("AsyncKyora", "loop", [], 0),
        ("AsyncKyora", "close", [], 0),
        ("AsyncKyora", "close", ["own"], 1),
        ("Kyora", "return", [], 0),
        ("Kyora", "exit", [], 0),
        ("Kyora", "raise", [], 0),
        ("Kyora", "interrupt", [], 0),
        ("Kyora", "close", [], 0),
        ("Kyora", "close", ["own"], 1),
    ],
)
async def test_a_program_that_ends_with_a_stream_open(serve, kind, how, flags, cancels):
    commands = Commands()
    begun = time.monotonic()
    ended = await run(serve(commands).url, kind, how, *flags)
    assert time.monotonic() - begun < 9, ended.stderr
    assert "panicked" not in ended.stderr
    assert (ended.returncode == 0) == (how not in ("raise", "interrupt")), ended.stderr
    assert await released(*commands.streams)
    assert len(commands.cancels) == cancels


class Endless(Lines):
    """output that never stops"""

    async def __aiter__(self):
        yield b'{"type":"started","id":"%s","resumable":true}\n' % ID.encode()
        while True:
            yield b'{"type":"stdout","data":"%s"}\n' % (b"x" * 16000)


@pytest.mark.parametrize("kind, limit", [(AsyncKyora, 2), (Kyora, 8)])
async def test_a_client_closes_with_a_full_stream_that_nobody_reads(serve, kind, limit):
    asyncio.get_running_loop().set_exception_handler(lambda *_: None)
    requests = []

    def handler(r, i):
        requests.append(r.url.path)
        return httpx.Response(200, stream=Endless([], hang=False, broken=False))

    kyora = kind(token="kyora_test", base_url=serve(handler).url)
    stream = kyora.exec.stream("sb_1", {"cmd": ["x"]})
    await first(stream)
    await asyncio.sleep(0.5)
    begun = time.monotonic()
    await end(kyora)
    assert time.monotonic() - begun < limit
    assert requests == ["/v1/sandboxes/sb_1/exec"]


async def test_closing_a_client_leaves_a_running_callback_alone(serve):
    begun, go, done = asyncio.Event(), asyncio.Event(), []

    async def on_output(stream, data):
        begun.set()
        await go.wait()
        done.append(data)

    kyora = AsyncKyora(token="kyora_test", base_url=serve(Commands()).url)
    call = asyncio.ensure_future(kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=on_output))
    await begun.wait()
    closing = time.monotonic()
    await kyora.aclose()
    assert time.monotonic() - closing < 2 and not call.done()
    go.set()
    with pytest.raises(RuntimeError, match="the client has been closed"):
        await call
    assert done == [b"x"]
