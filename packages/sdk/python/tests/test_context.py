import contextvars

import pytest
from fakes import ID, json, ndjson, sandbox

from kyora import AsyncKyora, Kyora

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
