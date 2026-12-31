import asyncio
import base64
import json as jsonlib
import math
import re
import sys
import time

import httpx
import pytest
from fakes import ID, error, hang, json, ndjson, released

from kyora import AsyncKyora, ByteOffsets, ExecDetachedError, ExecStream, KyoraError, Output, Retry, _engine

pytestmark = pytest.mark.anyio


def exit(code, **extra):
    return {"type": "exit", "code": code, "signal": None, "durationMs": 12, "timedOut": False, **extra}


def started(**extra):
    return {"type": "started", "id": ID, "resumable": True, **extra}


def attached(running=False):
    return {"type": "attached", "id": ID, "running": running}


@pytest.mark.parametrize(("status", "code"), [(500, "internal"), (404, "exec_key_unknown")])
async def test_final_refusal_stops_exec_even_when_following_the_key(client, status, code):
    def handler(r, i):
        if i == 0 and status == 404:
            return ndjson([])
        if i <= 1:
            return error(status, code, {"retryable": False})
        return ndjson([exit(0)])

    kyora, requests = client(handler)
    with pytest.raises(KyoraError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]})
    assert (caught.value.code, caught.value.retryable) == (code, False)
    assert len(requests) == (2 if status == 404 else 1)


async def test_collects_stdout_and_stderr_as_bytes_text_and_base64_across_split_chunks(client):
    kyora, requests = client(
        lambda r, i: ndjson(
            [
                started(key="k1"),
                '{"type":"stdout","da',
                'ta":"hello "}\n',
                {"type": "ping", "from": "cloud"},
                {"type": "stdout", "b64": base64.b64encode(b"\xff\x00A").decode()},
                {"type": "stderr", "data": "warn\n"},
                exit(3, bytes={"stdout": 9, "stderr": 5}),
            ]
        )
    )
    chunks = []
    result = await kyora.exec.run(
        "sb_1",
        {"cmd": ["sh", "-c", "work"], "key": "k1"},
        on_output=lambda stream, chunk: chunks.append(f"{stream}:{len(chunk)}"),
    )
    assert (result.exit_code, result.signal, result.timed_out, result.duration_ms) == (3, None, False, 12)
    assert result.stdout == b"hello \xff\x00A"
    assert result.stderr == b"warn\n"
    assert (result.truncated.stdout, result.truncated.stderr) == (False, False)
    assert (result.exec_id, result.key) == (ID, "k1")
    assert chunks == ["stdout:6", "stdout:3", "stderr:5"]
    assert requests[0].json == {"cmd": ["sh", "-c", "work"], "key": "k1", "resumable": True}


async def test_a_timeout_and_a_signal_come_through_as_they_are(client):
    kyora, _ = client(lambda r, i: ndjson([started(), exit(None, signal="SIGKILL", timedOut=True)]))
    result = await kyora.exec.run("sb_1", {"cmd": ["sleep", "99"], "timeout_seconds": 1})
    assert (result.exit_code, result.signal, result.timed_out) == (None, "SIGKILL", True)


async def test_every_exec_is_resumable_under_a_fresh_key_unless_it_names_one(client):
    kyora, requests = client(lambda r, i: ndjson([exit(0)]))
    await kyora.exec.run("sb_1", {"cmd": ["true"]})
    await kyora.exec.run("sb_1", {"cmd": ["true"]})
    keys = [r.json["key"] for r in requests]
    assert re.match(r"^sdk-", keys[0])
    assert keys[0] != keys[1]
    assert all(r.json["resumable"] is True for r in requests)


async def test_truncation_past_max_output_bytes_a_gap_or_short_of_the_totals(client):
    kyora, _ = client(
        lambda r, i: ndjson(
            [
                started(),
                {"type": "stdout", "data": "0123456789"},
                {"type": "gap", "stream": "stderr", "from": 0, "to": 4},
                {"type": "stderr", "data": "tail"},
                exit(0, bytes={"stdout": 10, "stderr": 8}),
            ]
        )
    )
    result = await kyora.exec.run("sb_1", {"cmd": ["x"]}, max_output_bytes=4)
    assert (result.stdout, result.stderr) == (b"0123", b"tail")
    assert (result.truncated.stdout, result.truncated.stderr) == (True, True)


