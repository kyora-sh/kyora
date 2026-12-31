import asyncio
import base64
import gzip
import inspect
import io
import itertools
import json as jsonlib
import tarfile
import threading
import time
from contextlib import AsyncExitStack, asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest
from fakes import ID, InMemory, Lines, SlowClose, error, json, late, ndjson, released, sandbox

from kyora import (
    DEFAULT_TIMEOUTS,
    AsyncKyora,
    ByteOffsets,
    ExecDetachedError,
    Kyora,
    KyoraError,
    NotFoundError,
    Retry,
    UnavailableError,
    _engine,
    _native,
)

pytestmark = pytest.mark.anyio


@asynccontextmanager
async def connected(kind, base_url, **options):
    async with AsyncExitStack() as stack:
        client = kind(token="kyora_test", base_url=base_url, retry=Retry(max_attempts=1), **options)
        if isinstance(client, Kyora):
            stack.enter_context(client)
        else:
            await stack.enter_async_context(client)
        yield client


@asynccontextmanager
async def over_a_server(kind, serve):
    answers = []
    fake = serve(lambda r, i: answers.pop(0))
    async with connected(kind, fake.url) as client:
        yield client, answers, fake.requests


@asynccontextmanager
async def over_memory(kind, serve):
    answers = []
    transport = InMemory(lambda r, i: answers.pop(0))
    async with httpx.AsyncClient(transport=transport) as http:
        async with connected(kind, "https://kyora.test", http_client=http) as client:
            yield client, answers, transport.requests
    transport.check()


@pytest.fixture(params=[AsyncKyora, Kyora])
async def sdk(request, serve):
    async with over_a_server(request.param, serve) as made:
        yield made


@pytest.fixture(params=[AsyncKyora, Kyora])
async def sdk_in_memory(request, serve):
    async with over_memory(request.param, serve) as made:
        yield made


@pytest.fixture(params=list(itertools.product([over_a_server, over_memory], [AsyncKyora, Kyora])))
async def sdk_either(request, serve):
    over, kind = request.param
    async with over(kind, serve) as made:
        yield made


async def result(value):
    return await value if inspect.isawaitable(value) else value


async def test_default_timers(sdk, monkeypatch):
    client, answers, _ = sdk
    given, calls = [], []

    class Session:
        """the native session, with what it is given written down"""

        def __init__(self, config, roots):
            given.append(jsonlib.loads(config))
            self.session = _native.Session(config, roots)

        def start(self, method, args, *rest):
            calls.append((method, jsonlib.loads(args)))
            return self.session.start(method, args, *rest)

        def __getattr__(self, name):
            return getattr(self.session, name)

    monkeypatch.setattr(_engine, "_native", SimpleNamespace(**{**vars(_native), "Session": Session}))

    async def timeout(call, *answer):
        answers.extend(answer)
        await result(call())
        return calls[-1][1]["timeoutMs"]

    running = json(200, sandbox("sb_a"))
    assert await timeout(lambda: client.sandboxes.get("sb_a"), running) == 30_000
    assert given[0]["timeoutMs"] == 30_000
    ms = {name: value and value * 1000 for name, value in DEFAULT_TIMEOUTS.items()}
    limits = given[0]["limits"]
    assert (limits["execStartMs"], limits["execAttachMs"]) == (ms["exec_start"], ms["exec_attach"]) == (120_000, 30_000)
    assert (limits["errorBodyMs"], limits["singleUpload"]) == (30_000, 64 * 1024 * 1024)
    assert await timeout(lambda: client.sandboxes.create(), running) == ms["create"] == 120_000
    waiting = await timeout(lambda: client.sandboxes.create({"wait": 12}), running)
    assert waiting == 12_000 + ms["queue_grace"] == 72_000
    assert await timeout(lambda: client.sandboxes.wait_until_running("sb_a"), running) == ms["poll"] == 3_600_000
    pushed = json(200, {"bytes": 1, "entries": 1, "durationMs": 1})
    assert await timeout(lambda: client.files.upload_tar("sb_a", b"x"), pushed) is ms["stream"] is None
    assert await timeout(lambda: client.storage.objects.get("b", "k"), httpx.Response(200, content=b"ok")) is None
    ended = [{"type": "exit", "code": 0}]
    assert await timeout(lambda: client.exec.run("sb_a", {"cmd": ["cat"], "stdin": "x" * 17}), ndjson(ended)) is None
    assert calls[-1][1]["run"]["stdin"] == 17
    assert await timeout(lambda: client.exec.attach("sb_a", ID), ndjson(ended)) is None
    assert calls[-1][1]["idleMs"] == ms["exec_idle"] == 60_000
    assert calls[-1][1]["reattachWindowMs"] == ms["reattach_window"] == 120_000


