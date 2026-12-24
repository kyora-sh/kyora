from email.utils import formatdate

import httpx
import pytest
from fakes import error, json

from kyora import AsyncKyora, ConflictError, KyoraError, LimitError, TransientError
from kyora._errors import classify, from_response, retry_after_seconds

pytestmark = pytest.mark.anyio


def answer(response):
    return from_response(
        "op", response.status_code, response.content.decode(), response.headers.get("retry-after"), 1_000.0
    )


def test_class_and_retryability_come_from_the_catalog():
    assert classify("waking", 503) == ("transient", True)
    assert classify("quota_exceeded", 429) == ("limit", False)
    assert classify("name_taken", 409) == ("conflict", False)
    assert classify("unauthorized", 401) == ("auth", False)
    assert classify("not_found", 404) == ("not_found", False)
    assert classify("invalid_request", 400) == ("invalid", False)


def test_a_list_of_statuses_makes_a_code_retryable_only_after_those():
    assert classify("download_failed", 502)[1] is True
    assert classify("download_failed", 400)[1] is False
    assert classify("egress_unavailable", 503)[1] is True
    assert classify("egress_unavailable", 501)[1] is False


def test_a_code_newer_than_the_catalog_is_taken_by_its_status():
    assert classify("brand_new_code", 503) == ("transient", True)
    assert classify("brand_new_code", 429) == ("transient", True)
    assert classify("brand_new_code", 409) == ("conflict", False)
    assert classify("brand_new_code", 403) == ("auth", False)
    assert classify("brand_new_code", 500) == ("unavailable", False)


@pytest.mark.parametrize("code", ["timeout", "network_error", "bad_response", "stream_lost", "exec_error"])
def test_server_codes_matching_local_errors_use_their_status(code):
    failure = answer(error(401, code))
    assert (failure.code, failure.class_, failure.retryable) == (code, "auth", False)


async def test_server_timeout_code_on_503_is_retryable(client):
    kyora, requests = client(lambda r, i: error(503, "timeout") if i == 0 else json(200, {"ok": True}))
    assert await kyora.call("getMe") == {"ok": True}
    assert len(requests) == 2


def test_reads_code_message_retryable_and_retry_after_from_the_body():
    failure = answer(error(503, "no_capacity", {"retryable": True, "retryAfterMs": 1500}, {"retry-after": "2"}))
    assert isinstance(failure, TransientError)
    assert (failure.code, failure.status, failure.class_, failure.retryable) == ("no_capacity", 503, "transient", True)
    assert failure.retry_after == 1.5
    assert failure.operation == "op"
    assert "no_capacity happened" in str(failure)


def test_a_transient_code_the_answer_calls_final_is_a_limit_not_transient():
    final = answer(error(503, "no_capacity", {"retryable": False}))
    assert isinstance(final, LimitError)
    assert (final.code, final.status, final.class_, final.retryable) == ("no_capacity", 503, "limit", False)
    again = answer(error(503, "no_capacity", {"retryable": True}))
    assert isinstance(again, TransientError)
    assert answer(error(409, "name_taken", {"retryable": False})).class_ == "conflict"


def test_falls_back_to_retry_after_then_to_the_catalog():
    assert answer(error(503, "rate_limited", {}, {"retry-after": "3"})).retry_after == 3
    assert answer(error(503, "waking", {"retryable": False})).retryable is False


def test_an_answer_without_a_json_body_is_still_an_error_with_a_status():
    import httpx

    failure = answer(httpx.Response(502, text="<html>bad gateway</html>"))
    assert (failure.code, failure.class_, failure.retryable) == ("http_502", "transient", True)
    assert failure.message == "op: HTTP 502"


def test_retry_after_as_an_http_date():
    assert retry_after_seconds(formatdate(10.0, usegmt=True), 4.0) == 6.0
    assert retry_after_seconds("soon", 0) is None
    assert retry_after_seconds(None, 0) is None


async def test_errors_are_subclasses_by_class(client):
    kyora, _ = client(lambda r, i: error(429, "sandbox_limit"))
    with pytest.raises(LimitError) as caught:
        await kyora.sandboxes.create()
    assert isinstance(caught.value, KyoraError)
    assert not isinstance(caught.value, ConflictError)


async def test_a_404_on_delete_is_false_not_an_error(client):
    kyora, _ = client(lambda r, i: error(404, "not_found") if r.url.path.endswith("/sb_gone") else json(204))
    assert await kyora.sandboxes.delete("sb_gone") is False
    assert await kyora.sandboxes.delete("sb_here") is True


@pytest.mark.parametrize("url", ["kyora.test", "ftp://kyora.test"])
async def test_a_base_url_that_is_none(url):
    async with AsyncKyora(token="kyora_test", base_url=url) as kyora:
        with pytest.raises(TransientError, match=f"^getMe: can't reach {url} ") as caught:
            await kyora.call("getMe")
    assert caught.value.code == "network_error"


async def test_how_long_an_answer_took(client):
    kyora, _ = client(lambda r, i: httpx.Response(200, content=b"x"))
    response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    await response.aread()
    assert 0 < response.elapsed.total_seconds() < 5
