from __future__ import annotations

import importlib.util
import platform
import sys
import sysconfig
from pathlib import Path
from types import ModuleType

import pytest

sysconfig.get_config_vars()


@pytest.fixture
def backend(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    """the build backend as it runs in an unpacked sdist, on CPython 3.12 with glibc"""
    wheels = Path(__file__).parent.parent / "wheels"
    (tmp_path / "wheels").mkdir()
    for name in ("backend.py", "platforms.json"):
        (tmp_path / "wheels" / name).write_text((wheels / name).read_text())
    (tmp_path / "PKG-INFO").write_text("Metadata-Version: 2.4\nName: kyora\nVersion: 9.8.7\n")
    spec = importlib.util.spec_from_file_location("backend", tmp_path / "wheels" / "backend.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    python(monkeypatch, "CPython", (3, 12, 1))
    linux(monkeypatch, "x86_64", ("glibc", "2.39"))
    return module


def python(monkeypatch: pytest.MonkeyPatch, name: str, version: tuple[int, int, int], free: bool = False) -> None:
    monkeypatch.setattr(platform, "python_implementation", lambda: name)
    monkeypatch.setattr(platform, "python_version", lambda: ".".join(map(str, version)))
    monkeypatch.setattr(sys, "version_info", version)
    monkeypatch.setattr(sysconfig, "get_config_var", lambda _: int(free))


def linux(monkeypatch: pytest.MonkeyPatch, machine: str, libc: tuple[str, str]) -> None:
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(platform, "system", lambda: "Linux")
    monkeypatch.setattr(platform, "machine", lambda: machine)
    monkeypatch.setattr(platform, "libc_ver", lambda: libc)


def stopped(backend: ModuleType) -> str:
    with pytest.raises(SystemExit) as stop:
        backend.get_requires_for_build_wheel()
    return str(stop.value)


def test_no_wheel_for_the_processor(backend: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    linux(monkeypatch, "riscv64", ("glibc", "2.39"))
    lines = stopped(backend).splitlines()
    assert lines[0] == "kyora 9.8.7 has no wheel for CPython 3.12.1 on riscv64 Linux, glibc 2.39."
    assert "  Linux x64, musl 1.2 and later" in lines
    assert lines[-1] == "kyora 0.4.1 is the last version that runs here: pip install kyora==0.4.1"


@pytest.mark.parametrize(
    ("name", "version", "free", "wheel"),
    [
        ("CPython", (3, 10, 0), False, True),
        ("CPython", (3, 13, 1), True, False),
        ("CPython", (3, 14, 0), True, True),
        ("CPython", (3, 16, 0), True, True),
        ("PyPy", (3, 11, 1), False, False),
    ],
)
def test_which_pythons_have_a_wheel(
    backend: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    version: tuple[int, int, int],
    free: bool,
    wheel: bool,
) -> None:
    python(monkeypatch, name, version, free)
    assert ("has a wheel for" in stopped(backend)) is wheel


@pytest.mark.parametrize(
    ("machine", "libc", "wheel"),
    [
        ("x86_64", ("glibc", "2.17"), True),
        ("x86_64", ("glibc", "2.12"), False),
        ("aarch64", ("", ""), True),
        ("armv7l", ("", ""), False),
    ],
)
def test_which_linux_has_a_wheel(
    backend: ModuleType, monkeypatch: pytest.MonkeyPatch, machine: str, libc: tuple[str, str], wheel: bool
) -> None:
    linux(monkeypatch, machine, libc)
    assert ("has a wheel for" in stopped(backend)) is wheel