async def test_short_of_the_exits_totals_is_truncated(client):
    kyora, _ = client(
        lambda r, i: ndjson([started(), {"type": "stdout", "data": "ab"}, exit(0, bytes={"stdout": 5, "stderr": 0})])
    )
    result = await kyora.exec.run("sb_1", {"cmd": ["x"]})
    assert (result.truncated.stdout, result.truncated.stderr) == (True, False)


async def test_an_error_frame_is_a_kyora_error(client):
    kyora, _ = client(lambda r, i: ndjson([started(), {"type": "error", "message": "the machine went away"}]))
    with pytest.raises(KyoraError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]})
    assert caught.value.code == "exec_error"


async def test_a_refused_exec_is_the_refusal_after_retrying_one_that_never_started(client):
    kyora, requests = client(
        lambda r, i: (
            error(503, "exec_not_started", {"retryable": True, "retryAfterMs": 1})
            if i == 0
            else error(409, "not_running")
        )
    )
    with pytest.raises(KyoraError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "same"})
    assert (caught.value.code, caught.value.status) == ("not_running", 409)
    assert [r.json["key"] for r in requests] == ["same", "same"]


async def test_a_stream_that_breaks_is_reattached_from_the_bytes_already_read(client):
    def handler(r, i):
        if r.method == "POST":
            return ndjson([started(), {"type": "stdout", "data": "abc"}, {"type": "stderr", "data": "e"}], broken=True)
        return ndjson([attached(True), {"type": "stdout", "data": "def"}, exit(0, bytes={"stdout": 6, "stderr": 1})])

    kyora, requests = client(handler)
    result = await kyora.exec.run("sb_1", {"cmd": ["x"]})
    assert (result.stdout, result.stderr) == (b"abcdef", b"e")
    assert (result.truncated.stdout, result.truncated.stderr) == (False, False)
    assert requests[1].method == "GET"
    assert requests[1].url.path == f"/v1/sandboxes/sb_1/execs/{ID}/stream"
    assert requests[1].url.params["from"] == "3,1"


async def test_detached_ends_a_stream_too_and_the_reattach_follows(client):
    kyora, requests = client(
        lambda r, i: (
            ndjson([started(), {"type": "detached", "reason": "deploy"}])
            if r.method == "POST"
            else ndjson([attached(), exit(0)])
        )
    )
    assert (await kyora.exec.run("sb_1", {"cmd": ["x"]})).exit_code == 0
    assert len(requests) == 2


async def test_a_stream_that_broke_before_naming_its_command_is_found_again_by_its_key(client):
    def handler(r, i):
        if i == 0:
            return ndjson([])
        if r.method == "POST":
            return ndjson([started(key="job-7", existing=True), {"type": "detached", "reason": "rejoin"}])
        return ndjson([attached(), {"type": "stdout", "data": "done"}, exit(0)])

    kyora, requests = client(handler)
    result = await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "job-7"})
    assert result.stdout == b"done"
    assert [r.method for r in requests] == ["POST", "POST", "GET"]
    assert requests[1].json["key"] == "job-7"
    assert requests[2].url.params["from"] == "0,0"


async def test_an_exec_lets_go_of_a_stream_kyora_keeps_open_past_the_exit(either):
    response = ndjson([started(), exit(0)], hang=True)
    body = response.stream
    kyora, _ = either(lambda r, i: response)
    assert (await kyora.exec.run("sb_1", {"cmd": ["x"]})).exit_code == 0
    assert await released(body)


