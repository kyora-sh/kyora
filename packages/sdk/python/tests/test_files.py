import asyncio
import contextlib
import io
import tarfile
import time
from pathlib import PurePosixPath

import httpx
import pytest
from fakes import domain, error, hang, json, page, released, sandbox

from kyora import FileInput, KyoraError, models
from kyora._tar import pack_files

pytestmark = pytest.mark.anyio
MiB = 1024 * 1024
KiB = 1024


@pytest.fixture
def small(monkeypatch):
    """archives past 256 KiB go up in parts, so a multipart upload needs no large copies; joined chunks as small"""
    from kyora import _client

    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 256 * KiB)
    monkeypatch.setattr(_client, "JOINED_BYTES", 64 * KiB)


def test_domain_request_is_constructible_with_exactly_one_target():
    host = "docs.example.com"
    assert models.CreateDomainRequest(hostname=host, label="web").label == "web"
    assert models.CreateDomainRequest(hostname=host, page="site", dcv="txt").page == "site"
    with pytest.raises(ValueError):
        models.CreateDomainRequest(hostname=host)
    with pytest.raises(ValueError):
        models.CreateDomainRequest(hostname=host, page="site", label="web")


async def test_packs_files_with_their_parent_directories_and_reads_them_back(client):
    archive = pack_files([FileInput("a/b/c.txt", "hi"), FileInput("run.sh", b"#!/bin/sh\n", 0o755)])
    kyora, _ = client(lambda r, i: httpx.Response(200, content=archive))
    entries = await kyora.files.download("sb_1", ["/work"])
    assert [(e.name, e.type) for e in entries] == [
        ("a", "dir"),
        ("a/b", "dir"),
        ("a/b/c.txt", "file"),
        ("run.sh", "file"),
    ]
    assert entries[2].data == b"hi"
    assert entries[3].mode == 0o755


async def test_long_and_non_ascii_names_survive(client):
    name = "deep/" + "x" * 150 + "/ü.txt"
    kyora, _ = client(lambda r, i: httpx.Response(200, content=pack_files({name: "u"})))
    assert (await kyora.files.download("sb_1", ["/work"]))[-1].name == name


@pytest.mark.parametrize("format", [tarfile.GNU_FORMAT, tarfile.PAX_FORMAT])
async def test_names_that_are_not_utf_8_keep_their_bytes(client, format):
    names = [b"a\xff", b"a\xfe", b"b/" * 80 + b"\xff"]
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w", format=format, errors="surrogateescape") as archive:
        for name in names:
            info = tarfile.TarInfo(name.decode("utf-8", "surrogateescape"))
            info.type, info.linkname = tarfile.SYMTYPE, b"to \xfd".decode("utf-8", "surrogateescape")
            archive.addfile(info)
    kyora, _ = client(lambda r, i: httpx.Response(200, content=out.getvalue()))
    entries = await kyora.files.download("sb_1", ["/work"])
    assert [e.name.encode("utf-8", "surrogateescape") for e in entries] == names
    assert {e.linkname.encode("utf-8", "surrogateescape") for e in entries} == {b"to \xfd"}


def test_refuses_a_path_that_leaves_the_destination():
    with pytest.raises(ValueError):
        pack_files({"../etc/passwd": "x"})
    with pytest.raises(ValueError):
        pack_files({"./": "x"})


async def test_upload_sends_one_tar_to_the_destination(client):
    kyora, requests = client(lambda r, i: json(200, {"bytes": 2048, "entries": 2, "durationMs": 5}))
    result = await kyora.files.upload("sb_1", {"inbox/contract.pdf": b"%PDF"}, dest="/work/job")
    assert result.entries == 2
    request = requests[0]
    assert (request.method, request.url.path) == ("PUT", "/v1/sandboxes/sb_1/files")
    assert request.url.params["dest"] == "/work/job"
    assert request.headers["content-type"] == "application/x-tar"
    with tarfile.open(fileobj=io.BytesIO(request.body)) as archive:
        assert archive.extractfile("inbox/contract.pdf").read() == b"%PDF"


def multipart(part_size, delay=0.0, hang_delete=False, stall=None):
    """`stall`: the part that never gets an answer; `.aborted` is set once the abort arrives"""
    aborted = asyncio.Event()

    async def answer(r, i):
        if delay and "/parts/" in r.url.path:
            await asyncio.sleep(delay)
        path = r.url.path
        if "/parts/" in path and int(path.rsplit("/", 1)[1]) == stall:
            await hang()
        if path.endswith("/uploads"):
            return json(
                201,
                {
                    "uploadId": "up_1",
                    "partSize": part_size,
                    "maxPartBytes": part_size,
                    "expiresAt": "2026-01-02T00:00:00Z",
                },
            )
        if "/parts/" in path:
            n = int(path.rsplit("/", 1)[1])
            return json(200, {"n": n, "etag": f"e{n}"})
        if r.method == "DELETE":
            aborted.set()
            if hang_delete:
                await hang()
            return json(204)
        return json(200, {"bytes": 1, "entries": 1, "durationMs": 1})

    answer.aborted = aborted
    return answer


