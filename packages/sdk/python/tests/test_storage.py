import asyncio
import contextlib
import gc
import threading
import time
import weakref

import httpx
import pytest
from fakes import error, hang, json, ndjson

from kyora import AsyncKyora, Kyora, KyoraError, ObjectInfo, Retry

pytestmark = pytest.mark.anyio
KiB = 1024


@pytest.fixture
def small(monkeypatch):
    """objects past 256 KiB go up in parts, so a multipart upload needs no large copies"""
    from kyora import _client

    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 256 * KiB)


def bucket(name):
    return {"name": name, "region": "eu", "createdAt": "2026-01-01T00:00:00Z"}


def obj(key):
    return {"key": key, "size": 1, "etag": "e", "lastModified": "x"}


def route(request):
    """a request's method, path and query, its parameters sorted"""
    query = "&".join(sorted(request.url.query.decode().split("&")))
    return f"{request.method} {request.url.raw_path.decode().split('?')[0]}{'?' + query if query else ''}"


def cors(origins):
    return {
        "bucket": "site",
        "origins": origins,
        "methods": [],
        "allowedHeaders": [],
        "exposeHeaders": [],
        "maxAgeSeconds": 0,
    }


def key(**extra):
    return {
        "id": "sk_1",
        "hint": "h",
        "bucket": "site",
        "prefix": "",
        "access": "read",
        "createdAt": "2026-01-01T00:00:00Z",
        "expiresAt": "2026-02-01T00:00:00Z",
        "lastUsedAt": None,
        **extra,
    }


async def test_buckets_cors_keys_audit_and_presign_reach_their_operations(client):
    def answer(r, i):
        path = r.url.path
        if path.endswith("/cors"):
            return json(200, cors(["https://example.com"] if r.method == "PUT" else []))
        if path.endswith("/presign"):
            signed = {"url": "https://signed.example.test/o", "method": "PUT", "key": "a.txt"}
            return json(201, {**signed, "expiresAt": "2026-01-01T00:00:00Z", "headers": {}})
        if path == "/v1/storage/keys":
            return json(200, {"keys": [key()]}) if r.method == "GET" else json(201, key(key="secret"))
        if path.startswith("/v1/storage/keys/"):
            return json(200, {"id": "sk_1", "revoked": True})
        if path == "/v1/storage/audit":
            return json(200, {"events": []})
        if path == "/v1/storage/buckets":
            return (
                json(200, {"buckets": [bucket("site")], "limit": 10})
                if r.method == "GET"
                else json(201, bucket("site"))
            )
        return json(200, bucket("site"))

    kyora, requests = client(answer)
    assert [b.name for b in await kyora.storage.buckets.list()] == ["site"]
    await kyora.storage.buckets.create("site", region="eu")
    await kyora.storage.buckets.get("site")
    await kyora.storage.buckets.cors("site")
    assert (await kyora.storage.buckets.set_cors("site", ["https://example.com"])).origins == ["https://example.com"]
    await kyora.storage.buckets.clear_cors("site")
    signed = await kyora.storage.objects.presign("site", {"key": "a.txt", "method": "PUT", "ttl_seconds": 60})
    assert str(signed.url) == "https://signed.example.test/o"
    assert [k.id for k in await kyora.storage.keys.list()] == ["sk_1"]
    assert (await kyora.storage.keys.create({"bucket": "site", "prefix": "build/", "access": "read"})).key == "secret"
    assert (await kyora.storage.keys.revoke("sk_1")).revoked is True
    assert await kyora.storage.audit(limit=5) == []
    assert [route(r) for r in requests] == [
        "GET /v1/storage/buckets",
        "POST /v1/storage/buckets",
        "GET /v1/storage/buckets/site",
        "GET /v1/storage/buckets/site/cors",
        "PUT /v1/storage/buckets/site/cors",
        "DELETE /v1/storage/buckets/site/cors",
        "POST /v1/storage/buckets/site/presign",
        "GET /v1/storage/keys",
        "POST /v1/storage/keys",
        "DELETE /v1/storage/keys/sk_1",
        "GET /v1/storage/audit?limit=5",
    ]
    assert requests[1].json == {"name": "site", "region": "eu"}
    assert requests[4].json == {"origins": ["https://example.com"]}
    assert requests[6].json == {"key": "a.txt", "method": "PUT", "ttlSeconds": 60}
    assert requests[8].json == {"bucket": "site", "prefix": "build/", "access": "read"}