async def test_a_silent_stream_is_given_up_on_and_reattached(either):
    streams = []

    def handler(r, i):
        if r.method == "POST":
            response = ndjson([started()], hang=True)
            streams.append(response.stream)
            return response
        return ndjson([attached(), exit(0)])

    kyora, requests = either(handler)
    assert (await kyora.exec.run("sb_1", {"cmd": ["x"]}, idle=0.05)).exit_code == 0
    assert await released(streams[0])
    assert [r.method for r in requests][:2] == ["POST", "GET"]


class Held(httpx.AsyncByteStream):
    """a command kyora never named, whose output on_output holds for longer than `idle`; `rest` is sent every
    50 ms once it is let go"""

    idle = 1.0

    def __init__(self, rest):
        self.rest = rest
        self.back = None

    async def on_output(self, stream, data):
        await asyncio.sleep(1.5 * self.idle)
        self.back = time.monotonic()

    async def __aiter__(self):
        for frame in ({"type": "started"}, {"type": "ping", "from": "cloud"}, {"type": "stdout", "data": "hi"}):
            yield jsonlib.dumps(frame).encode() + b"\n"
        while True:
            await asyncio.sleep(0.05)
            if self.back is not None:
                yield jsonlib.dumps(self.rest).encode() + b"\n"


async def test_the_time_on_output_takes_is_not_silence(client):
    held = Held(exit(0))
    kyora, _ = client(lambda r, i: httpx.Response(200, stream=held))
    result = await kyora.exec.run("sb_1", {"cmd": ["x"]}, idle=held.idle, on_output=held.on_output)
    assert result.exit_code == 0


async def test_a_machine_that_is_silent_after_a_slow_on_output_still_ends_the_stream(client):
    held = Held({"type": "ping", "from": "cloud"})
    kyora, _ = client(lambda r, i: httpx.Response(200, stream=held))
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]}, idle=held.idle, on_output=held.on_output)
    assert caught.value.code == "stream_lost"
    assert time.monotonic() - held.back > held.idle / 2


@pytest.mark.parametrize("from_", [None, ByteOffsets(1, 0)])
async def test_attach_reports_a_local_error_as_it_is(client, from_):
    kyora, requests = client(lambda r, i: ndjson([]))
    with pytest.raises(KyoraError) as caught:
        await kyora.exec.attach("..", ID, from_=from_)
    assert (caught.value.code, caught.value.status) == ("invalid_request", 0)
    assert not isinstance(caught.value, ExecDetachedError)
    assert requests == []


async def test_invalid_id_from_a_started_frame_keeps_recovery_details(client):
    kyora, requests = client(lambda r, i: ndjson([started(id=".."), {"type": "stdout", "data": "hi"}]))
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "k"})
    failure = caught.value
    assert (failure.code, failure.status) == ("invalid_request", 0)
    assert (failure.exec_id, failure.key, failure.offsets) == ("..", "k", ByteOffsets(2, 0))
    assert len(requests) == 1


async def test_a_boolean_total_truncates_nothing(client):
    kyora, _ = client(lambda r, i: ndjson([started(), exit(0, bytes={"stdout": True, "stderr": 0})]))
    result = await kyora.exec.run("sb_1", {"cmd": ["x"]})
    assert (result.truncated.stdout, result.truncated.stderr) == (False, False)


async def test_attach_by_id_reads_the_rest_of_a_commands_output(client):
    kyora, requests = client(lambda r, i: ndjson([attached(True), {"type": "stdout", "data": "rest"}, exit(1)]))
    result = await kyora.exec.attach("sb_1", ID, from_=ByteOffsets(stdout=10, stderr=2))
    assert (result.stdout, result.exit_code) == (b"rest", 1)
    assert requests[0].url.params["from"] == "10,2"


async def test_a_break_that_cant_be_reattached_within_the_window_is_stream_lost(client):
    kyora, _ = client(
        lambda r, i: (
            ndjson([started(), {"type": "stdout", "data": "ab"}]) if r.method == "POST" else error(503, "node_offline")
        )
    )
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "k"}, reattach_window=0.1)
    failure = caught.value
    assert (failure.code, failure.exec_id, failure.key) == ("stream_lost", ID, "k")
    assert failure.offsets == ByteOffsets(2, 0)