async def test_a_large_archive_goes_up_in_parts_and_is_completed(client):
    kyora, requests = client(multipart(32 * MiB))
    await kyora.files.upload_tar("sb_1", bytes(65 * MiB + 1))
    assert [f"{r.method} {r.url.path}" for r in requests] == [
        "POST /v1/sandboxes/sb_1/uploads",
        "PUT /v1/sandboxes/sb_1/uploads/up_1/parts/1",
        "PUT /v1/sandboxes/sb_1/uploads/up_1/parts/2",
        "PUT /v1/sandboxes/sb_1/uploads/up_1/parts/3",
        "POST /v1/sandboxes/sb_1/uploads/up_1/complete",
    ]
    assert requests[-1].json == {"parts": [{"n": 1, "etag": "e1"}, {"n": 2, "etag": "e2"}, {"n": 3, "etag": "e3"}]}


async def test_a_failed_part_aborts_the_upload(client):
    base = multipart(32 * MiB)

    async def handler(r, i):
        if "/parts/" in r.url.path:
            return error(400, "upload_rejected")
        return await base(r, i)

    kyora, requests = client(handler)
    with pytest.raises(KyoraError, match="upload_rejected"):
        await kyora.files.upload_tar("sb_1", bytes(65 * MiB))
    assert (requests[-1].method, requests[-1].url.path) == ("DELETE", "/v1/sandboxes/sb_1/uploads/up_1")


async def chunks(total, size=MiB):
    sent = 0
    while sent < total:
        part = min(size, total - sent)
        sent += part
        yield bytes(part)


async def test_a_large_stream_goes_up_in_parts_never_as_one_put(client):
    kyora, requests = client(multipart(32 * MiB))
    await kyora.files.upload_tar("sb_1", chunks(65 * MiB))
    assert [len(r.body) for r in requests if "/parts/" in r.url.path] == [32 * MiB, 32 * MiB, MiB]
    assert not any(r.url.path.endswith("/files") for r in requests)


async def test_a_small_stream_or_file_goes_up_as_one_put(client, tmp_path):
    kyora, requests = client(multipart(32 * MiB))
    await kyora.files.upload_tar("sb_1", chunks(3 * MiB))
    path = tmp_path / "a.tar"
    path.write_bytes(bytes(2 * MiB))
    with path.open("rb") as file:
        await kyora.files.upload_tar("sb_1", file)
    assert [f"{r.method} {r.url.path}" for r in requests] == ["PUT /v1/sandboxes/sb_1/files"] * 2
    assert [len(r.body) for r in requests] == [3 * MiB, 2 * MiB]


async def test_timeout_bounds_the_whole_multipart_upload_not_each_part(client, small):
    answer = multipart(128 * KiB, delay=0.3)
    kyora, requests = client(answer)
    with pytest.raises(KyoraError) as caught:
        await kyora.files.upload_tar("sb_1", bytes(320 * KiB), timeout=0.5)
    assert caught.value.code == "timeout"
    await asyncio.wait_for(answer.aborted.wait(), 5)
    assert requests[-1].method == "DELETE"


async def test_a_part_size_out_of_bounds_is_refused_and_the_upload_aborted(client):
    kyora, requests = client(multipart(1024))
    with pytest.raises(KyoraError) as caught:
        await kyora.files.upload_tar("sb_1", bytes(65 * MiB))
    assert caught.value.code == "bad_response"
    assert requests[-1].method == "DELETE"


async def test_a_cleanup_that_hangs_never_holds_the_caller_past_its_deadline(client, small):
    from kyora._http import CLEANUP_TIMEOUT

    answer = multipart(128 * KiB, hang_delete=True, stall=2)
    kyora, requests = client(answer)
    begun = time.monotonic()
    with pytest.raises(KyoraError, match="deadline"):
        await kyora.files.upload_tar("sb_1", bytes(320 * KiB), timeout=0.3)
    assert time.monotonic() - begun < 1.3 < CLEANUP_TIMEOUT
    await asyncio.wait_for(answer.aborted.wait(), 5)
    assert requests[-1].method == "DELETE"


async def test_a_stalled_stream_ends_at_the_deadline_and_is_closed(client):
    closed = []

    async def stalled():
        try:
            yield bytes(MiB)
            await hang()
        finally:
            closed.append(True)

    kyora, requests = client(lambda r, i: json(200, {}))
    begun = time.monotonic()
    with pytest.raises(KyoraError) as caught:
        await kyora.files.upload_tar("sb_1", stalled(), timeout=0.1)
    assert caught.value.code == "timeout"
    assert time.monotonic() - begun < 1
    await kyora.aclose()
    assert closed == [True]
    assert requests == []