async def test_a_bucket_goes_to_the_clients_region_unless_the_create_names_one(client):
    kyora, requests = client(lambda r, i: json(201, bucket("site")), region="eu")
    await kyora.storage.buckets.create("site")
    await kyora.storage.buckets.create("site", region="us")
    assert [r.json for r in requests] == [{"name": "site", "region": "eu"}, {"name": "site", "region": "us"}]


async def test_force_must_be_boolean_before_sending_a_bucket_delete(client):
    finished = {"name": "site", "deleted": True, "objectsDeleted": 0, "done": True}
    kyora, requests = client(lambda r, i: json(200, finished))
    with pytest.raises(TypeError):
        await kyora.storage.buckets.delete("site", force="false")
    assert requests == []


async def test_bucket_deletion_shares_one_client_timeout_across_progress_responses(client):
    async def handler(r, i):
        await asyncio.sleep(0.02)
        if i < 10:
            return json(202, {"name": "site", "deleted": False, "objectsDeleted": 1, "done": False, "message": "more"})
        return json(200, {"name": "site", "deleted": True, "objectsDeleted": 0, "done": True})

    kyora, _ = client(handler, timeout=0.1)
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.buckets.delete("site", force=True)
    assert caught.value.code == "timeout"


async def test_a_forced_bucket_delete_is_called_again_until_kyora_answers_it_deleted_counting_every_object(client):
    progress = {"name": "site", "deleted": False, "objectsDeleted": 1000, "done": False, "message": "more"}
    finished = {"name": "site", "deleted": True, "objectsDeleted": 7, "done": True}
    kyora, requests = client(lambda r, i: json(202, progress) if i < 2 else json(200, finished))
    answer = await kyora.storage.buckets.delete("site", force=True)
    assert answer.model_dump(by_alias=True) == {**finished, "objectsDeleted": 2007}
    assert [route(r) for r in requests] == ["DELETE /v1/storage/buckets/site?force=true"] * 3


async def test_a_bucket_delete_without_force_sends_no_force_and_a_non_empty_bucket_is_an_error(client):
    kyora, requests = client(lambda r, i: error(409, "bucket_not_empty"))
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.buckets.delete("site")
    assert caught.value.code == "bucket_not_empty"
    assert [route(r) for r in requests] == ["DELETE /v1/storage/buckets/site"]


async def test_objects_are_listed_page_by_page_keys_with_slashes_kept(client):
    def answer(r, i):
        if r.url.params.get("cursor"):
            return json(200, {"objects": [obj("b/2")], "prefixes": [], "cursor": None})
        return json(200, {"objects": [obj("b/1")], "prefixes": ["b/c/"], "cursor": "c1"})

    kyora, requests = client(answer)
    page = await kyora.storage.objects.list("site", prefix="b/", limit=1)
    assert ([o.key for o in page.items], page.next_cursor, page.prefixes) == (["b/1"], "c1", ["b/c/"])
    assert [o.key async for o in kyora.storage.objects.iterate("site", prefix="b/")] == ["b/1", "b/2"]
    assert [route(r) for r in requests] == [
        "GET /v1/storage/buckets/site/o?limit=1&prefix=b%2F",
        "GET /v1/storage/buckets/site/o?prefix=b%2F",
        "GET /v1/storage/buckets/site/o?cursor=c1&prefix=b%2F",
    ]


async def test_get_get_stream_head_and_delete_reach_the_object(client):
    info = {"content-length": "5", "etag": '"abc"', "content-type": "text/plain", "last-modified": "Wed, 28 Oct 2026"}

    def answer(r, i):
        if r.method == "HEAD":
            return httpx.Response(200, headers=info)
        if r.method == "DELETE":
            return json(204)
        return httpx.Response(200, content=b"hello", headers={"content-type": "text/plain"})

    kyora, requests = client(answer)
    assert await kyora.storage.objects.get("site", "dir/a b.txt") == b"hello"
    async with await kyora.storage.objects.get_stream("site", "dir/a b.txt") as stream:
        assert b"".join([chunk async for chunk in stream]) == b"hello"
    assert await kyora.storage.objects.head("site", "dir/a b.txt") == ObjectInfo(
        5, '"abc"', "text/plain", info["last-modified"]
    )
    assert await kyora.storage.objects.delete("site", "dir/a b.txt") is None
    assert [route(r) for r in requests] == [
        f"{method} /v1/storage/buckets/site/o/dir/a%20b.txt" for method in ("GET", "GET", "HEAD", "DELETE")
    ]


async def test_a_head_with_an_invalid_content_length_is_a_bad_response(client):
    kyora, requests = client(lambda r, i: httpx.Response(200, headers={"content-length": "unknown"}))
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.objects.head("site", "index.html")
    assert (caught.value.code, caught.value.status, caught.value.operation) == ("bad_response", 200, "headObject")
    assert len(requests) == 1