async def test_a_reattach_that_is_refused_for_good_is_that_refusal(client):
    kyora, _ = client(lambda r, i: ndjson([started()]) if r.method == "POST" else error(404, "exec_not_found"))
    with pytest.raises(KyoraError, match="exec_not_found"):
        await kyora.exec.run("sb_1", {"cmd": ["x"]})


async def test_the_deadline_stops_waiting_and_leaves_the_command_running(client):
    kyora, requests = client(lambda r, i: ndjson([started(), {"type": "stdout", "data": "partial"}], hang=True))
    begun = time.monotonic()
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["sleep", "60"], "key": "k9"}, timeout=1)
    assert time.monotonic() - begun < 5
    failure = caught.value
    assert (failure.code, failure.retryable, failure.exec_id, failure.key) == ("timeout", True, ID, "k9")
    assert failure.offsets == ByteOffsets(7, 0)
    assert not any(r.url.path.endswith("/cancel") for r in requests)


async def test_a_retry_after_past_the_deadline_is_the_error_itself(client):
    kyora, requests = client(lambda r, i: error(503, "waking", {"retryable": True, "retryAfterMs": 8_000}))
    with pytest.raises(KyoraError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]}, timeout=5)
    assert (caught.value.code, caught.value.retry_after) == ("waking", 8)
    assert len(requests) == 1


async def test_cancelling_the_call_cancels_the_command(client):
    kyora, requests = client(
        lambda r, i: (
            json(200, {"cancelled": True})
            if r.url.path.endswith("/cancel")
            else ndjson([started(), {"type": "stdout", "data": "x"}], hang=True)
        )
    )
    running = asyncio.Event()
    task = asyncio.ensure_future(kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=lambda s, d: running.set()))
    await asyncio.wait_for(running.wait(), 10)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert requests[-1].url.path == f"/v1/sandboxes/sb_1/execs/{ID}/cancel"


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
async def test_on_output_that_cancels_its_task_ends_the_call(client, bound):
    output = [{"type": "stdout", "data": "x"}] * 2
    kyora, requests = client(
        lambda r, i: (
            json(200, {"cancelled": True})
            if r.url.path.endswith("/cancel")
            else ndjson([started(), *output], hang=True)
        )
    )
    seen = []

    def on_output(stream, data):
        seen.append(data)
        if len(seen) == 2:
            asyncio.current_task().cancel()

    call = asyncio.ensure_future(kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=on_output, **bound))
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(call, 10)
    assert seen == [b"x", b"x"] and requests[-1].url.path == f"/v1/sandboxes/sb_1/execs/{ID}/cancel"


@pytest.mark.parametrize("bound", [{}, {"timeout": 20}], ids=["unbounded", "bounded"])
async def test_on_output_that_cancels_its_task_on_the_last_chunk_ends_the_call(serve, bound, monkeypatch):
    answer = _engine.Call._answer

    async def answered(self, message):
        """the command's exit is there before the loop goes on"""
        await answer(self, message)
        time.sleep(0.2)

    monkeypatch.setattr(_engine.Call, "_answer", answered)
    # in a thread of its own, so it sends the exit meanwhile
    fake = serve(lambda r, i: ndjson([started(), {"type": "stdout", "data": "x"}, exit(0)]))
    async with AsyncKyora(token="kyora_test", base_url=fake.url) as kyora:
        call = kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=lambda s, d: asyncio.current_task().cancel(), **bound)
        with pytest.raises(asyncio.CancelledError):
            await asyncio.ensure_future(call)


async def test_cancel_on_cancel_false_leaves_it_running(client):
    kyora, requests = client(lambda r, i: ndjson([started(), {"type": "stdout", "data": "x"}], hang=True))
    running = asyncio.Event()
    task = asyncio.ensure_future(
        kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=lambda s, d: running.set(), cancel_on_cancel=False)
    )
    await asyncio.wait_for(running.wait(), 10)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert len(requests) == 1


