"""The build backend: maturin builds the wheel in a checkout and hatchling the sdist, which has no Rust code.
Building from the sdist, what an installer does where no wheel fits, ends with a message instead."""

from __future__ import annotations

import json
import platform
import re
import struct
import sys
import sysconfig
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
MATURIN = "maturin>=1.15,<2"
HATCHLING = "hatchling>=1.27"


def here() -> tuple[str, str, str]:
    """this system as wheel tags name it (its kind and architecture), and its version where the tag has one"""
    machine = platform.machine() if struct.calcsize("P") == 8 else f"{platform.machine()} (32-bit)"
    if sys.platform == "darwin":
        return "macosx", machine, platform.mac_ver()[0]
    if sys.platform == "win32":
        return "win", sysconfig.get_platform().removeprefix("win-"), ""
    if sys.platform == "linux":
        libc, version = platform.libc_ver()
        return ("manylinux", machine, version) if libc == "glibc" else ("musllinux", machine, "")
    return platform.system(), machine, ""


def fits(tag: str) -> bool:
    """whether a wheel with this platform tag runs on this system"""
    kind, machine, version = here()
    match = re.fullmatch(r"([a-z]+)(?:_(\d+)_(\d+))?_(\w+)", tag.split(".")[0])
    if match is None or match[1] != kind or match[4] != machine:
        return False
    return not version or tuple(map(int, version.split(".")[:2])) >= (int(match[2]), int(match[3]))


NAMES = {"macosx": "macOS", "win": "Windows", "manylinux": "Linux, glibc", "musllinux": "Linux, musl"}


def explain() -> str:
    """why there is nothing to build here, and what to do"""
    listed: dict[str, Any] = json.loads((ROOT / "wheels" / "platforms.json").read_text())
    release = "kyora " + re.findall(r"^Version: (.+)$", (ROOT / "PKG-INFO").read_text(), re.M)[0]
    kind, machine, version = here()
    system = f"{machine} {NAMES.get(kind, kind)} {version}".strip()
    implementation = platform.python_implementation()
    free_threaded = bool(sysconfig.get_config_var("Py_GIL_DISABLED"))
    python = f"{'free-threaded ' if free_threaded else ''}{implementation} {platform.python_version()}"
    wanted = implementation == "CPython" and (not free_threaded or sys.version_info >= (3, 14))
    if wanted and any(fits(each["tag"]) for each in listed["platforms"]):
        return (
            f"{release} has a wheel for {python} on {system}, but the installer took the source and can't build it.\n"
            "Upgrade it (python -m pip install --upgrade pip) and don't turn wheels off (--no-binary)."
        )
    last = listed["last_without_native_code"]
    return "\n".join(
        [
            f"{release} has no wheel for {python} on {system}.",
            f"There are wheels for {', '.join(each['name'] for each in listed['pythons'])}, on:",
            *(f"  {each['name']}" for each in listed["platforms"]),
            f"kyora {last} is the last version that runs here: pip install kyora=={last}",
        ]
    )


def _need_sources() -> None:
    if not (ROOT / "native" / "Cargo.toml").exists():
        sys.exit(explain())


def _maturin() -> Any:
    _need_sources()
    import maturin

    return maturin


def get_requires_for_build_sdist(config_settings: Any = None) -> list[str]:
    return [HATCHLING]


def build_sdist(sdist_directory: str, config_settings: Any = None) -> str:
    from hatchling.build import build_sdist

    return build_sdist(sdist_directory, config_settings)


def get_requires_for_build_wheel(config_settings: Any = None) -> list[str]:
    _need_sources()
    return [MATURIN]


get_requires_for_build_editable = get_requires_for_build_wheel


def build_wheel(wheel_directory: str, config_settings: Any = None, metadata_directory: str | None = None) -> str:
    return _maturin().build_wheel(wheel_directory, config_settings, metadata_directory)


def build_editable(wheel_directory: str, config_settings: Any = None, metadata_directory: str | None = None) -> str:
    return _maturin().build_editable(wheel_directory, config_settings, metadata_directory)


def prepare_metadata_for_build_wheel(metadata_directory: str, config_settings: Any = None) -> str:
    return _maturin().prepare_metadata_for_build_wheel(metadata_directory, config_settings)


def prepare_metadata_for_build_editable(metadata_directory: str, config_settings: Any = None) -> str:
    return _maturin().prepare_metadata_for_build_editable(metadata_directory, config_settings)
