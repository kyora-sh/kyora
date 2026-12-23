"""One command run through the installed package, against a server of its own: `python smoke.py 3.14t`, with the version
it has to run on."""

import json
import platform
import sys
import sysconfig
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from importlib.metadata import version

import kyora
from kyora import _native

FRAMES = [
    {"type": "started", "id": "ex_1", "resumable": True},
    {"type": "stdout", "data": "hello\n"},
    {
        "type": "exit",
        "code": 7,
        "signal": None,
        "timedOut": False,
        "durationMs": 1,
        "bytes": {"stdout": 6, "stderr": 0},
    },
]


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        request = json.loads(self.rfile.read(int(self.headers["content-length"])))
        assert (self.path, request["cmd"]) == ("/v1/sandboxes/sb_1/exec", ["true"])
        self.send_response(200)
        self.send_header("content-type", "application/x-ndjson")
        self.end_headers()
        self.wfile.write("".join(json.dumps(frame) + "\n" for frame in FRAMES).encode())

    def log_message(self, *_: object) -> None:
        pass


running = f"{sys.version_info[0]}.{sys.version_info[1]}{'t' if sysconfig.get_config_var('Py_GIL_DISABLED') else ''}"
assert running == sys.argv[1], f"this is Python {running}"
assert _native.__version__ == version("kyora")
server = HTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
chunks: list[tuple[str, bytes]] = []
with kyora.Kyora(token="kyora_test", base_url=f"http://127.0.0.1:{server.server_port}") as client:
    result = client.exec.run("sb_1", {"cmd": ["true"]}, on_output=lambda *chunk: chunks.append(chunk), timeout=30)
assert (result.exit_code, result.stdout, chunks) == (7, b"hello\n", [("stdout", b"hello\n")])
assert _native.__file__ is not None
print(platform.system(), platform.machine(), sys.version.split()[0], _native.__file__)
