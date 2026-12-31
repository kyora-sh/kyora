import asyncio
import gzip
import platform
import socket
import ssl
import struct
import sys

import httpx
import pytest
from fakes import sandbox

from kyora import AsyncKyora, Kyora, KyoraError

pytestmark = pytest.mark.anyio
SUBJECT_HASH = "a91d1f5b.0"  # openssl x509 -subject_hash of `authority`
VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"]
ANSWER = httpx.Response(200, json=sandbox("sb_1")).content
OK = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: %d\r\n\r\n%s" % (len(ANSWER), ANSWER)


@pytest.fixture(autouse=True)
def environment(monkeypatch):
    for name in VARIABLES:
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.lower(), raising=False)
    return monkeypatch


@pytest.fixture
async def listen(anyio_backend):
    """a server that speaks with `talk`; its port"""
    servers = []

    async def make(talk, tls=None):
        async def serve(reader, writer):
            try:
                await talk(reader, writer)
            except (ConnectionError, asyncio.IncompleteReadError):
                pass
            finally:
                writer.close()

        servers.append(await asyncio.start_server(serve, "127.0.0.1", 0, ssl=tls))
        return servers[-1].sockets[0].getsockname()[1]

    yield make
    for server in servers:
        server.close()


@pytest.fixture
def authority():
    if (sys.platform, platform.machine()) in [("darwin", "x86_64"), ("win32", "ARM64")]:
        pytest.skip("trustme needs cryptography, which has no wheel here")
    import trustme

    return trustme.CA(organization_name="kyora", organization_unit_name="tests")


def tls_of(authority, name):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    authority.issue_cert(name).configure_cert(context)
    return context


async def get(kind, base_url):
    if kind is AsyncKyora:
        async with AsyncKyora(token="kyora_test", base_url=base_url, retry=False) as kyora:
            return (await kyora.sandboxes.get("sb_1", timeout=5)).id

    def blocking():
        with Kyora(token="kyora_test", base_url=base_url, retry=False) as kyora:
            return kyora.sandboxes.get("sb_1", timeout=5).id

    return await asyncio.to_thread(blocking)


def recorder(heads):
    async def talk(reader, writer):
        heads.append((await reader.readuntil(b"\r\n\r\n")).decode())
        writer.write(OK)
        await writer.drain()

    return talk


async def join(reader, writer, port):
    """passes bytes on in both directions"""
    there, back = await asyncio.open_connection("127.0.0.1", port)

    async def copy(source, target):
        while data := await source.read(65536):
            target.write(data)
            await target.drain()
        target.close()

    await asyncio.gather(copy(reader, back), copy(there, writer), return_exceptions=True)


@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
@pytest.mark.parametrize("variable", ["HTTP_PROXY", "http_proxy", "ALL_PROXY"])
async def test_a_request_goes_through_the_proxy_of_the_environment(listen, environment, kind, variable):
    heads = []
    environment.setenv(variable, f"http://me:p%40ss@127.0.0.1:{await listen(recorder(heads))}")
    assert await get(kind, "http://kyora.test") == "sb_1"
    assert heads[0].startswith("GET http://kyora.test/v1/sandboxes/sb_1 HTTP/1.1\r\n")
    assert "proxy-authorization: basic bwu6cebzcw==" in heads[0].lower()


