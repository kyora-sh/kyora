"""The proxy and the certificates of a client without an httpx.AsyncClient of its caller's own, from the
environment as httpx reads them."""

from __future__ import annotations

import binascii
import ipaddress
import os
import re
from pathlib import Path
from typing import Any
from urllib.request import getproxies

import certifi
import httpx

HASHED = re.compile(r"[0-9a-f]{8}\.\d+")
TRUSTED = re.compile(rb"-----BEGIN TRUSTED CERTIFICATE-----(.+?)-----END TRUSTED CERTIFICATE-----", re.S)
FOR_SERVERS = (b"\x06\x08+\x06\x01\x05\x05\x07\x03\x01", b"\x06\x04U\x1d%\x00")
"""the ids of serverAuth and of any use, in DER"""


def network_settings(base_url: str) -> dict[str, Any]:
    settings: dict[str, Any] = {"roots": trusted_roots(), "builtInRoots": False}
    proxy = proxy_of(base_url)
    if proxy is not None:
        settings["proxy"] = proxy
    return settings


def proxy_of(base_url: str) -> str | None:
    """the proxy that requests to `base_url` go through"""
    try:
        url = httpx.URL(base_url)
    except httpx.InvalidURL:
        return None
    found = getproxies()
    source = url.scheme if found.get(url.scheme) else "all"
    proxy = found.get(source)
    names = [name.strip() for name in found.get("no", "").split(",")]
    if not proxy or any(excluded(name, url, source) for name in names if name):
        return None
    proxy = proxy if "://" in proxy else f"http://{proxy}"
    httpx.Proxy(proxy)  # its error for a scheme no proxy has
    # httpx leaves it to a socks5 proxy to look the host up, which is what socks5h asks for
    return re.sub(r"^socks5://", "socks5h://", proxy, flags=re.I)


def excluded(name: str, url: httpx.URL, source: str) -> bool:
    """Whether an entry of NO_PROXY covers a host: itself and everything below it, or with a scheme, exactly it.
    One for all hosts of a scheme counts only against a proxy for more than that, whose scheme is `source`."""
    if name == "*":
        return True
    if "://" not in name:
        name = f"all://{pattern(name)}"
    listed = httpx.URL(name)
    if listed.scheme not in ("all", url.scheme) or listed.port not in (None, url.port):
        return False
    if listed.host in ("", "*"):
        return listed.port is not None or name == f"{source}://" or (source, listed.scheme) == ("all", url.scheme)
    if listed.host.startswith("*."):
        return url.host.endswith(listed.host[1:])
    if listed.host.startswith("*"):
        return url.host == listed.host[1:] or url.host.endswith(f".{listed.host[1:]}")
    return listed.host == url.host


def pattern(name: str) -> str:
    """an entry without a scheme: an address and localhost stand for themselves, a name for what is below it too"""
    try:
        address = ipaddress.ip_address(name.split("/")[0])
    except ValueError:
        return name if name.lower() == "localhost" else f"*{name}"
    return name if address.version == 4 else f"[{name}]"


def trusted_roots() -> bytes:
    """the PEM of SSL_CERT_FILE, of the certificates in SSL_CERT_DIR that OpenSSL would find, or of certifi"""
    if file := os.environ.get("SSL_CERT_FILE"):
        return plain(Path(file).read_bytes())
    if folders := os.environ.get("SSL_CERT_DIR"):
        found = [each for folder in folders.split(os.pathsep) for each in sorted(Path(folder).glob("*"))]
        return plain(b"\n".join(each.read_bytes() for each in found if HASHED.fullmatch(each.name)))
    return Path(certifi.where()).read_bytes()


def plain(pem: bytes) -> bytes:
    """OpenSSL's trusted certificates as plain ones, without those that aren't trusted for servers"""

    def replace(block: re.Match[bytes]) -> bytes:
        certificate, *settings = elements(binascii.a2b_base64(block[1]))
        uses = {tag: ids for tag, ids, _ in elements(settings[0][1])} if settings else {}
        trusted, rejected = uses.get(0x30), uses.get(0xA0, b"")
        if any(use in rejected for use in FOR_SERVERS):
            return b""
        if trusted is not None and not any(use in trusted for use in FOR_SERVERS):
            return b""
        encoded = binascii.b2a_base64(certificate[2])
        return b"-----BEGIN CERTIFICATE-----\n" + encoded + b"-----END CERTIFICATE-----"

    return TRUSTED.sub(replace, pem)


def elements(der: bytes) -> list[tuple[int, bytes, bytes]]:
    """the elements that follow each other in DER: the tag, the content and the whole of each"""
    found = []
    while der:
        start, size = 2, der[1]
        if size > 0x80:
            start += size - 0x80
            size = int.from_bytes(der[2:start], "big")
        found.append((der[0], der[start : start + size], der[: start + size]))
        der = der[start + size :]
    return found