async def test_a_failed_create_upload_closes_the_stream(client):
    closed = []

    async def source():
        try:
            for _ in range(70):
                yield bytes(MiB)
            await hang()
        finally:
            closed.append(True)

    kyora, _ = client(lambda r, i: error(403, "insufficient_scope"))
    with pytest.raises(KyoraError, match="insufficient_scope"):
        await kyora.files.upload_tar("sb_1", source())
    assert closed == [True]


async def test_download_and_read_unpack_what_the_sandbox_sends(client):
    import httpx

    archive = pack_files([FileInput("out/summary.json", '{"ok":true}')])
    kyora, requests = client(
        lambda r, i: httpx.Response(200, content=archive, headers={"content-type": "application/x-tar"})
    )
    assert await kyora.files.read("sb_1", "/work/out/summary.json") == b'{"ok":true}'
    assert requests[0].url.params.get_list("path") == ["/work/out/summary.json"]
    entries = await kyora.files.download("sb_1", ["/work/out"])
    assert [e.name for e in entries] == ["out", "out/summary.json"]
    streamed = b"".join([chunk async for chunk in await kyora.files.download_tar("sb_1", ["/work/out"])])
    assert streamed == archive


async def test_a_download_closed_before_reading_frees_its_connection(either):
    import httpx
    from fakes import Lines

    streams = []

    def handler(r, i):
        stream = Lines(["tar bytes"], hang=True, broken=False)
        streams.append(stream)
        return httpx.Response(200, stream=stream)

    kyora, _ = either(handler)
    download = await kyora.files.download_tar("sb_1", ["/work"])
    await download.aclose()
    async with await kyora.files.download_tar("sb_1", ["/work"]) as second:
        assert await second.__anext__() == b"tar bytes"
    assert len(streams) == 2 and await released(*streams)


async def test_a_broken_archive_is_fetched_again(client):
    import httpx

    archive = pack_files({"a.txt": "hello"})
    kyora, requests = client(lambda r, i: httpx.Response(200, content=archive[:700] if i == 0 else archive))
    assert await kyora.files.read("sb_1", "a.txt") == b"hello"
    assert len(requests) == 2


def snap(status, id="snap_1"):
    return {
        "id": id,
        "kind": "fs",
        "status": status,
        "name": None,
        "sandbox": "sb_1",
        "bytes": None,
        "logicalBytes": None,
        "dataBytes": None,
        "image": None,
        "resumable": False,
        "createdAt": "2026-01-01T00:00:00Z",
        "expiresAt": "2026-02-01T00:00:00Z",
    }


async def test_a_snapshot_is_polled_until_ready(client):
    kyora, requests = client(lambda r, i: json(202 if i == 0 else 200, snap("creating" if i < 2 else "ready")))
    states = []
    ready = await kyora.snapshots.create(
        "sb_1", {"name": "base"}, interval=0.005, on_progress=lambda current: states.append(current.status)
    )
    assert ready.status == "ready"
    assert states == ["creating", "creating", "ready"]
    assert requests[0].json == {"name": "base"}
    assert "idempotency-key" not in requests[0].headers


async def test_a_restore_that_fails_is_destroyed(client):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"))
        if r.method == "DELETE":
            return json(204)
        return json(200, sandbox("sb_r", status="failed"))

    kyora, requests = client(handler)
    with pytest.raises(KyoraError) as caught:
        await kyora.snapshots.restore("snap_1", {"vcpus": 2}, interval=0.005)
    assert caught.value.code == "sandbox_ended"
    assert requests[0].json == {"vcpus": 2, "fromSnapshot": "snap_1"}
    assert (requests[-1].method, requests[-1].url.path) == ("DELETE", "/v1/sandboxes/sb_r")
    assert requests[0].headers["idempotency-key"].startswith("sdk-")
    assert caught.value.sandbox_id is None


async def test_a_restore_under_the_callers_key_that_fails_is_left_running_its_id_on_the_error(client):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"))
        return json(200, sandbox("sb_r", status="failed"))

    kyora, requests = client(handler)
    with pytest.raises(KyoraError) as caught:
        await kyora.snapshots.restore("snap_1", idempotency_key="job-42", interval=0.005)
    assert (caught.value.code, caught.value.sandbox_id) == ("sandbox_ended", "sb_r")
    assert requests[0].headers["idempotency-key"] == "job-42"
    assert "DELETE" not in [r.method for r in requests]


async def test_a_restore_under_the_callers_key_that_is_cancelled_is_left_running(client):
    calls = []
    kyora, requests = client(lambda r, i: json(201 if r.method == "POST" else 200, sandbox("sb_r", status="starting")))
    calls.append(
        asyncio.ensure_future(
            kyora.snapshots.restore(
                "snap_1", idempotency_key="job-42", interval=0.005, on_progress=lambda current: calls[0].cancel()
            )
        )
    )
    with pytest.raises(asyncio.CancelledError):
        await calls[0]
    await kyora.aclose()
    assert "DELETE" not in [r.method for r in requests]