async def test_a_stream_that_started_without_resumability_and_broke_is_not_sent_again(client):
    kyora, requests = client(
        lambda r, i: ndjson([{"type": "started", "resumable": False}, {"type": "stdout", "data": "half"}])
    )
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "k1"}, reattach_window=0.2)
    assert (caught.value.code, caught.value.exec_id, caught.value.key) == ("stream_lost", None, "k1")
    assert caught.value.offsets == ByteOffsets(4, 0)
    assert len(requests) == 1


async def test_output_from_a_server_that_never_sent_started_is_not_sent_again(client):
    kyora, requests = client(lambda r, i: ndjson([{"type": "stdout", "data": "old server"}]))
    with pytest.raises(ExecDetachedError, match="kyora never named"):
        await kyora.exec.run("sb_1", {"cmd": ["x"]})
    assert len(requests) == 1


async def test_no_answer_to_the_post_is_recovered_by_its_key(client):
    def handler(r, i):
        if i == 0:
            raise httpx.ConnectError("connection reset")
        if r.method == "POST":
            return ndjson([started(key="k5", existing=True), {"type": "detached", "reason": "rejoin"}])
        return ndjson([attached(), {"type": "stdout", "data": "ok"}, exit(0)])

    kyora, requests = client(handler, retry=Retry(max_attempts=1))
    result = await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "k5"})
    assert result.stdout == b"ok"
    assert [r.method for r in requests] == ["POST", "POST", "GET"]
    assert [r.json["key"] for r in requests[:2]] == ["k5", "k5"]


async def test_one_that_cant_be_recovered_in_time_carries_its_generated_key(client):
    def handler(r, i):
        raise httpx.ConnectError("connection reset")

    kyora, _ = client(handler, retry=Retry(max_attempts=1))
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]}, reattach_window=0.1)
    assert caught.value.key.startswith("sdk-")
    assert caught.value.code == "stream_lost"


async def test_waits_what_kyora_asks_between_reattaches(client):
    def handler(r, i):
        if r.method == "POST":
            return ndjson([started()])
        if i == 1:
            return error(503, "waking", {"retryable": True, "retryAfterMs": 120})
        return ndjson([attached(), exit(0)])

    kyora, _ = client(handler)
    begun = time.monotonic()
    assert (await kyora.exec.run("sb_1", {"cmd": ["x"]})).exit_code == 0
    assert time.monotonic() - begun >= 0.11


async def test_a_retry_after_past_the_window_or_deadline_is_raised_with_what_to_reattach_to(client):
    kyora, _ = client(
        lambda r, i: (
            ndjson([started()])
            if r.method == "POST"
            else error(503, "waking", {"retryable": True, "retryAfterMs": 60_000})
        )
    )
    begun = time.monotonic()
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "k6"}, timeout=5)
    assert time.monotonic() - begun < 2
    failure = caught.value
    assert (failure.code, failure.retry_after, failure.exec_id, failure.key) == ("waking", 60, ID, "k6")


async def test_an_exception_of_on_output_ends_the_call_as_it_is(client):
    kyora, requests = client(lambda r, i: ndjson([started(), {"type": "stdout", "data": "a"}, exit(0)]))
    mine = RuntimeError("sink full")

    def sink(stream, data):
        raise mine

    with pytest.raises(RuntimeError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=sink)
    assert caught.value is mine
    assert len(requests) == 1


async def test_the_unclear_starts_retry_after_is_the_first_recovery_delay(client):
    def handler(r, i):
        if i == 0:
            return error(503, "do_reset", {"retryable": True, "retryAfterMs": 300})
        if r.method == "POST":
            return ndjson([started(existing=True), {"type": "detached", "reason": "rejoin"}])
        return ndjson([attached(), exit(0)])

    kyora, requests = client(handler, retry=Retry(max_attempts=1))
    begun = time.monotonic()
    assert (await kyora.exec.run("sb_1", {"cmd": ["x"]})).exit_code == 0
    assert time.monotonic() - begun >= 0.29
    assert [r.method for r in requests] == ["POST", "POST", "GET"]