async def test_stalled_exec_error_body_uses_remaining_header_time(sdk, monkeypatch):
    client, answers, requests = sdk
    from kyora import _exec

    monkeypatch.setattr(_exec, "START_TIMEOUT", 0.5)
    answers.append(httpx.Response(500, stream=Lines(["{"], hang=True, broken=False)))
    with pytest.raises(KyoraError) as caught:
        await result(client.exec.run("sb_a", {"cmd": ["cat"]}, timeout=10))
    assert (caught.value.code, caught.value.operation) == ("timeout", "execCommand")
    assert "error body" in str(caught.value)
    assert len(requests) == 1


async def test_headers_are_case_insensitive(sdk):
    client, answers, requests = sdk
    answers.append(json(200, {"key": "k", "size": 1, "etag": "e"}))
    headers = {"Content-Type": "text/html", "Authorization": "ignored", "User-Agent": "example"}
    await result(client.storage.objects.put("b", "k", b"x", headers=headers))
    sent = requests[0].headers
    assert sent.get_list("content-type") == ["application/octet-stream"]
    assert sent.get_list("authorization") == ["Bearer kyora_test"]
    assert sent.get_list("user-agent") == ["example"]


async def test_empty_retry_inherits_attempt_limit(sdk):
    client, answers, requests = sdk
    answers.append(error(503, "waking"))
    with pytest.raises(KyoraError):
        await result(client.me(retry=Retry()))
    assert len(requests) == 1


async def test_redirect_closes_unread_body_and_omits_location(sdk_either):
    client, answers, requests = sdk_either
    body = Lines([], hang=True, broken=False)
    answers.append(httpx.Response(307, headers={"location": "/private?token=sample%2Btoken"}, stream=body))
    with pytest.raises(UnavailableError) as caught:
        await result(client.me())
    assert (caught.value.code, caught.value.status) == ("bad_response", 307)
    assert "/private" not in str(caught.value)
    assert await released(body) and len(requests) == 1


async def test_url_with_an_empty_path_keeps_the_slash(sdk):
    client, answers, _ = sdk
    answers.append(json(200, {"loginUrl": "https://example.test"}))
    login = await result(client.ports.login("sb_a", "web"))
    assert str(login.login_url) == "https://example.test/"


async def test_exec_output_that_is_no_text_arrives_byte_for_byte(sdk):
    client, answers, _ = sdk
    binary = bytes(range(256))
    unreadable = ['{"type":"stdout","data":"a\\ud83d"}\n', "no JSON\n"]
    output = {"type": "stdout", "b64": base64.b64encode(binary).decode()}
    answers.append(ndjson([*unreadable, output, *unreadable, {"type": "exit", "code": 0, "bytes": {"stdout": 256}}]))
    chunks = []
    run = await result(client.exec.run("sb_a", {"cmd": ["cat"]}, on_output=lambda _, data: chunks.append(data)))
    assert (run.exit_code, run.stdout, b"".join(chunks)) == (0, binary, binary)
    assert not run.truncated.stdout