async def test_a_restore_under_a_header_key_in_any_casing_sends_that_one_key_and_leaves_the_sandbox_running(client):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"))
        return json(200, sandbox("sb_r", status="failed"))

    kyora, requests = client(handler)
    with pytest.raises(KyoraError) as caught:
        await kyora.snapshots.restore("snap_1", headers={"IDEMPOTENCY-key": "job-42"}, interval=0.005)
    assert (caught.value.code, caught.value.sandbox_id) == ("sandbox_ended", "sb_r")
    assert requests[0].headers.get_list("idempotency-key") == ["job-42"]
    assert "DELETE" not in [r.method for r in requests]


async def test_a_restore_keeps_the_key_it_started_with_when_its_headers_change_under_it(client):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"))
        return json(200, sandbox("sb_r", status="failed"))

    headers = {"Idempotency-Key": "job-42"}
    kyora, requests = client(handler)
    with pytest.raises(KyoraError) as caught:
        await kyora.snapshots.restore(
            "snap_1", headers=headers, interval=0.005, on_progress=lambda current: headers.clear()
        )
    assert caught.value.sandbox_id == "sb_r"
    assert "DELETE" not in [r.method for r in requests]


async def test_a_restore_given_two_different_keys_sends_nothing(client):
    kyora, requests = client(lambda r, i: json(201, sandbox("sb_r")))
    with pytest.raises(ValueError, match="two different idempotency keys"):
        await kyora.snapshots.restore("snap_1", idempotency_key="job-42", headers={"Idempotency-Key": "job-43"})
    assert requests == []


@pytest.mark.parametrize("header", ["false", "true", None])
async def test_a_replay_callback_failure_cleans_up_only_an_owned_restore(client, header):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"), {"Idempotent-Replayed": header} if header else {})
        return json(204)

    async def stop(value):
        raise RuntimeError("stop")

    kyora, requests = client(handler)
    with pytest.raises(RuntimeError, match="stop"):
        await kyora.snapshots.restore("snap_1", idempotency_key="job-42", on_replayed=stop)
    await kyora.aclose()
    deleted = [("DELETE", "/v1/sandboxes/sb_r")] if header == "false" else []
    assert [(r.method, r.url.path) for r in requests] == [("POST", "/v1/sandboxes"), *deleted]


async def test_a_restore_under_the_callers_key_that_kyora_says_this_call_made_is_destroyed_when_it_fails(client):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"), {"idempotent-replayed": "false"})
        if r.method == "DELETE":
            return json(204)
        return json(200, sandbox("sb_r", status="failed"))

    kyora, requests = client(handler)
    seen = []
    with pytest.raises(KyoraError) as caught:
        await kyora.snapshots.restore("snap_1", idempotency_key="job-42", interval=0.005, on_replayed=seen.append)
    assert caught.value.code == "sandbox_ended"
    assert caught.value.sandbox_id is None
    assert seen == [False]
    assert (requests[-1].method, requests[-1].url.path) == ("DELETE", "/v1/sandboxes/sb_r")


@pytest.mark.parametrize("headers", [{"idempotent-replayed": "true"}, {}, {"idempotent-replayed": "maybe"}])
async def test_a_restore_under_the_callers_key_that_kyora_answers_as_replayed_or_doesnt_say_is_left_running(
    client, headers
):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"), headers)
        if r.method == "DELETE":
            return json(204)
        return json(200, sandbox("sb_r", status="failed"))

    kyora, requests = client(handler)
    with pytest.raises(KyoraError) as caught:
        await kyora.snapshots.restore("snap_1", idempotency_key="job-42", interval=0.005)
    assert (caught.value.code, caught.value.sandbox_id) == ("sandbox_ended", "sb_r")
    assert "DELETE" not in [r.method for r in requests]


async def test_a_restore_under_the_sdks_key_is_destroyed_when_it_fails_even_when_kyora_answers_it_as_replayed(client):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"), {"idempotent-replayed": "true"})
        if r.method == "DELETE":
            return json(204)
        return json(200, sandbox("sb_r", status="failed"))

    kyora, requests = client(handler)
    with pytest.raises(KyoraError):
        await kyora.snapshots.restore("snap_1", interval=0.005)
    assert requests[-1].method == "DELETE"


async def test_a_restore_that_replays_anothers_sandbox_under_the_same_key_never_destroys_it(client):
    gets = []

    def handler(r, i):
        if r.method == "POST":
            return json(201, sandbox("sb_r", status="starting"))
        if r.method == "DELETE":
            return json(204)
        gets.append(r)
        return json(200, sandbox("sb_r", status="running" if len(gets) == 1 else "starting"))

    kyora, requests = client(handler)
    first = await kyora.snapshots.restore("snap_1", idempotency_key="job-42", interval=0.005)
    assert first.status == "running"
    with pytest.raises(KyoraError, match="deadline") as caught:
        await kyora.snapshots.restore("snap_1", idempotency_key="job-42", interval=0.005, timeout=1)
    assert caught.value.sandbox_id == "sb_r"
    assert [r.headers["idempotency-key"] for r in requests if r.method == "POST"] == ["job-42", "job-42"]
    assert "DELETE" not in [r.method for r in requests]


