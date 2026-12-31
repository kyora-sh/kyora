"""Builds one platform's wheels into dist: `python wheels/build.py x86_64-unknown-linux-musl`. Needs uv, Bun and Rust.
With `check`, `python wheels/build.py check x86_64-unknown-linux-musl`, installs them on that platform, each into an
environment of its own, and runs smoke.py there. With `test`, runs the package's tests against one of them."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MATURIN = "maturin[zig]==1.15.0"
THIRD_PARTY = "LICENSE-THIRD-PARTY"
LISTED = json.loads((ROOT / "wheels" / "platforms.json").read_text())


def run(*command: str) -> str:
    return subprocess.run(command, cwd=ROOT, check=True, stdout=subprocess.PIPE, text=True).stdout.strip()


def available(version: str, target: str) -> str:
    """this version, or the oldest there is for `target`"""
    listed = next(each for each in LISTED["platforms"] if each["target"] == target)
    return max(version, listed.get("oldest", version), key=lambda each: int(each.rstrip("t").split(".")[1]))


def python(version: str, target: str) -> str:
    """uv's name for the Python of this version that runs on `target`"""
    machine, _, system, *libc = target.split("-")
    system = {"darwin": "macos"}.get(system, system)
    variant = "+freethreaded" if version.endswith("t") else ""
    return f"cpython-{version.rstrip('t')}{variant}-{system}-{machine}-{libc[0] if system == 'linux' else 'none'}"


def build(target: str) -> None:
    tag = next(each["tag"] for each in LISTED["platforms"] if each["target"] == target)
    # maturin puts every LICENSE* into the wheel, and hatchling into the sdist, where this one is wrong
    run("bun", "../../../.github/scripts/licenses.ts", "kyora-python", target, THIRD_PARTY)
    try:
        build_wheels(target, tag)
    finally:
        (ROOT / THIRD_PARTY).unlink()


def build_wheels(target: str, tag: str) -> None:
    for each in LISTED["pythons"]:
        # one run for each: built together with 3.15, the wheel for 3.10 fits no other version
        command = ["uvx", "--from", MATURIN, "maturin", "build", "--release", "--locked", "--out", "dist"]
        command += ["--target", target]
        if "linux" in target:
            # zig links against the old glibc, and against musl, from any linux
            compatibility = tag.split(".")[0].removesuffix("_x86_64").removesuffix("_aarch64")
            command += ["--zig", "--compatibility", compatibility, "--interpreter", each["interpreter"]]
        else:
            name = python(available(each["interpreter"], target), target)
            run("uv", "python", "install", name)
            command += ["--interpreter", run("uv", "python", "find", name)]
        run(*command)
        if not list((ROOT / "dist").glob(f"kyora-*-{each['tag']}-{tag}.whl")):
            sys.exit(f"dist has no wheel for {each['tag']}-{tag}")


def check(target: str) -> None:
    for version in (version for each in LISTED["pythons"] for version in each["checked_with"]):
        version = available(version, target)
        if "linux" not in target:
            # with only the free-threaded one there from the build, uv would take it for the other too
            run("uv", "python", "install", python(version, target))
        with tempfile.TemporaryDirectory() as environment:
            run("uv", "venv", "--quiet", "--allow-existing", "--python", python(version, target), environment)
            install = ["uv", "pip", "install", "--quiet", "--python", environment]
            run(*install, "--requirements", "pyproject.toml")
            run(*install, "--no-index", "--no-deps", "--find-links", "dist", "kyora")
            smoke = ["uv", "run", "--no-project", "--python", environment, "wheels/smoke.py", version, target]
            print(run(*smoke), flush=True)


def test(target: str) -> None:
    version = "3.15" if target == "aarch64-apple-darwin" else "3.13"
    run("uv", "sync", "--quiet", "--locked", "--no-install-project", "--python", python(version, target))
    run("uv", "pip", "install", "--quiet", "--no-index", "--no-deps", "--find-links", "dist", "kyora")
    subprocess.run(["uv", "run", "--no-sync", "pytest", "--durations=10"], cwd=ROOT, check=True)


if __name__ == "__main__":
    if sys.argv[1] in ("check", "test"):
        {"check": check, "test": test}[sys.argv[1]](sys.argv[2])
    else:
        build(sys.argv[1])
