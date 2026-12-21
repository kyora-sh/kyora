import asyncio
import signal
import time
from pathlib import Path

import pytest

from kyora import AsyncKyora, Kyora

pytestmark = pytest.mark.anyio


@pytest.fixture(params=[False, True], ids=["async", "sync"])
def adapter_call(request, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "conformance"))
    import adapter

    def call(method, **options):
        monkeypatch.setattr(Kyora if request.param else AsyncKyora, "health", method)
        request_data = {"op": "call", "method": "health", "args": {}, "options": options}
        return adapter.respond(request_data, request.param)

    return call


@pytest.mark.parametrize("error", [TypeError, ValueError, UnicodeError])
async def test_unexpected_exceptions_escape_the_adapter(adapter_call, error):
    def fail(self):
        raise error("unexpected failure")

    with pytest.raises(error, match="unexpected failure"):
        await adapter_call(fail)


def test_raw_input_overrides_options_without_collapsing_duplicate_keys(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "conformance"))
    import adapter

    opts = {"headers": {"IDEMPOTENCY-KEY": "default", "x-example": "kept"}}
    headers = {"Idempotency-Key": "one", "idempotency-key": "two"}
    params = adapter.arguments("call", {"input": {"headers": headers}}, opts, [], False)
    assert params["headers"] == {"x-example": "kept", **headers}


@pytest.mark.skipif(not hasattr(signal, "setitimer"), reason="blocking cancellation uses POSIX timers")
async def test_immediate_cancellation_enters_the_client(adapter_call):
    called = []

    def stall(self):
        called.append(True)
        if isinstance(self, Kyora):
            time.sleep(1)
        else:
            return asyncio.sleep(1)

    reply = await asyncio.create_task(adapter_call(stall, cancelAfterMs=0))
    assert called == [True]
    assert reply["error"]["code"] == "cancelled"
