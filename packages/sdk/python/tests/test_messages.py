import asyncio
import re

import httpx
import pytest
from fakes import ID, Lines, error, json, ndjson, sandbox

from kyora import KyoraError
from kyora._tar import pack_files

pytestmark = pytest.mark.anyio
KiB = 1024
WAITING = "; the command may still be running"


@pytest.fixture
def small(monkeypatch):
    from kyora import _client

    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 128 * KiB)


def snapshot(**extra):
    return {
        "id": "snap_1",
        "kind": "fs",
        "status": "creating",
        "name": None,
        "sandbox": "sb_1",
        "bytes": None,
        "logicalBytes": None,
        "dataBytes": None,
        "image": None,
        "resumable": False,
        "createdAt": "2026-01-01T00:00:00Z",
        "expiresAt": "2026-02-01T00:00:00Z",
        **extra,
    }


def ticket(**extra):
    return {
        "ticket": "q_1",
        "status": "queued",
        "position": 1,
        "ahead": 0,
        "depth": 1,
        "poll": "/v1/queue/q_1",
        "enqueuedAt": "2026-01-01T00:00:00Z",
        "waitUntil": "2026-01-01T00:05:00Z",
        **extra,
    }


def in_turn(*answers):
    """each request gets the next answer, the later ones the last"""
    return lambda r, i: json(204) if r.method == "DELETE" else answers[min(i, len(answers) - 1)]


async def failure(client, handler, call, **options):
    kyora, _ = client(handler, **options)
    with pytest.raises(KyoraError) as caught:
        await call(kyora)
    error = caught.value
    return error, (error.code, error.status, error.operation, str(error))


@pytest.mark.parametrize("status", ["failed", "lost", "destroyed"])
async def test_a_sandbox_that_ends_while_it_is_waited_for(client, status):
    _, seen = await failure(
        client,
        in_turn(json(200, sandbox("sb_1", status="starting")), json(200, sandbox("sb_1", status=status))),
        lambda kyora: kyora.sandboxes.wait_until_running("sb_1", interval=0.001),
    )
    assert seen == ("sandbox_ended", 0, "getSandbox", f"sandbox sb_1 is {status}")


@pytest.mark.parametrize(
    "last, expected",
    [
        ({"status": "failed", "error": "disk full"}, ("snapshot_failed", 0, "snapshot snap_1 failed: disk full")),
        ({"status": "failed"}, ("snapshot_failed", 0, "snapshot snap_1 failed: no reason given")),
        ({"status": "deleted"}, ("not_found", 404, "snapshot snap_1 was deleted")),
    ],
)
async def test_a_snapshot_that_ends_while_it_is_waited_for(client, last, expected):
    _, (code, status, operation, message) = await failure(
        client,
        in_turn(json(202, snapshot()), json(200, snapshot(**last))),
        lambda kyora: kyora.snapshots.create("sb_1", interval=0.001),
    )
    assert (code, status, message) == expected
    assert operation == "getSnapshot"


@pytest.mark.parametrize(
    "answers, status, operation, words",
    [
        (
            [(201, {"status": "running"})],
            201,
            "createSandbox",
            r"the answer does not match the API's schema \(\d+ errors\)",
        ),
        ([(202, {"status": "queued"})], 202, "createSandbox", "missing queue ticket id"),
        ([(202, ticket()), (202, {"status": "starting"})], 202, "getQueueTicket", "expected a queue ticket"),
        ([(202, ticket()), (202, ticket(ticket=" "))], 202, "getQueueTicket", "missing queue ticket id"),
        (
            [(202, ticket()), (200, {"status": "running"})],
            200,
            "getQueueTicket",
            r"the answer does not match the API's schema \(\d+ errors\)",
        ),
    ],
)
async def test_an_answer_that_is_no_sandbox_and_no_ticket(client, answers, status, operation, words):
    error, seen = await failure(
        client, in_turn(*(json(*answer) for answer in answers)), lambda kyora: kyora.sandboxes.create({"wait": 5})
    )
    assert seen[:3] == ("bad_response", status, operation)
    assert re.fullmatch(f"{operation}: {words}", seen[3])
    assert error.body == answers[-1][1]


@pytest.mark.parametrize(
    "body, words",
    [
        (pack_files({"a": "x" * 2000})[:2560], "the archive is truncated"),
        (pack_files({"a": "x" * 2000})[:1024], "the archive is truncated"),
        (pack_files({"a": "x" * 2000})[:700], "the archive is truncated"),
        (b"\1" * 2048, "not a tar archive"),
    ],
    ids=["cut at its end", "cut between blocks", "cut in a block", "no tar"],
)
async def test_an_archive_that_cannot_be_read(client, body, words):
    _, seen = await failure(
        client, lambda r, i: httpx.Response(200, content=body), lambda kyora: kyora.files.download("sb_1", ["a"])
    )
    assert seen[:3] == ("bad_response", 200, "pullFiles")
    assert seen[3].startswith(f"pullFiles: {words}")