async def test_stream_lost_redacts_token(sdk_in_memory):
    client, answers, _ = sdk_in_memory

    class Broken(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{"type":"started"}\n'
            raise httpx.ReadError("reset kyora_test")

    answers.append(httpx.Response(200, stream=Broken()))
    with pytest.raises(KyoraError) as caught:
        await result(client.exec.run("sb_a", {"cmd": ["cat"]}))
    assert caught.value.code == "stream_lost"
    assert "kyora_test" not in str(caught.value)
    assert "reset [token]" in str(caught.value)


async def test_deep_json(sdk):
    client, answers, _ = sdk
    deep = "[" * 10000 + "]" * 10000
    for status, code in [(200, "bad_response"), (400, "http_400")]:
        answers.append(httpx.Response(status, text=deep))
        with pytest.raises(KyoraError) as caught:
            await result(client.me())
        assert (caught.value.status, caught.value.code) == (status, code)
    answers.append(ndjson([deep + "\n", {"type": "exit", "code": 0}]))
    assert (await result(client.exec.run("sb_a", {"cmd": ["cat"]}))).exit_code == 0


async def test_oversized_retry_delay_falls_back_to_header(sdk):
    client, answers, _ = sdk
    answers.append(error(429, "rate_limited", {"retryAfterMs": 10**400}, {"Retry-After": "2"}))
    with pytest.raises(KyoraError) as caught:
        await result(client.me())
    assert caught.value.retry_after == 2


async def test_infinite_tar_time_is_a_bad_response(sdk):
    client, answers, _ = sdk
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w", format=tarfile.PAX_FORMAT) as tar:
        info = tarfile.TarInfo("file")
        info.pax_headers = {"mtime": "inf"}
        tar.addfile(info)
    answers.append(httpx.Response(200, content=data.getvalue()))
    with pytest.raises(KyoraError) as caught:
        await result(client.files.download("sb_a", ["file"]))
    assert (caught.value.code, caught.value.status) == ("bad_response", 200)


async def test_unanswered_exec_start_recovers_by_key(sdk, monkeypatch):
    from fakes import hang

    from kyora import _exec

    client, answers, requests = sdk
    monkeypatch.setattr(_exec, "START_TIMEOUT", 0.5)
    answers.extend([hang(), ndjson([{"type": "exit", "code": 0}])])
    run = await result(client.exec.run("sb_a", {"cmd": ["true"], "key": "run-1"}))
    assert run.exit_code == 0
    assert [r.json["key"] for r in requests] == ["run-1", "run-1"]


async def test_whitespace_ticket_never_reaches_callbacks_or_cleanup(sdk):
    from test_retry import ticket

    client, answers, requests = sdk
    answers.append(json(202, ticket(" \t ")))
    events = []
    with pytest.raises(KyoraError) as caught:
        await result(client.sandboxes.create({"wait": 60}, on_queued=events.append, on_replayed=events.append))
    assert (caught.value.code, caught.value.status, caught.value.operation) == ("bad_response", 202, "createSandbox")
    assert events == []
    assert [r.method for r in requests] == ["POST"]


async def test_202_starting_sandbox_is_valid_only_on_create(sdk):
    client, answers, _ = sdk
    starting = sandbox("sb_a", status="starting")
    answers.extend([json(202, starting), json(202, starting)])
    assert (await result(client.sandboxes.create())).id == "sb_a"
    with pytest.raises(KyoraError) as caught:
        await result(client.sandboxes.ticket("q_1"))
    assert (caught.value.code, caught.value.status, caught.value.operation) == ("bad_response", 202, "getQueueTicket")


@pytest.mark.parametrize("owned", [True, False])
async def test_nonretryable_gateway_poll_cancels_only_owned_ticket(sdk, owned):
    from test_retry import ticket

    client, answers, requests = sdk
    answers.extend([json(202, ticket("q_1")), error(502, "bad_reply"), json(204)])
    with pytest.raises(KyoraError) as caught:
        await result(client.sandboxes.create({"wait": 60}, idempotency_key=None if owned else "shared"))
    assert (caught.value.code, caught.value.status, caught.value.retryable) == ("bad_reply", 502, False)
    assert [r.method for r in requests] == (["POST", "GET", "DELETE"] if owned else ["POST", "GET"])
    assert requests[-1].url.path == "/v1/queue/q_1"


@pytest.mark.parametrize("bounds", [{"timeout": 3}, {"retry": Retry(max_retry_after=1)}])
async def test_queue_retry_after_over_budget_preserves_the_error(sdk, bounds):
    from test_retry import ticket

    client, answers, requests = sdk
    answers.extend([json(202, ticket("q_1")), error(503, "do_reset", {"retryAfterMs": 5000}), json(204)])
    with pytest.raises(KyoraError) as caught:
        await result(client.sandboxes.create({"wait": 60}, **bounds))
    assert (caught.value.code, caught.value.retry_after) == ("do_reset", 5)
    assert [r.method for r in requests] == ["POST", "GET", "DELETE"]


@pytest.mark.parametrize("kind", ["query", "future"])
async def test_response_injection_uses_known_type_and_accepts_unknown_types(sdk, kind):
    from test_secrets import BINDING, SECRET

    client, answers, _ = sdk

    injection = {"type": kind, "name": "token", "username": "extra", "template": "extra"}
    answers.append(json(200, {**SECRET, "bindings": [{**BINDING, "injection": injection}]}))
    parsed = (await result(client.secrets.get("sec_1"))).bindings[0].injection
    assert parsed.type == kind
    if kind == "query":
        assert parsed.model_dump() == {"type": "query", "name": "token"}


async def test_default_reattach_window(sdk, monkeypatch):
    from kyora import _exec

    client, answers, requests = sdk
    assert _exec.DEFAULT_WINDOW == DEFAULT_TIMEOUTS["reattach_window"] == 120
    monkeypatch.setattr(_exec, "DEFAULT_WINDOW", 0.4)
    monkeypatch.setattr(_exec, "BASE_DELAY", 200.0)
    answers.append(ndjson([{"type": "started", "resumable": True, "id": ID}]))
    begun = time.monotonic()
    with pytest.raises(KyoraError, match="could not reattach within 0.4 s") as caught:
        await result(client.exec.run("sb_a", {"cmd": ["true"]}))
    assert caught.value.code == "stream_lost"
    assert 0.4 <= time.monotonic() - begun < 5
    assert len(requests) == 1


async def test_download_decoding_failure_is_a_network_error(sdk):
    client, answers, requests = sdk
    answers.append(httpx.Response(200, headers={"content-encoding": "gzip"}, stream=Lines(["not gzip"], False, False)))
    stream = await result(client.storage.objects.get_stream("b", "k"))
    with pytest.raises(KyoraError) as caught:
        if isinstance(client, Kyora):
            next(stream)
        else:
            await anext(stream)
    assert (caught.value.code, caught.value.operation) == ("network_error", "getObject")
    assert len(requests) == 1


class AfterRead(Lines):
    """goes on after a chunk only once `read` is set"""

    def __init__(self, *args):
        super().__init__(*args)
        self.read = threading.Event()

    async def __aiter__(self):
        async for chunk in super().__aiter__():
            yield chunk
            while not self.read.is_set():
                await asyncio.sleep(0.01)


@pytest.mark.parametrize("pause", ["before", "between", "disconnect", "slow clock"])
async def test_paused_download_keeps_first_failure(sdk_either, pause, monkeypatch):
    client, answers, requests = sdk_either
    cut = pause == "disconnect"
    body = (AfterRead if pause == "between" else Lines)(["a"] if cut else ["a", "b"], not cut, cut)
    answers.append(httpx.Response(200, stream=body))
    if pause == "slow clock":
        now = time.time()
        monkeypatch.setattr(time, "time", lambda: now)
    if pause in ("before", "slow clock"):
        stream = await result(client.storage.objects.get_stream("b", "k", timeout=1))
    else:
        stream = await result(client.files.download_tar("sb_a", ["a"], deadline=time.time() + 1))
        assert (next(stream) if isinstance(client, Kyora) else await anext(stream)) == b"a"
        if pause == "between":
            body.read.set()
    await asyncio.sleep(1.6)
    assert await released(body)
    with pytest.raises(KyoraError) as caught:
        if isinstance(client, Kyora):
            next(stream)
        else:
            await anext(stream)
    assert caught.value.code == ("network_error" if pause == "disconnect" else "timeout")
    assert caught.value.operation == ("getObject" if pause in ("before", "slow clock") else "pullFiles")
    assert len(requests) == 1


@pytest.mark.parametrize(
    "headers, body",
    [({}, b"a"), ({"content-encoding": "gzip"}, gzip.compress(b"a"))],
    ids=["plain", "gzip"],
)
async def test_a_download_that_came_in_time_ends_also_after_its_deadline(sdk_either, headers, body):
    client, answers, _ = sdk_either
    answers.append(httpx.Response(200, headers=headers, stream=httpx.ByteStream(body)))
    stream = await result(client.storage.objects.get_stream("b", "k", timeout=2))
    if isinstance(client, Kyora):
        assert next(stream) == b"a"
        time.sleep(2.6)
        assert list(stream) == []
    else:
        assert await anext(stream) == b"a"
        await asyncio.sleep(2.6)
        assert [chunk async for chunk in stream] == []


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
async def test_a_response_that_is_closed_under_a_read_is_an_error_of_httpx(client, bound):
    kyora, _ = client(lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=True, broken=False)))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, **bound)
    reader = asyncio.create_task(response.aread())
    await asyncio.sleep(0.05)
    await response.aclose()
    with pytest.raises(httpx.ReadError):
        await reader


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
async def test_a_client_that_is_closed_under_a_read_of_a_response_is_an_error_of_httpx(client, bound):
    kyora, _ = client(lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=True, broken=False)))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, **bound)
    reader = asyncio.create_task(response.aread())
    await asyncio.sleep(0.05)
    await kyora.aclose()
    with pytest.raises(httpx.ReadError):
        await reader


