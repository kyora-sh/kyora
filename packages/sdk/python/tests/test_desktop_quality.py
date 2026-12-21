import pytest
from fakes import json


@pytest.mark.anyio
async def test_desktop_quality_keeps_the_revision_and_never_opens_a_link(client):
    revision = "a" * 32
    requested = {"preset": "custom", "maxFps": 15, "maxMbps": 4}
    kyora, requests = client(lambda r, i: json(200, {"requested": requested, "applied": None, "revision": revision}))
    current = await kyora.sandboxes.desktop_quality("sb_1")
    assert current.applied is None
    await kyora.sandboxes.set_desktop_quality("sb_1", {"requested": requested, "revision": current.revision})
    assert [(r.method, r.url.path) for r in requests] == [
        (m, "/v1/sandboxes/sb_1/desktop/quality") for m in ("GET", "PUT")
    ]
    assert requests[1].json == {"requested": requested, "revision": revision}