def upload(start, receipt=None):
    return lambda r, i: (
        json(204) if r.method == "DELETE" else json(200, receipt) if r.method == "PUT" else json(201, start)
    )


@pytest.mark.parametrize(
    "handler, code, status, operation, words",
    [
        (upload({}), "bad_response", 201, "createUpload", "missing upload id"),
        (
            upload({"uploadId": "u", "partSize": 1, "maxPartBytes": 5, "expiresAt": "2026-01-01T00:00:00Z"}),
            "bad_response",
            201,
            "createUpload",
            "kyora asked for 1-byte parts",
        ),
        (
            upload(
                {"uploadId": "u", "partSize": 65536, "maxPartBytes": 65536, "expiresAt": "2026-01-01T00:00:00Z"},
                {"n": 7, "etag": "e"},
            ),
            "bad_response",
            200,
            "uploadPart",
            "invalid part receipt",
        ),
    ],
)
async def test_an_upload_of_files_that_kyora_answers_wrongly(client, small, handler, code, status, operation, words):
    _, seen = await failure(client, handler, lambda kyora: kyora.files.upload_tar("sb_1", bytes(200 * KiB)))
    assert seen == (code, status, operation, f"{operation}: {words}")


@pytest.mark.parametrize(
    "start, receipt, code, status, operation, words",
    [
        ({}, None, "bad_response", 201, "multipartObject", "missing upload id"),
        ({"maxPartBytes": 65536, "maxParts": 0}, None, "bad_response", 201, "multipartObject", "invalid part count"),
        ({"maxPartBytes": 5, "maxParts": 9}, None, "bad_response", 201, "multipartObject", "kyora allows 5-byte parts"),
        (
            {"maxPartBytes": 65536, "maxParts": 1},
            {"partNumber": 1, "etag": "e"},
            "invalid_request",
            0,
            "putObject",
            "more than 1 parts of 65536 bytes",
        ),
        (
            {"maxPartBytes": 65536, "maxParts": 9},
            {"partNumber": 1, "etag": " "},
            "bad_response",
            200,
            "putObject",
            "invalid part receipt",
        ),
    ],
)
async def test_an_upload_of_an_object_that_kyora_answers_wrongly(
    client, small, start, receipt, code, status, operation, words
):
    start = {"key": "k", "uploadId": "u", **start} if start else {}
    _, seen = await failure(
        client, upload(start, receipt), lambda kyora: kyora.storage.objects.put("b", "k", bytes(200 * KiB))
    )
    assert seen == (code, status, operation, f"{operation}: {words}")


async def test_a_deadline_while_an_upload_waits_for_its_source(client):
    async def source():
        yield b"x"
        await asyncio.Event().wait()

    for operation, call in [
        ("uploadTar", lambda kyora: kyora.files.upload_tar("sb_1", source(), timeout=0.2)),
        ("putObject", lambda kyora: kyora.storage.objects.put("b", "k", source(), timeout=0.2)),
    ]:
        _, seen = await failure(client, lambda r, i: json(200, {}), call)
        assert seen == ("timeout", 0, operation, f"{operation}: the deadline passed")


async def test_a_deadline_between_two_looks_at_a_ticket(client):
    _, seen = await failure(
        client,
        lambda r, i: (
            json(202, ticket()) if r.method == "POST" else json(204) if r.method == "DELETE" else error(502, "x")
        ),
        lambda kyora: kyora.sandboxes.create({"wait": 60}, timeout=3),
    )
    assert seen == ("timeout", 0, "createSandbox", "createSandbox: the deadline passed")


started = {"type": "started", "id": ID, "resumable": True}