async def test_a_response_that_is_closed_after_its_deadline_is_a_timeout(either):
    """also if the loop was held up, so that the timer has not run yet"""
    kyora, _ = either(lambda r, i: httpx.Response(200, stream=Lines(["a"], hang=True, broken=False)))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"}, timeout=20)
    reader = asyncio.create_task(response.aread())
    await asyncio.sleep(0.05)
    response.stream.until = time.time()
    await response.aclose()
    with pytest.raises(KyoraError) as caught:
        await reader
    assert caught.value.code == "timeout"


async def test_cancelling_a_paused_reader_closes_the_download(either):
    body = Lines(["a"], hang=True, broken=False)
    kyora, _ = either(lambda r, i: httpx.Response(200, stream=body))
    paused = asyncio.Event()

    async def consume():
        async with await kyora.storage.objects.get_stream("b", "k", timeout=30) as stream:
            assert await anext(stream) == b"a"
            paused.set()
            await asyncio.Event().wait()

    reader = asyncio.create_task(consume())
    await asyncio.wait_for(paused.wait(), 10)
    reader.cancel()
    with pytest.raises(asyncio.CancelledError):
        await reader
    assert await released(body)


async def test_a_cancelled_read_of_a_response_closes_it_over_the_sdks_own_client(client):
    """also without a deadline, and while the response is held"""
    body = Lines(["a"], hang=True, broken=False)
    kyora, _ = client(lambda r, i: httpx.Response(200, stream=body))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    reader = asyncio.create_task(response.aread())
    await asyncio.sleep(0.05)
    reader.cancel()
    with pytest.raises(asyncio.CancelledError):
        await reader
    assert await released(body)
    await response.aclose()