async def test_an_unclear_start_whose_retry_after_passes_the_deadline_is_raised_with_the_key(client):
    kyora, _ = client(
        lambda r, i: error(503, "do_reset", {"retryable": True, "retryAfterMs": 30_000}), retry=Retry(max_attempts=1)
    )
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"], "key": "k8"}, timeout=2)
    assert (caught.value.code, caught.value.retry_after, caught.value.key) == ("do_reset", 30, "k8")


async def test_a_reattach_that_never_answers_is_bounded_by_the_window(client):
    kyora, requests = client(lambda r, i: ndjson([started()]) if r.method == "POST" else hang())
    with pytest.raises(ExecDetachedError, match="could not reattach"):
        await asyncio.wait_for(kyora.exec.run("sb_1", {"cmd": ["x"]}, reattach_window=1.5), 10)
    assert [r.method for r in requests] == ["POST", "GET"]


async def test_stream_yields_output_as_it_arrives_then_the_result(client):
    kyora, _ = client(
        lambda r, i: ndjson([started(), {"type": "stdout", "data": "a"}, {"type": "stderr", "data": "b"}, exit(0)])
    )
    async with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
        seen = [(chunk.stream, chunk.data) async for chunk in stream]
    assert seen == [("stdout", b"a"), ("stderr", b"b")]
    assert stream.result is not None and stream.result.exit_code == 0


@pytest.mark.parametrize("turns", range(6))
async def test_a_cancelled_read_of_a_stream_loses_no_output(turns):
    """cancelled so many turns of the loop after the chunk came"""
    outputs, over = [], asyncio.Event()

    async def start(on_output):
        outputs.append(on_output)
        await over.wait()

    stream = ExecStream(start)
    reader = asyncio.create_task(stream.__anext__())
    await asyncio.sleep(0.01)
    await outputs[0]("stdout", b"a")
    for _ in range(turns):
        await asyncio.sleep(0)
    reader.cancel()
    seen = [one for one in await asyncio.gather(reader, return_exceptions=True) if isinstance(one, Output)]
    await outputs[0]("stdout", b"b")
    over.set()
    seen += [chunk async for chunk in stream]
    assert [chunk.data for chunk in seen] == [b"a", b"b"]


@pytest.mark.parametrize("read", ["__anext__", "_more"], ids=["async", "blocking"])
async def test_a_read_of_a_full_stream_makes_room_at_once(read):
    """what comes after it would be lost if the reader took until the deadline for its chunk"""
    written = []

    async def start(on_output):
        for n in range(4):
            await on_output("stdout", b"x")
            written.append(n)
        await asyncio.Event().wait()

    stream = ExecStream(start, 2)
    for ahead in (2, 3):
        await getattr(stream, read)()
        await asyncio.sleep(0.01)
        assert len(written) == ahead + 1
        stream._output.next.clear()
    await stream.aclose()


async def test_stream_raises_the_calls_error(client):
    kyora, _ = client(lambda r, i: ndjson([started(), {"type": "error", "message": "gone"}]))
    with pytest.raises(KyoraError, match="gone"):
        async with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
            async for _ in stream:
                pass


async def test_cancel_stops_a_command(client):
    kyora, requests = client(lambda r, i: json(200, {"cancelled": True, "running": False}))
    assert (await kyora.exec.cancel("sb_1", ID)).cancelled is True
    assert (requests[0].method, requests[0].url.path) == ("POST", f"/v1/sandboxes/sb_1/execs/{ID}/cancel")


