import signal

import pytest
from fakes import anyio_backend, client, either, in_memory, serve

__all__ = ["anyio_backend", "client", "either", "in_memory", "serve"]


@pytest.fixture(autouse=True, scope="session")
def interrupts():
    """a shell that starts the tests in the background lets them ignore Ctrl-C"""
    signal.signal(signal.SIGINT, signal.default_int_handler)


@pytest.fixture(autouse=True)
def no_proxy(request, monkeypatch):
    """the fakes are on this machine, whatever proxy it uses; the live tests use it as it is set"""
    if request.path.parent.name == "e2e":
        return
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "127.0.0.1")