async def test_wait_until_runnings_first_request_is_inside_its_deadline(client):
    kyora, _ = client(lambda r, i: hang())
    begun = time.monotonic()
    with pytest.raises(KyoraError, match="deadline"):
        await kyora.sandboxes.wait_until_running("sb_1", timeout=0.1)
    assert time.monotonic() - begun < 1


async def test_ports_and_tokens_reach_their_operations(client):
    token = {
        "id": "tok_1",
        "userId": "u_1",
        "name": "ci",
        "hint": "kyora_ab",
        "scopes": ["vms:exec"],
        "constraints": None,
        "source": "dashboard",
        "createdAt": "2026-01-01T00:00:00Z",
        "lastUsedAt": None,
        "expiresAt": None,
        "revokedAt": None,
        "scoped": False,
    }

    def handler(r, i):
        if r.url.path.endswith("/ports") and r.method == "GET":
            return json(200, {"ports": []})
        if "/tokens" in r.url.path and r.method == "GET":
            return json(200, {"tokens": [token], "capabilities": []})
        if r.method == "DELETE":
            return json(204)
        return json(201, {"token": "kyora_new", "record": token})

    kyora, requests = client(handler)
    assert await kyora.ports.list("sb_1") == []
    await kyora.ports.unexpose("sb_1", "web")
    assert (await kyora.tokens.list(org="acme"))[0].id == "tok_1"
    created = await kyora.tokens.create(
        {"name": "ci", "scopes": ["vms:exec"], "constraints": {"labels": {"ci": "1"}, "max_sandboxes": 2}}
    )
    assert created.token == "kyora_new"
    await kyora.tokens.delete("tok_1")
    assert [f"{r.method} {r.url.path}" for r in requests] == [
        "GET /v1/sandboxes/sb_1/ports",
        "DELETE /v1/sandboxes/sb_1/ports/web",
        "GET /v1/orgs/acme/tokens",
        "POST /v1/tokens",
        "DELETE /v1/tokens/tok_1",
    ]
    assert requests[3].json["constraints"] == {"labels": {"ci": "1"}, "maxSandboxes": 2}


async def test_pages_reach_their_operations(client):
    def handler(r, i):
        if r.method == "POST" and r.url.path.endswith("/login"):
            return json(200, {"loginUrl": "https://docs-site.example.test/login#once"})
        if r.method == "POST":
            return json(201, page("docs-site", "build/42/"))
        if r.method == "DELETE":
            return json(204)
        if r.url.path == "/v1/pages":
            return json(200, {"pages": [page("docs-site", "build/42/")]})
        return json(200, page("docs-site", "build/42/"))

    kyora, requests = client(handler)
    published = await kyora.pages.publish(
        {"name": "docs-site", "bucket": "site", "prefix": "build/42/", "public": True, "not_found": "missing.html"}
    )
    assert str(published.url) == "https://docs-site.example.test/"
    assert [listed.name for listed in await kyora.pages.list()] == ["docs-site"]
    assert (await kyora.pages.get("docs-site")).prefix == "build/42/"
    assert str((await kyora.pages.login("docs-site")).login_url) == "https://docs-site.example.test/login#once"
    assert await kyora.pages.delete("docs-site") is True
    assert [f"{r.method} {r.url.path}" for r in requests] == [
        "POST /v1/pages",
        "GET /v1/pages",
        "GET /v1/pages/docs-site",
        "POST /v1/pages/docs-site/login",
        "DELETE /v1/pages/docs-site",
    ]
    assert requests[0].json == {
        "name": "docs-site",
        "bucket": "site",
        "prefix": "build/42/",
        "public": True,
        "notFound": "missing.html",
    }


async def test_a_repointed_page_answers_200_with_its_new_prefix(client):
    kyora, _ = client(lambda r, i: json(200, page("docs-site", r.json["prefix"])))
    assert (
        await kyora.pages.publish({"name": "docs-site", "bucket": "site", "prefix": "build/43/"})
    ).prefix == "build/43/"