async def test_closing_the_client_waits_for_the_cleanups_that_a_cleanup_starts(in_memory):
    kyora, _ = in_memory(lambda r, i: json(200, {}))
    finished = []

    async def cleanup(more):
        await asyncio.sleep(0.1)
        if more:
            kyora.transport.cleanup(cleanup(more - 1))
        finished.append(more)

    kyora.transport.cleanup(cleanup(2))
    await kyora.aclose()
    assert finished == [2, 1, 0]


async def test_closing_the_client_lets_a_cleanup_that_ran_out_of_time_finish(in_memory, monkeypatch):
    from kyora import _http

    monkeypatch.setattr(_http, "CLEANUP_TIMEOUT", 0.2)
    monkeypatch.setattr(_http, "SETTLE", 5.0)
    kyora, _ = in_memory(lambda r, i: json(200, {}))
    finished = []

    async def cleanup():
        try:
            await asyncio.Event().wait()
        finally:
            await asyncio.sleep(0.3)
            finished.append(True)

    kyora.transport.cleanup(cleanup())
    await asyncio.sleep(0.1)
    await kyora.aclose()
    assert finished == [True]


async def test_closing_the_client_waits_until_an_answer_that_comes_late_is_closed(in_memory):
    body = SlowClose([], hang=False, broken=False)
    asked = asyncio.Event()

    async def handler(r, i):
        asked.set()
        return await late(body)

    kyora, _ = in_memory(handler)
    call = asyncio.create_task(kyora.sandboxes.get("sb_1"))
    await asked.wait()
    call.cancel()
    with pytest.raises(asyncio.CancelledError):
        await call
    await kyora.aclose()
    assert body.closed