async def test_a_tunnel_through_a_proxy_to_a_server_with_a_certificate_of_ones_own(
    listen, environment, authority, tmp_path
):
    heads, asked = [], []
    server = await listen(recorder(heads), tls_of(authority, "kyora.test"))

    async def proxy(reader, writer):
        asked.append((await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")[0])
        writer.write(b"HTTP/1.1 200 OK\r\n\r\n")
        await join(reader, writer, server)

    authority.cert_pem.write_to_path(tmp_path / "ca.pem")
    environment.setenv("HTTPS_PROXY", f"127.0.0.1:{await listen(proxy)}")
    environment.setenv("SSL_CERT_FILE", str(tmp_path / "ca.pem"))
    assert await get(AsyncKyora, "https://kyora.test") == "sb_1"
    assert asked == ["CONNECT kyora.test:443 HTTP/1.1"]
    assert heads[0].startswith("GET /v1/sandboxes/sb_1 HTTP/1.1\r\n")


async def test_a_socks_proxy_looks_the_host_up_itself(listen, environment):
    heads, asked = [], []
    server = await listen(recorder(heads))

    async def proxy(reader, writer):
        _, methods = await reader.readexactly(2)
        await reader.readexactly(methods)
        writer.write(b"\5\0")
        kind, length = (await reader.readexactly(5))[3:]
        asked.append((kind, await reader.readexactly(length), int.from_bytes(await reader.readexactly(2), "big")))
        writer.write(b"\5\0\0\1\0\0\0\0\0\0")
        await join(reader, writer, server)

    environment.setenv("ALL_PROXY", f"socks5://127.0.0.1:{await listen(proxy)}")
    assert await get(AsyncKyora, "http://kyora.test") == "sb_1"
    assert asked == [(3, b"kyora.test", 80)]


@pytest.mark.parametrize("kind", [AsyncKyora, Kyora])
@pytest.mark.parametrize("trust", ["file", "folder", "nothing"])
async def test_a_server_is_trusted_by_the_certificates_of_the_environment(
    listen, environment, authority, tmp_path, kind, trust
):
    port = await listen(recorder([]), tls_of(authority, "localhost"))
    if trust == "file":
        authority.cert_pem.write_to_path(tmp_path / "ca.pem")
        environment.setenv("SSL_CERT_FILE", str(tmp_path / "ca.pem"))
    if trust == "folder":
        (tmp_path / "README").write_text("no certificate")
        authority.cert_pem.write_to_path(tmp_path / SUBJECT_HASH)
        environment.setenv("SSL_CERT_DIR", str(tmp_path))
    if trust == "nothing":
        with pytest.raises(KyoraError, match="can't reach https://localhost") as caught:
            await get(kind, f"https://localhost:{port}")
        assert caught.value.code == "network_error"
    else:
        assert await get(kind, f"https://localhost:{port}") == "sb_1"


@pytest.mark.parametrize("scheme", ["socks5", "SOCKS5", "socks5h"])
async def test_a_socks_proxy_gets_names_in_any_spelling(environment, scheme):
    from kyora._network import proxy_of

    environment.setenv("ALL_PROXY", f"{scheme}://proxy.test:1080")
    assert proxy_of("https://api.kyora.test") == "socks5h://proxy.test:1080"


@pytest.mark.parametrize("variable", ["SSL_CERT_FILE", "SSL_CERT_DIR"])
async def test_certificates_with_trust_settings_are_refused(environment, tmp_path, variable):
    pem = "-----BEGIN %s-----\nMIIB\n-----END %s-----\n"
    kinds = ["CERTIFICATE", "TRUSTED CERTIFICATE"]
    (tmp_path / SUBJECT_HASH).write_text("".join(pem % (kind, kind) for kind in kinds))
    environment.setenv(variable, str(tmp_path / SUBJECT_HASH if variable == "SSL_CERT_FILE" else tmp_path))
    with pytest.raises(ValueError, match="OpenSSL's trust settings"):
        AsyncKyora(token="kyora_test")


@pytest.mark.parametrize(
    "entry, base_url, direct",
    [
        ("*", "https://api.kyora.test", True),
        ("other.test, kyora.test", "https://api.kyora.test", True),
        ("kyora.test", "https://kyora.test", True),
        ("kyora.test", "https://notkyora.test", False),
        (".kyora.test", "https://api.kyora.test", True),
        (".kyora.test", "https://kyora.test", False),
        ("KYORA.test", "https://api.kyora.test", True),
        ("kyora.test:8443", "https://api.kyora.test:8443", True),
        ("kyora.test:8443", "https://api.kyora.test", False),
        ("http://kyora.test", "https://kyora.test", False),
        ("https://kyora.test", "https://kyora.test", True),
        ("https://kyora.test", "https://api.kyora.test", False),
        ("localhost", "http://localhost:8080", True),
        ("localhost", "http://api.localhost:8080", False),
        ("127.0.0.1", "http://127.0.0.1:8080", True),
        ("127.0.0.0/8", "http://127.0.0.1:8080", False),
        ("::1", "http://[::1]:8080", True),
        ("https://*", "https://api.kyora.test", True),
        ("https://*", "http://api.kyora.test", False),
        ("https://*:8443", "https://api.kyora.test:8443", True),
        ("https://*:8443", "https://api.kyora.test", False),
        ("", "https://api.kyora.test", False),
    ],
)
async def test_no_proxy(environment, entry, base_url, direct):
    from kyora._network import proxy_of

    environment.setenv("ALL_PROXY", "http://proxy.test:3128")
    environment.setenv("NO_PROXY", entry)
    assert proxy_of(base_url) == (None if direct else "http://proxy.test:3128")


@pytest.mark.parametrize("entry", ["https://*", "all://*", "all://"])
async def test_no_proxy_for_all_hosts_leaves_a_proxy_that_is_as_specific(environment, entry):
    from kyora._network import proxy_of

    environment.setenv("HTTPS_PROXY", "http://proxy.test:3128")
    environment.setenv("NO_PROXY", entry)
    assert proxy_of("https://api.kyora.test") == "http://proxy.test:3128"


async def test_an_unknown_kind_of_proxy_is_refused(environment):
    environment.setenv("ALL_PROXY", "ftp://proxy.test")
    with pytest.raises(ValueError, match="Unknown scheme for proxy URL"):
        AsyncKyora(token="kyora_test")


@pytest.mark.parametrize("read", ["object", "stream", "call", "json"])
async def test_a_compressed_answer_is_decoded(either, read):
    def handler(r, i):
        assert read != "json" or "gzip" in r.headers["accept-encoding"]
        headers = {"content-encoding": "gzip", "content-type": "application/json"}
        return httpx.Response(200, headers=headers, stream=httpx.ByteStream(gzip.compress(ANSWER)))

    kyora, _ = either(handler)
    path = {"name": "b", "objectKey": "k"}
    if read == "json":
        assert (await kyora.sandboxes.get("sb_1")).id == "sb_1"
    elif read == "object":
        assert await kyora.storage.objects.get("b", "k") == ANSWER
    elif read == "stream":
        async with await kyora.storage.objects.get_stream("b", "k") as stream:
            assert b"".join([chunk async for chunk in stream]) == ANSWER
    else:
        assert await (await kyora.call("getObject", path=path)).aread() == ANSWER


@pytest.mark.parametrize(
    ("framing", "then", "raises"),
    [
        (b"content-length: 10\r\n\r\none", b"", httpx.RemoteProtocolError),
        (b"transfer-encoding: chunked\r\n\r\n3\r\none\r\n", b"", httpx.RemoteProtocolError),
        (b"transfer-encoding: chunked\r\n\r\n3\r\none\r\n", b"zz\r\n", httpx.RemoteProtocolError),
        (b"content-length: 10\r\n\r\none", None, httpx.ReadError),
        (b"content-encoding: gzip\r\ncontent-length: 3\r\n\r\none", b"", httpx.DecodingError),
    ],
    ids=["short", "cut", "garbled", "reset", "compressed"],
)
async def test_an_open_response_that_breaks_off_raises_the_error_that_httpx_has_for_it(listen, framing, then, raises):
    """`then` comes before the server closes, None resets the connection"""

    async def talk(reader, writer):
        await reader.readuntil(b"\r\n\r\n")
        writer.write(b"HTTP/1.1 200 OK\r\n" + framing)
        await writer.drain()
        await go.wait()
        if then is None:
            linger = struct.pack("hh" if sys.platform == "win32" else "ii", 1, 0)
            writer.get_extra_info("socket").setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, linger)
        else:
            writer.write(then)

    go = asyncio.Event()
    async with AsyncKyora(token="kyora_test", base_url=f"http://127.0.0.1:{await listen(talk)}") as kyora:
        response = await kyora.call("getObject", path={"name": "b", "objectKey": "k"})
        go.set()
        with pytest.raises(httpx.HTTPError) as caught:
            await response.aread()
        assert type(caught.value) is raises
        chain = [caught.value]
        while (error := chain[-1].__cause__ or chain[-1].__context__) is not None:
            assert error not in chain
            chain.append(error)


async def test_a_head_keeps_the_length_of_a_compressed_object(either):
    headers = {"content-encoding": "gzip", "content-length": "5", "content-type": "text/plain"}
    kyora, _ = either(lambda r, i: httpx.Response(200, headers=headers))
    info = await kyora.storage.objects.head("b", "k")
    assert (info.size, info.content_type) == (5, "text/plain")