async def test_domains_reach_their_operations_for_a_port_name_or_a_page(client):
    def handler(r, i):
        if r.method == "POST":
            target = {"page": r.json["page"]} if "page" in r.json else {"label": r.json["label"]}
            return json(201, domain(r.json["hostname"], **target))
        if r.method == "DELETE":
            return json(204)
        if r.url.path == "/v1/domains":
            return json(200, {"domains": [domain("app.example.com", label="web")]})
        return json(200, domain("app.example.com", label="web"))

    kyora, requests = client(handler)
    assert (await kyora.domains.create("app.example.com", label="web")).label == "web"
    assert (await kyora.domains.create("docs.example.com", page="docs-site", dcv="txt")).page == "docs-site"
    assert [listed.hostname for listed in await kyora.domains.list()] == ["app.example.com"]
    assert (await kyora.domains.get("app.example.com")).status == "unverified"
    assert await kyora.domains.delete("app.example.com") is True
    assert [f"{r.method} {r.url.path}" for r in requests] == [
        "POST /v1/domains",
        "POST /v1/domains",
        "GET /v1/domains",
        "GET /v1/domains/app.example.com",
        "DELETE /v1/domains/app.example.com",
    ]
    assert requests[0].json == {"hostname": "app.example.com", "label": "web"}
    assert requests[1].json == {"hostname": "docs.example.com", "page": "docs-site", "dcv": "txt"}


async def test_a_domain_needs_exactly_one_of_label_and_page(client):
    kyora, requests = client(lambda r, i: json(201, domain("app.example.com", label="web")))
    with pytest.raises(TypeError):
        await kyora.domains.create("app.example.com")
    with pytest.raises(TypeError):
        await kyora.domains.create("app.example.com", label="web", page="docs-site")
    assert requests == []


async def test_a_delete_of_a_page_or_domain_that_is_already_gone_answers_false(client):
    kyora, _ = client(lambda r, i: error(404, "not_found"))
    assert await kyora.pages.delete("docs-site") is False
    assert await kyora.domains.delete("app.example.com") is False


async def test_other_errors_of_a_page_delete_are_raised(client):
    kyora, _ = client(lambda r, i: error(409, "page_changed"))
    with pytest.raises(KyoraError) as caught:
        await kyora.pages.delete("docs-site")
    assert (caught.value.code, caught.value.status) == ("page_changed", 409)


async def test_a_streamed_call_keeps_its_deadline_through_the_body(either):
    import httpx
    from fakes import Lines

    streams = []

    def handler(r, i):
        stream = Lines(["partial"], hang=True, broken=False)
        streams.append(stream)
        return httpx.Response(200, stream=stream)

    kyora, _ = either(handler)
    response = await kyora.call("pullFiles", path={"id": "sb_1"}, query={"path": ["/work"]}, timeout=1)
    begun = time.monotonic()
    with pytest.raises(KyoraError) as caught:
        await response.aread()
    assert caught.value.code == "timeout"
    assert time.monotonic() - begun < 1.5
    assert await released(streams[0])


async def test_closing_the_client_waits_for_an_upload_abort_still_running(client, small):
    deleted = []
    base = multipart(128 * KiB, stall=2)

    async def handler(r, i):
        if r.method == "DELETE":
            await asyncio.sleep(0.2)
            deleted.append(r.url.path)
            return json(204)
        return await base(r, i)

    kyora, _ = client(handler)
    with pytest.raises(KyoraError, match="deadline"):
        async with kyora:
            await kyora.files.upload_tar("sb_1", bytes(320 * KiB), timeout=0.3)
    assert deleted == ["/v1/sandboxes/sb_1/uploads/up_1"]


async def test_a_failed_upload_aborts_at_once_while_its_source_closes(client, small):
    closed = []
    big = bytes(160 * KiB)

    async def source():
        try:
            yield big
            yield big
        finally:
            await asyncio.sleep(1)
            closed.append(True)

    answer = multipart(128 * KiB, stall=1)
    kyora, requests = client(answer)
    begun = time.monotonic()
    with pytest.raises(KyoraError, match="deadline"):
        await kyora.files.upload_tar("sb_1", source(), timeout=0.3)
    assert time.monotonic() - begun < 1.2
    await asyncio.wait_for(answer.aborted.wait(), 0.8)
    assert requests[-1].method == "DELETE"
    assert closed == []
    await kyora.aclose()
    assert closed == [True]


async def test_a_stalled_on_progress_is_bounded_by_the_deadline(client):
    kyora, _ = client(lambda r, i: json(200, sandbox("sb_1", status="starting")))

    async def stalled(current):
        await hang()

    begun = time.monotonic()
    with pytest.raises(KyoraError, match="deadline"):
        await kyora.sandboxes.wait_until_running("sb_1", on_progress=stalled, timeout=0.1)
    assert time.monotonic() - begun < 1


async def test_a_restore_whose_on_progress_stalls_is_destroyed_at_the_deadline(client):
    def handler(r, i):
        if r.method == "POST":
            return json(202, sandbox("sb_r", status="starting"))
        if r.method == "DELETE":
            return json(204)
        return json(200, sandbox("sb_r", status="starting"))

    async def stalled(current):
        await hang()

    kyora, requests = client(handler)
    with pytest.raises(KyoraError, match="deadline"):
        await kyora.snapshots.restore("snap_1", on_progress=stalled, timeout=1)
    await kyora.aclose()
    assert [r.url.path for r in requests if r.method == "DELETE"] == ["/v1/sandboxes/sb_r"]