async def test_slow_close_does_not_replace_an_earlier_disconnect(sdk_in_memory):
    class SlowClose(Lines):
        async def aclose(self):
            await asyncio.sleep(1.5)
            await super().aclose()

    client, answers, _ = sdk_in_memory
    answers.append(httpx.Response(200, stream=SlowClose([], hang=False, broken=True)))
    stream = await result(client.storage.objects.get_stream("b", "k", timeout=1))
    with pytest.raises(KyoraError) as caught:
        if isinstance(client, Kyora):
            next(stream)
        else:
            await anext(stream)
    assert caught.value.code == "network_error"


async def test_non_boolean_force_is_a_caller_error(sdk):
    client, _, requests = sdk
    with pytest.raises(TypeError, match="force must be a boolean"):
        await result(client.storage.buckets.delete("site", force="false"))
    assert not requests


def interrupted_exec():
    return ndjson(
        [
            {"type": "started", "resumable": True, "id": ID},
            {"type": "stdout", "data": "hi"},
            {"type": "stderr", "data": "!"},
        ],
        broken=True,
    )


async def test_stalled_rejoin_reuses_generated_key(sdk_either, monkeypatch):
    from kyora import _exec, _http

    client, answers, requests = sdk_either
    monkeypatch.setattr(_exec, "BASE_DELAY", 0.001)
    monkeypatch.setattr(_http, "ERROR_BODY_TIMEOUT", 0.03)
    body = Lines(["{"], hang=True, broken=False)
    answers.extend([ndjson([]), httpx.Response(503, stream=body), ndjson([{"type": "exit", "code": 0}])])
    run = await result(client.exec.run("sb_a", {"cmd": ["true"]}, reattach_window=1))
    assert run.exit_code == 0 and run.key.startswith("sdk-")
    assert [r.json["key"] for r in requests] == [run.key] * 3
    assert await released(body)


async def test_stalled_rejoin_window_expiry_keeps_generated_key(sdk, monkeypatch):
    from kyora import _exec

    client, answers, requests = sdk
    monkeypatch.setattr(_exec, "BASE_DELAY", 0.001)
    answers.extend([ndjson([]), httpx.Response(503, stream=Lines(["{"], hang=True, broken=False))])
    with pytest.raises(ExecDetachedError) as caught:
        await result(client.exec.run("sb_a", {"cmd": ["true"]}, reattach_window=0.5))
    failure = caught.value
    assert (failure.code, failure.exec_id, failure.offsets) == ("stream_lost", None, ByteOffsets())
    assert failure.key == requests[0].json["key"] == requests[1].json["key"]