async def test_leaving_a_stream_early_cancels_the_command_unless_told_not_to(client):
    kyora, requests = client(
        lambda r, i: (
            json(200, {"cancelled": True})
            if r.url.path.endswith("/cancel")
            else ndjson([started(), {"type": "stdout", "data": "a"}], hang=True)
        )
    )
    async with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
        assert (await stream.__anext__()).data == b"a"
    assert requests[-1].url.path == f"/v1/sandboxes/sb_1/execs/{ID}/cancel"
    async with kyora.exec.stream("sb_1", {"cmd": ["x"]}, cancel_on_cancel=False) as stream:
        assert (await stream.__anext__()).data == b"a"
    assert requests[-1].method == "POST" and requests[-1].url.path.endswith("/exec")


async def test_a_paused_stream_reader_never_loses_output_to_the_deadline(client):
    chunks = [{"type": "stdout", "data": "x" * 10} for _ in range(100)]
    kyora, _ = client(lambda r, i: ndjson([started(), *chunks], hang=True))
    got = b""
    with pytest.raises(ExecDetachedError) as caught:
        async with kyora.exec.stream("sb_1", {"cmd": ["x"]}, timeout=1, cancel_on_cancel=False) as stream:
            got += (await stream.__anext__()).data
            await asyncio.sleep(1.2)
            async for chunk in stream:
                got += chunk.data
    assert 0 < len(got) < 1000
    assert caught.value.offsets == ByteOffsets(len(got), 0)


async def test_an_on_output_whose_finalizer_awaits_never_holds_the_call_past_its_deadline(client):
    kyora, _ = client(lambda r, i: ndjson([started(), {"type": "stdout", "data": "a"}], hang=True))

    async def sink(stream, data):
        try:
            await hang()
        finally:
            await asyncio.sleep(3)

    begun = time.monotonic()
    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=sink, timeout=1)
    assert time.monotonic() - begun < 3
    assert (caught.value.code, caught.value.offsets) == ("timeout", ByteOffsets(1, 0))
    await kyora.aclose()


async def test_output_on_output_got_counts_though_the_deadline_hits_while_it_awaits(client):
    kyora, _ = client(lambda r, i: ndjson([started(), {"type": "stdout", "data": "hello"}], hang=True))
    written = []

    async def sink(stream, data):
        written.append(data)
        await hang()

    with pytest.raises(ExecDetachedError) as caught:
        await kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=sink, timeout=1)
    assert written == [b"hello"]
    assert caught.value.offsets == ByteOffsets(5, 0)
    await kyora.aclose()


async def test_limits_without_an_end(client):
    frames = [{"type": "started", "id": ID}, {"type": "stdout", "data": "hi"}, {"type": "exit", "code": 0}]
    kyora, _ = client(lambda r, i: ndjson(frames))
    result = await kyora.exec.run("sb_1", {"cmd": ["x"]}, idle=math.inf, reattach_window=math.inf)
    assert result.stdout == b"hi"
    result = await kyora.exec.run("sb_1", {"cmd": ["x"]}, max_output_bytes=-1)
    assert (result.stdout, result.truncated.stdout) == (b"", True)


async def test_an_empty_frame_before_the_start_starts_nothing(client):
    empty = [{"type": "stdout", "data": ""}]
    frames = [{"type": "started", "id": ID}, {"type": "exit", "code": 0}]
    kyora, requests = client(lambda r, i: ndjson(empty, broken=True) if i == 0 else ndjson(frames))
    assert (await kyora.exec.run("sb_1", {"cmd": ["x"]})).exit_code == 0
    assert [r.url.path for r in requests] == ["/v1/sandboxes/sb_1/exec"] * 2


@pytest.mark.skipif(sys.version_info < (3, 12), reason="asyncio has no eager tasks here")
async def test_a_callbacks_exception_with_eager_tasks(client):
    def sink(stream, data):
        raise ZeroDivisionError

    kyora, _ = client(lambda r, i: ndjson([{"type": "started", "id": ID}, {"type": "stdout", "data": "x"}], hang=True))
    asyncio.get_running_loop().set_task_factory(asyncio.eager_task_factory)
    try:
        with pytest.raises(ZeroDivisionError):
            await kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=sink, timeout=5)
    finally:
        asyncio.get_running_loop().set_task_factory(None)