async def test_a_source_whose_finalizer_awaits_never_delays_the_error_or_the_abort(client, small):
    big = bytes(160 * KiB)

    async def source():
        try:
            yield big
            yield big
            await hang()
        finally:
            await asyncio.sleep(1)

    deleted = []
    base = multipart(128 * KiB)

    async def handler(r, i):
        if r.method == "DELETE":
            deleted.append(time.monotonic())
        return await base(r, i)

    kyora, _ = client(handler)
    begun = time.monotonic()
    with pytest.raises(KyoraError, match="deadline"):
        await kyora.files.upload_tar("sb_1", source(), timeout=0.3)
    assert time.monotonic() - begun < 1.2
    await asyncio.wait_for(base.aborted.wait(), 5)
    assert len(deleted) == 1 and deleted[0] - begun < 1.2
    await kyora.aclose()


async def test_a_body_whose_close_is_slow_never_delays_the_timeout(in_memory):
    import httpx
    from fakes import Lines

    class SlowClose(Lines):
        async def aclose(self) -> None:
            await asyncio.sleep(1)
            self.closed = True

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, stream=SlowClose(["partial"], hang=True, broken=False)))
    response = await kyora.call("pullFiles", path={"id": "sb_1"}, query={"path": ["/work"]}, timeout=0.3)
    begun = time.monotonic()
    with pytest.raises(KyoraError) as caught:
        await response.aread()
    assert caught.value.code == "timeout"
    assert time.monotonic() - begun < 0.8
    await kyora.aclose()


async def test_a_streamed_answer_nobody_reads_is_closed_at_its_deadline(client):
    import httpx
    from fakes import Lines

    streams = []

    def handler(r, i):
        stream = Lines(["partial"], hang=True, broken=False)
        streams.append(stream)
        return httpx.Response(200, stream=stream)

    kyora, _ = client(handler)
    response = await kyora.call("pullFiles", path={"id": "sb_1"}, query={"path": ["/work"]}, timeout=0.3)
    assert not streams[0].closed
    await asyncio.sleep(0.6)
    assert response.is_closed and await released(streams[0])


async def test_closing_the_client_never_waits_on_a_cleanup_that_ignores_cancellation(client, monkeypatch):
    from kyora import _http

    monkeypatch.setattr(_http, "CLEANUP_TIMEOUT", 0.1)
    monkeypatch.setattr(_http, "SETTLE", 0.1)
    enough, finished = asyncio.Event(), asyncio.Event()

    async def stubborn():
        while not enough.is_set():
            with contextlib.suppress(asyncio.CancelledError):
                await enough.wait()
        finished.set()

    kyora, _ = client(lambda r, i: json(200, {}))
    kyora.transport.cleanup(stubborn())
    await asyncio.wait_for(kyora.aclose(), 5)
    assert not finished.is_set()
    enough.set()
    await asyncio.wait_for(finished.wait(), 5)


async def test_closing_the_client_cancels_a_cleanup_that_goes_on_after_its_limit_once_more(client, monkeypatch):
    from kyora import _http

    monkeypatch.setattr(_http, "CLEANUP_TIMEOUT", 0.1)
    finished = []

    async def cleanup():
        with contextlib.suppress(asyncio.CancelledError):
            await hang()
        try:
            await hang()
        finally:
            finished.append(True)

    kyora, _ = client(lambda r, i: json(200, {}))
    kyora.transport.cleanup(cleanup())
    await kyora.aclose()
    assert finished == [True]