@pytest.mark.parametrize(
    "answers, options, code, status, operation, message",
    [
        ([[{"type": "error"}]], {}, "exec_error", 0, "execCommand", "exec in sb_1: unknown"),
        (
            [[started, {"type": "error", "message": "no shell"}]],
            {},
            "exec_error",
            0,
            "execCommand",
            "exec in sb_1: no shell",
        ),
        (
            [[{"type": "started"}, {"type": "detached"}]],
            {},
            "stream_lost",
            0,
            "execCommand",
            "exec in sb_1: the stream broke (the server let go of the stream) and kyora never named the command, "
            f"so it can't be reattached{WAITING}",
        ),
        (
            [[started, {"type": "detached", "reason": "restarting"}]],
            {"reattach_window": 0.1},
            "stream_lost",
            0,
            "execCommand",
            f"exec in sb_1: lost the stream (restarting) and could not reattach within 0.1 s{WAITING}",
        ),
        (
            [[started], error(503, "waking")],
            {"reattach_window": 0.6},
            "stream_lost",
            0,
            "execCommand",
            f"exec in sb_1: lost the stream (attachExec: waking happened) and could not reattach within 0.6 s{WAITING}",
        ),
        (
            [[started], error(503, "waking", headers={"retry-after": "60"})],
            {},
            "waking",
            503,
            "attachExec",
            f"attachExec: waking happened{WAITING}",
        ),
        (
            [[started], None],
            {"timeout": 0.5},
            "timeout",
            0,
            "execCommand",
            f"exec in sb_1: the deadline passed{WAITING}",
        ),
    ],
)
async def test_an_exec_that_ends_without_an_exit(client, answers, options, code, status, operation, message):
    def handler(r, i):
        answer = answers[min(i, len(answers) - 1)]
        if answer is None:
            return ndjson([], hang=True)
        return ndjson(answer) if isinstance(answer, list) else answer

    _, seen = await failure(client, handler, lambda kyora: kyora.exec.run("sb_1", {"cmd": ["x"]}, **options))
    assert seen == (code, status, operation, message)


@pytest.mark.parametrize(
    "handler, call, code, operation, message",
    [
        (json(200, {}), lambda k: k.sandboxes.get(""), "invalid_request", "getSandbox", "getSandbox: id is required"),
        (
            json(200, {}),
            lambda k: k.storage.objects.get("b", "a/../c"),
            "invalid_request",
            "getObject",
            'getObject: objectKey may not have "." or ".." segments',
        ),
        (
            httpx.Response(302, headers={"location": "/x"}),
            lambda k: k.me(),
            "bad_response",
            "getMe",
            "getMe: unexpected redirect, check base_url",
        ),
        (
            httpx.Response(200, content=b"<html>"),
            lambda k: k.me(),
            "bad_response",
            "getMe",
            "getMe: the answer is not JSON",
        ),
    ],
)
async def test_a_call_kyora_never_answers_rightly(client, handler, call, code, operation, message):
    _, seen = await failure(client, lambda r, i: handler, call)
    assert (seen[0], *seen[2:]) == (code, operation, message)


async def test_a_connection_that_fails(client):
    broken = httpx.Response(200, stream=Lines(["x"], hang=False, broken=True))
    _, seen = await failure(client, lambda r, i: broken, lambda k: k.storage.objects.get("b", "k"), retry=False)
    assert seen[:3] == ("network_error", 0, "getObject")
    assert re.fullmatch(r"getObject: the answer broke off \(.+\)", seen[3])

    kyora, _ = client(lambda r, i: json(200, {}), base_url="http://127.0.0.1:1", retry=False)
    with pytest.raises(KyoraError, match=r"^getMe: can't reach http://127.0.0.1:1 \(.+\)$") as caught:
        await kyora.me()
    assert (caught.value.code, caught.value.status) == ("network_error", 0)


@pytest.mark.parametrize("call", ["me", "exec"])
async def test_a_call_whose_client_is_closed(client, call):
    kyora, requests = client(
        lambda r, i: ndjson([started], hang=True) if r.url.path.endswith("/exec") else asyncio.Event().wait()
    )
    running = asyncio.create_task(kyora.me() if call == "me" else kyora.exec.run("sb_1", {"cmd": ["x"]}))
    while not requests:
        await asyncio.sleep(0.01)
    await kyora.aclose()
    for ended in (running, kyora.me()):
        with pytest.raises(RuntimeError, match=r"^Cannot send a request, as the client has been closed\.$"):
            await ended


async def test_a_download_whose_client_is_closed(client):
    kyora, _ = client(lambda r, i: httpx.Response(200, stream=Lines(["x"], hang=True, broken=False)))
    stream = await kyora.storage.objects.get_stream("b", "k")
    assert await anext(stream) == b"x"
    await kyora.aclose()
    with pytest.raises(KyoraError, match="^getObject: the answer broke off") as caught:
        await anext(stream)
    assert caught.value.code == "network_error"


async def test_closing_a_client_leaves_the_callers_own_http_client_open(in_memory):
    release = asyncio.Event()

    async def handler(r, i):
        if i == 0:
            await release.wait()
        return json(200, sandbox("sb_1"))

    kyora, requests = in_memory(handler)
    running = asyncio.create_task(kyora.sandboxes.get("sb_1"))
    while not requests:
        await asyncio.sleep(0.01)
    await asyncio.wait_for(kyora.aclose(), 1)
    release.set()
    assert (await running).id == (await kyora.sandboxes.get("sb_1")).id == "sb_1"