async def test_an_invalid_content_length_returned_by_the_transport_is_a_bad_response(in_memory):
    kyora, _ = in_memory(lambda r, i: httpx.Response(200, headers={"content-length": "unknown"}))
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.objects.head("site", "index.html")
    assert (caught.value.code, caught.value.status, caught.value.operation) == ("bad_response", 200, "headObject")


async def test_a_missing_object_is_a_not_found_error_on_get_and_on_head(client):
    kyora, _ = client(lambda r, i: httpx.Response(404) if r.method == "HEAD" else error(404, "not_found"))
    for read in (kyora.storage.objects.get, kyora.storage.objects.head):
        with pytest.raises(KyoraError) as caught:
            await read("site", "gone")
        assert (caught.value.code, caught.value.status) == ("not_found", 404)


async def test_a_small_object_goes_up_in_one_put_with_its_content_type(client):
    kyora, requests = client(lambda r, i: json(200, {"key": "a.txt", "size": 5, "etag": "e"}))
    answer = await kyora.storage.objects.put("site", "a.txt", "hello", content_type="text/plain")
    assert (answer.key, answer.size, answer.etag) == ("a.txt", 5, "e")
    assert [route(r) for r in requests] == ["PUT /v1/storage/buckets/site/o/a.txt"]
    assert requests[0].headers["content-type"] == "text/plain"
    assert requests[0].body == b"hello"


def multipart(max_part_bytes=128 * KiB, max_parts=10000, fail_parts=False):
    def answer(r, i):
        params = r.url.params
        if r.method == "POST" and "uploads" in params:
            start = {"key": "big", "uploadId": "up_1", "maxPartBytes": max_part_bytes, "maxParts": max_parts}
            return json(201, start)
        if r.method == "PUT":
            if fail_parts:
                return error(400, "invalid_request")
            return json(200, {"partNumber": int(params["partNumber"]), "etag": f"e{params['partNumber']}"})
        if r.method == "DELETE":
            return json(204)
        return json(200, {"key": "big", "size": 1, "etag": "e-3"})

    return answer


@pytest.mark.parametrize("receipt", [{}, {"partNumber": 2, "etag": "wrong"}, {"partNumber": 1, "etag": ""}])
async def test_a_bad_part_receipt_aborts_before_sending_more_data(client, small, receipt):
    normal = multipart()
    kyora, requests = client(lambda r, i: json(200, receipt) if r.method == "PUT" else normal(r, i))
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.objects.put("site", "big", bytes(512 * KiB))
    assert caught.value.code == "bad_response"
    assert [r.method for r in requests] == ["POST", "PUT", "DELETE"]


async def test_an_empty_upload_id_never_triggers_an_unscoped_write_or_delete(client, small):
    def handler(r, i):
        if r.method == "POST":
            return json(201, {"key": "big", "uploadId": "", "maxPartBytes": 256 * KiB, "maxParts": 10000})
        return error(400, "invalid_request")

    kyora, requests = client(handler)
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.objects.put("site", "big", bytes(257 * KiB))
    assert caught.value.code == "bad_response"
    assert [route(r) for r in requests] == ["POST /v1/storage/buckets/site/o/big?uploads="]


@pytest.mark.parametrize("content_type", [None, "video/mp4"])
async def test_multipart_content_type_follows_single_put_precedence(client, small, content_type):
    kyora, requests = client(multipart())
    headers = {"Content-Type": "text/plain", "X-Example": "value"}
    await kyora.storage.objects.put("site", "big", bytes(257 * KiB), headers=headers, content_type=content_type)
    assert requests[0].headers.get_list("content-type") == [content_type or "application/octet-stream"]
    assert requests[0].headers["x-example"] == "value"


async def test_a_large_object_goes_up_in_parts_and_is_completed(client, small):
    kyora, requests = client(multipart())
    chunks = [b"x" * (100 * KiB)] * 2 + [b"y" * (56 * KiB + 1)]
    assert (await kyora.storage.objects.put("site", "big", iter(chunks), content_type="video/mp4")).etag == "e-3"
    assert [route(r) for r in requests] == [
        "POST /v1/storage/buckets/site/o/big?uploads=",
        "PUT /v1/storage/buckets/site/o/big?partNumber=1&uploadId=up_1",
        "PUT /v1/storage/buckets/site/o/big?partNumber=2&uploadId=up_1",
        "PUT /v1/storage/buckets/site/o/big?partNumber=3&uploadId=up_1",
        "POST /v1/storage/buckets/site/o/big?uploadId=up_1",
    ]
    assert requests[0].headers["content-type"] == "video/mp4"
    assert [len(r.body) for r in requests[1:4]] == [128 * KiB, 128 * KiB, 1]
    assert requests[-1].json == {"parts": [{"partNumber": n, "etag": f"e{n}"} for n in (1, 2, 3)]}


