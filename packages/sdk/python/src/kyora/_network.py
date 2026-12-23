"""The proxy and the certificates of a client without an httpx.AsyncClient of its caller's own, from the
environment as httpx reads them."""

from __future__ import annotations

import ipaddress
import os
import re
from pathlib import Path
from typing import Any
from urllib.request import getproxies

import certifi
import httpx

HASHED = re.compile(r"[0-9a-f]{8}\.\d+")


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
    proxy = found.get(url.scheme) or found.get("all")
    if not proxy or any(excluded(name.strip(), url) for name in found.get("no", "").split(",") if name.strip()):
        return None
    proxy = proxy if "://" in proxy else f"http://{proxy}"
    httpx.Proxy(proxy)  # its error for a scheme no proxy has
    # httpx leaves it to a socks5 proxy to look the host up, which is what socks5h asks for
    return re.sub(r"^socks5://", "socks5h://", proxy)


def excluded(name: str, url: httpx.URL) -> bool:
    """whether an entry of NO_PROXY covers a host: itself and everything below it, or with a scheme, exactly it"""
    if name == "*":
        return True
    if "://" not in name:
        name = f"all://{pattern(name)}"
    listed = httpx.URL(name)
    if listed.scheme not in ("all", url.scheme) or listed.port not in (None, url.port):
        return False
    if listed.host.startswith("*."):
        return url.host.endswith(listed.host[1:])
    if listed.host.startswith("*"):
        return url.host == listed.host[1:] or url.host.endswith(f".{listed.host[1:]}")
    return listed.host in ("", url.host)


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
        return Path(file).read_bytes()
    if folders := os.environ.get("SSL_CERT_DIR"):
        found = [each for folder in folders.split(os.pathsep) for each in sorted(Path(folder).glob("*"))]
        return b"\n".join(each.read_bytes() for each in found if HASHED.fullmatch(each.name))
    return Path(certifi.where()).read_bytes()