@pytest.mark.parametrize("stalled", [True, False], ids=["stalled", "cut"])
async def test_damaged_reattach_error_resumes_at_same_offsets(sdk_either, monkeypatch, stalled):
    from kyora import _exec, _http

    client, answers, requests = sdk_either
    monkeypatch.setattr(_exec, "BASE_DELAY", 0.001)
    monkeypatch.setattr(_http, "ERROR_BODY_TIMEOUT", 0.03)
    body = Lines(["{"], hang=stalled, broken=not stalled)
    answers.extend(
        [
            interrupted_exec(),
            httpx.Response(503 if stalled else 404, stream=body),
            ndjson([{"type": "attached", "id": ID}, {"type": "stdout", "data": "!"}, {"type": "exit", "code": 0}]),
        ]
    )
    run = await result(client.exec.run("sb_a", {"cmd": ["true"]}))
    assert (run.exit_code, run.stdout, run.stderr) == (0, b"hi!", b"!")
    assert run.key == requests[0].json["key"]
    assert [r.method for r in requests] == ["POST", "GET", "GET"]
    assert [r.url.params["from"] for r in requests[1:]] == ["2,1", "2,1"]
    assert await released(body)


@pytest.mark.parametrize("bound, code", [("reattach_window", "stream_lost"), ("timeout", "timeout")])
async def test_reattach_stall_preserves_position_at_expiry(sdk, monkeypatch, bound, code):
    from kyora import _exec

    client, answers, requests = sdk
    monkeypatch.setattr(_exec, "BASE_DELAY", 0.001)
    answers.extend([interrupted_exec(), httpx.Response(503, stream=Lines(["{"], hang=True, broken=False))])
    with pytest.raises(ExecDetachedError) as caught:
        await result(client.exec.run("sb_a", {"cmd": ["true"]}, **{bound: 0.5}))
    failure = caught.value
    assert (failure.code, failure.exec_id, failure.key) == (code, ID, requests[0].json["key"])
    assert failure.offsets == ByteOffsets(2, 1)
    assert [r.method for r in requests] == ["POST", "GET"]


@pytest.mark.parametrize("code", ["exec_not_found", "exec_error"])
async def test_terminal_exec_error_keeps_position(sdk, monkeypatch, code):
    from kyora import _exec

    client, answers, requests = sdk
    monkeypatch.setattr(_exec, "BASE_DELAY", 0.001)
    answers.append(interrupted_exec())
    if code == "exec_not_found":
        answers.append(error(404, code))
    else:
        answers.append(ndjson([{"type": "error", "message": "failed"}]))
    with pytest.raises(ExecDetachedError) as caught:
        await result(client.exec.run("sb_a", {"cmd": ["true"]}))
    failure = caught.value
    assert (failure.code, failure.exec_id, failure.key) == (code, ID, requests[0].json["key"])
    assert failure.status == (404 if code == "exec_not_found" else 0)
    assert isinstance(failure, NotFoundError if code == "exec_not_found" else UnavailableError)
    assert failure.offsets == ByteOffsets(2, 1)
    assert len(requests) == 2


async def test_attach_not_found_is_catchable_with_position(sdk):
    client, answers, _ = sdk
    answers.append(error(404, "exec_not_found"))
    with pytest.raises(NotFoundError) as caught:
        await result(client.exec.attach("sb_a", ID, from_=ByteOffsets(2, 1)))
    failure = caught.value
    assert isinstance(failure, ExecDetachedError)
    assert (failure.exec_id, failure.key, failure.offsets) == (ID, None, ByteOffsets(2, 1))


async def test_exec_error_after_output_keeps_offsets_without_id(sdk):
    client, answers, requests = sdk
    answers.append(ndjson([{"type": "stdout", "data": "hi"}, {"type": "error", "message": "failed"}]))
    with pytest.raises(ExecDetachedError) as caught:
        await result(client.exec.run("sb_a", {"cmd": ["true"]}))
    failure = caught.value
    assert (failure.code, failure.exec_id, failure.key) == ("exec_error", None, requests[0].json["key"])
    assert failure.offsets == ByteOffsets(2, 0)


async def test_exit_ignores_non_object_byte_totals(sdk):
    client, answers, _ = sdk
    answers.append(ndjson([{"type": "stdout", "data": "ok"}, {"type": "exit", "code": 0, "bytes": [1]}]))
    run = await result(client.exec.run("sb_a", {"cmd": ["true"]}))
    assert (run.exit_code, run.stdout, run.truncated.stdout) == (0, b"ok", False)
