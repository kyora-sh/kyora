import asyncio
import contextvars

import httpx
import pytest
from fakes import ID, Lines, error, json, ndjson, sandbox

from kyora import AsyncKyora, Kyora, KyoraError, _client

pytestmark = pytest.mark.anyio
REQUEST = contextvars.ContextVar("request", default="none")


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
async def test_a_callback_sees_the_callers_context(serve, kind, bound):
    def handler(r, i):
        if r.url.path.endswith("/exec"):
            frames = [{"type": "started", "id": ID}, {"type": "stdout", "data": "x"}, {"type": "exit", "code": 0}]
            return ndjson(frames)
        return json(200, sandbox("sb_1", status="running" if i > 1 else "starting"))

    kyora = kind(token="kyora_test", base_url=serve(handler).url)
    seen = []
    mine = REQUEST.set("mine")
    try:
        waited = kyora.sandboxes.wait_until_running(
            "sb_1", interval=0.005, on_progress=lambda _: seen.append(("progress", REQUEST.get())), **bound
        )
        if kind is AsyncKyora:
            await waited
        ran = kyora.exec.run(
            "sb_1", {"cmd": ["x"]}, on_output=lambda *_: seen.append(("output", REQUEST.get())), **bound
        )
        if kind is AsyncKyora:
            await ran
    finally:
        REQUEST.reset(mine)
    assert set(seen) == {("progress", "mine"), ("output", "mine")}
    if kind is AsyncKyora:
        await kyora.aclose()
    else:
        kyora.close()


def chunks(seen):
    token = REQUEST.set("the source's")
    try:
        for _ in range(3):
            seen.append(REQUEST.get())
            yield b"x" * 1024
    finally:
        REQUEST.reset(token)
        seen.append("reset")


async def async_chunks(seen, waits=False):
    token = REQUEST.set("the source's")
    try:
        for _ in range(3):
            seen.append(REQUEST.get())
            yield b"x" * 1024
            if waits:
                await asyncio.sleep(3600)
    finally:
        await asyncio.sleep(0.05)
        REQUEST.reset(token)
        seen.append("reset")


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
@pytest.mark.parametrize("source", [chunks, async_chunks])
@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
async def test_a_source_keeps_its_own_context_to_its_end(serve, monkeypatch, kind, source, bound):
    monkeypatch.setattr(_client, "JOINED_BYTES", 1024)
    kyora = kind(
        token="kyora_test", base_url=serve(lambda r, i: json(200, {"bytes": 1, "entries": 1, "durationMs": 1})).url
    )
    seen = []
    uploaded = kyora.files.upload_tar("sb_1", source(seen), **bound)
    if kind is AsyncKyora:
        await uploaded
        await kyora.aclose()
    else:
        kyora.close()
    assert seen == ["the source's"] * 3 + ["reset"]
    assert REQUEST.get() == "none"


@pytest.mark.parametrize("ends", ["cancelled", "at its deadline", "refused"])
async def test_a_source_that_is_left_ends_in_its_own_context(client, monkeypatch, ends):
    monkeypatch.setattr(_client, "JOINED_BYTES", 1024)
    if ends == "refused":
        monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 1500)
    kyora, _ = client(lambda r, i: error(400, "bad_request"))
    seen = []
    bound = {"timeout": 0.5 if ends == "at its deadline" else 20}
    source = async_chunks(seen, waits=ends != "refused")
    upload = asyncio.create_task(kyora.files.upload_tar("sb_1", source, **bound))
    while not seen:
        await asyncio.sleep(0.01)
    if ends == "cancelled":
        await asyncio.sleep(0.05)
        upload.cancel()
    with pytest.raises(asyncio.CancelledError if ends == "cancelled" else KyoraError):
        await upload
    await kyora.aclose()
    assert seen[-1] == "reset"


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
async def test_on_output_keeps_what_it_sets_in_its_context(serve, kind, bound):
    class Slowly(Lines):
        async def __aiter__(self):
            async for line in super().__aiter__():
                yield line
                await asyncio.sleep(0.02)

    frames = [{"type": "started", "id": ID}, *[{"type": "stdout", "data": "x"}] * 3, {"type": "exit", "code": 0}]
    fake = serve(lambda r, i: httpx.Response(200, stream=Slowly(frames, hang=False, broken=False)))
    kyora = kind(token="kyora_test", base_url=fake.url)
    seen = []

    def on_output(*_):
        seen.append(REQUEST.get())
        REQUEST.set(f"set {len(seen)}")

    before = REQUEST.set("the caller's")
    try:
        ran = kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=on_output, **bound)
        if kind is AsyncKyora:
            await ran
            await kyora.aclose()
        else:
            kyora.close()
    finally:
        REQUEST.reset(before)
    assert seen == ["the caller's", "set 1", "set 2"]