async def test_a_view_of_wider_items_goes_up_byte_for_byte(client, small):
    kyora, requests = client(multipart())
    data = bytes(range(256)) * 1025
    await kyora.storage.objects.put("site", "big", memoryview(bytearray(data)).cast("I"))
    assert b"".join(r.body for r in requests if r.method == "PUT") == data


async def test_a_failed_part_aborts_the_multipart_upload(client, small):
    kyora, requests = client(multipart(fail_parts=True))
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.objects.put("site", "big", bytes(512 * KiB), headers={"x-scope": "test"})
    assert caught.value.code == "invalid_request"
    assert route(requests[-1]) == "DELETE /v1/storage/buckets/site/o/big?uploadId=up_1"
    assert requests[-1].headers["x-scope"] == "test"


async def test_an_upload_past_kyoras_part_count_is_refused_and_aborted(client, small):
    kyora, requests = client(multipart(max_part_bytes=64 * KiB, max_parts=2))
    with pytest.raises(KyoraError) as caught:
        await kyora.storage.objects.put("site", "big", bytes(512 * KiB))
    assert (caught.value.code, caught.value.status) == ("invalid_request", 0)
    assert len([r for r in requests if r.method == "PUT"]) == 2
    assert route(requests[-1]) == "DELETE /v1/storage/buckets/site/o/big?uploadId=up_1"


def test_the_blocking_client_reaches_storage_too(serve):
    def answer(r, i):
        if r.method == "HEAD":
            return httpx.Response(200, headers={"content-length": "2"})
        if r.url.path.endswith("/o"):
            return json(200, {"objects": [obj("a")], "prefixes": [], "cursor": None})
        return httpx.Response(200, content=b"hi")

    fake = serve(answer)
    with Kyora(token="kyora_test", base_url=fake.url, retry=Retry(base_delay=0.001, max_delay=0.005)) as kyora:
        assert [o.key for o in kyora.storage.objects.iterate("site")] == ["a"]
        assert kyora.storage.objects.get("site", "a") == b"hi"
        with kyora.storage.objects.get_stream("site", "a") as stream:
            assert b"".join(stream) == b"hi"
        assert kyora.storage.objects.head("site", "a").size == 2


async def test_a_source_is_not_asked_again_after_its_end(client):
    class Queue:
        """like one that reads a queue up to a sentinel, and would wait for ever after it"""

        def __init__(self):
            self.left = [b"one", b"two", None]

        def __aiter__(self):
            return self

        async def __anext__(self):
            if not self.left:
                await hang()
            chunk = self.left.pop(0)
            if chunk is None:
                raise StopAsyncIteration
            return chunk

    kyora, requests = client(lambda r, i: json(200, {"key": "k", "etag": "e", "size": 6}))
    await asyncio.wait_for(kyora.storage.objects.put("b", "k", Queue()), 5)
    assert [r.body for r in requests] == [b"onetwo"]


class Parts(httpx.AsyncByteStream):
    def __init__(self, body):
        self.body = body

    def __aiter__(self):
        return self.body()


def ending(how):
    """an answer whose body ends in an error"""
    if how == "damaged":
        return httpx.Response(200, headers={"content-encoding": "gzip"}, stream=httpx.ByteStream(b"no gzip"))
    return ndjson(["some"], hang=how == "deadline", broken=how == "broken")


@pytest.mark.parametrize("opens", ["get_stream", "download_tar"])
@pytest.mark.parametrize("how", ["deadline", "broken", "damaged"])
async def test_an_error_that_ended_a_download_comes_again_at_every_read(either, how, opens):
    kyora, _ = either(lambda r, i: ending(how))
    options = {"timeout": 2} if how == "deadline" else {}
    if opens == "get_stream":
        stream = await kyora.storage.objects.get_stream("b", "k", **options)
    else:
        stream = await kyora.files.download_tar("sb_1", ["a"], **options)
    for _ in range(3):
        with pytest.raises(KyoraError) as caught:
            [chunk async for chunk in stream]
        assert caught.value.code == ("timeout" if how == "deadline" else "network_error")
    await stream.aclose()
    assert [chunk async for chunk in stream] == []


