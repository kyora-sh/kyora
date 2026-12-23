import os

import pytest
from fakes import anyio_backend, client, either, in_memory, serve

__all__ = ["anyio_backend", "client", "either", "in_memory", "serve"]


@pytest.fixture(autouse=True)
def no_proxy(monkeypatch):
    """the fakes are on this machine, whatever proxy it uses. The live tests keep its own exceptions"""
    own = os.environ.get("no_proxy") or os.environ.get("NO_PROXY")
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, f"127.0.0.1,{own}" if own else "127.0.0.1")