class CancelsAtTheEnd:
    """a JSON body that cancels `calls[0]` as its last byte is read"""

    def __init__(self, calls, body):
        self.calls = calls
        self.body = body

    def __call__(self, status):
        import httpx

        calls, body = self.calls, self.body

        class Body(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield body
                calls[0].cancel()

        return httpx.Response(status, headers={"content-type": "application/json"}, stream=Body())


async def test_an_upload_cancelled_as_kyora_opens_it_is_aborted(in_memory):
    import json as jsonlib

    calls = []
    opened = CancelsAtTheEnd(
        calls,
        jsonlib.dumps(
            {"uploadId": "up_1", "partSize": 32 * MiB, "maxPartBytes": 32 * MiB, "expiresAt": "2026-01-02T00:00:00Z"}
        ).encode(),
    )

    def handler(r, i):
        if r.url.path.endswith("/uploads"):
            return opened(201)
        return json(204)

    kyora, requests = in_memory(handler)
    calls.append(asyncio.ensure_future(kyora.files.upload_tar("sb_1", bytes(65 * MiB))))
    with pytest.raises(asyncio.CancelledError):
        await calls[0]
    await kyora.aclose()
    assert (requests[-1].method, requests[-1].url.path) == ("DELETE", "/v1/sandboxes/sb_1/uploads/up_1")


async def test_a_replayed_restore_cancelled_before_it_returns_never_destroys_the_sandbox(in_memory):
    import json as jsonlib

    calls = []
    replay = CancelsAtTheEnd(calls, jsonlib.dumps(sandbox("sb_r", status="starting")).encode())

    def handler(r, i):
        if r.method == "POST":
            return json(201, sandbox("sb_r", status="starting")) if i == 0 else replay(201)
        return json(204)

    kyora, requests = in_memory(handler)
    first = await kyora.snapshots.restore("snap_1", idempotency_key="job-42", wait=False)
    assert first.id == "sb_r"
    calls.append(asyncio.ensure_future(kyora.snapshots.restore("snap_1", idempotency_key="job-42", wait=False)))
    with pytest.raises(asyncio.CancelledError):
        await calls[0]
    await kyora.aclose()
    assert [r.method for r in requests] == ["POST", "POST"]


async def test_paths_of_pathlib(client):
    archive = pack_files([FileInput("a.txt", b"a")])
    kyora, requests = client(lambda r, i: httpx.Response(200, content=archive))
    assert await kyora.files.read("sb_1", PurePosixPath("/work/a.txt")) == b"a"
    assert requests[0].url.params["path"] == "/work/a.txt"


NAMED = {
    "exec.run": (lambda kyora, id: kyora.exec.run(id, {"cmd": ["x"]}), "execCommand: id", "/v1/sandboxes/7/exec"),
    "exec.attach": (
        lambda kyora, id: kyora.exec.attach("sb_1", id),
        "attachExec: execId",
        "/v1/sandboxes/sb_1/execs/7/stream",
    ),
    "upload": (lambda kyora, id: kyora.files.upload(id, {"a": b"x"}), "pushFiles: id", "/v1/sandboxes/7/files"),
    "download": (lambda kyora, id: kyora.files.download(id, ["/a"]), "pullFiles: id", "/v1/sandboxes/7/files"),
    "snapshot": (lambda kyora, id: kyora.snapshots.create(id), "createSnapshot: id", "/v1/sandboxes/7/snapshots"),
    "bucket": (
        lambda kyora, id: kyora.storage.objects.put(id, "k", b"x"),
        "putObject: name",
        "/v1/storage/buckets/7/o/k",
    ),
    "key": (
        lambda kyora, id: kyora.storage.objects.put("b", id, chunks(3)),
        "putObject: objectKey",
        "/v1/storage/buckets/b/o/7",
    ),
}


@pytest.mark.parametrize("call", NAMED)
async def test_an_id_that_is_none_is_missing_and_an_int_is_its_text(client, call):
    send, missing, path = NAMED[call]
    kyora, requests = client(lambda r, i: error(404, "not_found"))
    with pytest.raises(KyoraError, match=f"^{missing} is required$") as raised:
        await send(kyora, None)
    assert raised.value.code == "invalid_request" and requests == []
    with pytest.raises(KyoraError) as raised:
        await send(kyora, 7)
    assert raised.value.code == "not_found" and [r.url.path for r in requests] == [path]


async def test_paths_of_a_download_are_sent_as_text(client):
    kyora, requests = client(lambda r, i: httpx.Response(200, content=pack_files([FileInput("a.txt", b"a")])))
    await kyora.files.download("sb_1", [7, None])
    assert requests[0].url.params.get_list("path") == ["7", "None"]


@pytest.mark.parametrize("source", ["async", "iterable"])
async def test_a_stream_of_pieces_of_any_size_arrives_in_order(client, source):
    sizes = [1, 0, 70_000, MiB - 1, 2, 3 * MiB + 1, 0, 65_537, 17]
    pieces = [bytes([number + 1]) * size for number, size in enumerate(sizes)]

    async def stream():
        for piece in pieces:
            yield piece

    kyora, requests = client(multipart(32 * MiB))
    await kyora.files.upload_tar("sb_1", stream() if source == "async" else iter(pieces))
    assert [r.body for r in requests] == [b"".join(pieces)]


@pytest.mark.parametrize("ends", ["error", "cancel"])
async def test_a_stream_that_breaks_off_between_small_pieces_is_closed_once_and_nothing_is_sent(client, ends):
    closed, waits, mine = [], asyncio.Event(), ValueError("mine")

    async def stream():
        try:
            for _ in range(3):
                yield b"x" * 1000
            waits.set()
            if ends == "cancel":
                await asyncio.sleep(60)
            raise mine
        finally:
            closed.append(True)

    kyora, requests = client(multipart(32 * MiB))
    upload = asyncio.ensure_future(kyora.files.upload_tar("sb_1", stream()))
    await waits.wait()
    if ends == "cancel":
        upload.cancel()
    with pytest.raises(asyncio.CancelledError if ends == "cancel" else ValueError) as raised:
        await upload
    assert ends == "cancel" or raised.value is mine
    assert closed == [True] and requests == []