async def test_after_an_error_of_the_callers_own_client_a_download_stays_broken(in_memory):
    class Mine(Exception):
        pass

    async def body():
        yield b"some"
        raise Mine

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, content=body()))
    stream = await kyora.storage.objects.get_stream("b", "k")
    with pytest.raises(Mine):
        [chunk async for chunk in stream]
    for _ in range(2):
        with pytest.raises(KyoraError, match="the answer broke off \\(Mine\\)"):
            await anext(stream)


@pytest.mark.parametrize("headers", [{}, {"content-encoding": "identity"}], ids=["as it is", "decoded"])
async def test_a_second_reader_is_refused_and_the_first_reads_on(client, headers):
    go = asyncio.Event()

    async def body():
        yield b"some"
        await go.wait()
        yield b" more"

    kyora, _ = client(lambda r, i: httpx.Response(200, headers=headers, stream=Parts(body)))
    stream = await kyora.storage.objects.get_stream("b", "k")
    assert await anext(stream) == b"some"
    first = asyncio.ensure_future(anext(stream))
    await asyncio.sleep(0)
    with pytest.raises(KyoraError, match="is being read already"):
        await anext(stream)
    go.set()
    assert await first + b"".join([chunk async for chunk in stream]) == b" more"


@pytest.mark.parametrize("headers", [{}, {"content-encoding": "identity"}], ids=["as it is", "decoded"])
@pytest.mark.parametrize("left", ["held", "collected", "collected after the deadline"])
def test_a_read_left_on_a_closed_loop_never_makes_a_short_file(serve, headers, left):
    go = threading.Event()

    async def body():
        yield b"some"
        while not go.is_set():
            await asyncio.sleep(0.01)
        yield b" more"

    url = serve(lambda r, i: httpx.Response(200, headers=headers, stream=Parts(body))).url
    kyora = AsyncKyora(token="kyora_test", base_url=url)

    async def begin():
        stream = await kyora.storage.objects.get_stream("b", "k", timeout=2 if "deadline" in left else None)
        assert await anext(stream) == b"some"
        read = asyncio.ensure_future(anext(stream))
        await asyncio.sleep(0)
        return stream, read

    async def rest():
        for _ in range(2):
            with pytest.raises(KyoraError, match="is being read already" if left == "held" else "the answer broke off"):
                [chunk async for chunk in stream]
        await kyora.aclose()

    loop = asyncio.new_event_loop()
    stream, read = loop.run_until_complete(begin())
    loop.close()
    if left != "collected after the deadline":
        go.set()
    # " more" or the deadline comes, and nobody is there to take it
    if left == "held":
        time.sleep(0.2)
    else:
        gone, read = weakref.ref(read), None
        until = time.monotonic() + 10
        while gone() is not None and time.monotonic() < until:
            time.sleep(0.01)
            gc.collect()
        assert gone() is None
    asyncio.run(rest())
    go.set()


@pytest.mark.parametrize("opens", ["get_stream", "download_tar"])
async def test_a_download_whose_read_was_cancelled_never_makes_a_short_file(either, opens):
    kyora, _ = either(lambda r, i: ending("deadline"))
    if opens == "get_stream":
        stream = await kyora.storage.objects.get_stream("b", "k")
    else:
        stream = await kyora.files.download_tar("sb_1", ["a"])
    assert await anext(stream)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(anext(stream), 0.1)
    for _ in range(2):
        with pytest.raises(KyoraError, match="the answer broke off") as caught:
            [chunk async for chunk in stream]
        assert caught.value.code == "network_error"
    await stream.aclose()
    assert [chunk async for chunk in stream] == []


@pytest.mark.parametrize("how", ["deadline", "broken", "damaged", "their own"])
async def test_a_download_that_ended_in_an_error_leaves_nothing_behind(in_memory, how):
    async def body():
        yield b"some"
        raise ValueError

    kyora, _ = in_memory(lambda r, i: httpx.Response(200, content=body()) if how == "their own" else ending(how))
    stream = await kyora.storage.objects.get_stream("b", "k", timeout=2 if how == "deadline" else None)
    gc.collect()
    gc.disable()
    try:
        for _ in range(3):
            with contextlib.suppress(KyoraError, ValueError):
                [chunk async for chunk in stream]
        left = weakref.ref(stream)
        del stream
        await asyncio.sleep(0)
        assert left() is None
    finally:
        gc.enable()


def test_an_error_that_ended_a_blocking_download_comes_again(serve):
    with Kyora(token="kyora_test", base_url=serve(lambda r, i: ending("broken")).url) as kyora:
        stream = kyora.storage.objects.get_stream("b", "k")
        for _ in range(3):
            with pytest.raises(KyoraError) as caught:
                list(stream)
            assert caught.value.code == "network_error"
