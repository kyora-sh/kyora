// A request, a command with output and a download through the installed package, against a server of its own. It prints
// who sent them, the addon or the runtime's own `fetch`.
import { createServer } from "node:http"
import { Kyora } from "@kyora-sh/sdk"

const line = (frame) => `${JSON.stringify(frame)}\n`
const object = new Uint8Array(3 << 20).map((_, at) => at % 251)
const by = new Set()
const server = createServer((request, response) => {
  // the addon never asks for more than one encoding
  by.add(request.headers["accept-encoding"]?.includes(",") ? "fetch" : "addon")
  request.resume().on("end", () => {
    if (request.url === "/v1/health") return response.setHeader("content-type", "application/json").end('{"ok":true}')
    if (request.url.endsWith("/exec")) return response.end(line({ type: "started", id: "e1", resumable: true }) + line({ type: "stdout", b64: btoa("hello\n") }) + line({ type: "exit", code: 7, signal: null, durationMs: 1 }))
    response.end(object)
  })
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const kyora = new Kyora({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: "a-token-for-tests", retry: false })
const { ok } = await kyora.health()
const chunks = []
const { exitCode, stdout } = await kyora.exec.run("sb", { cmd: ["true"] }, { onOutput: (stream, chunk) => chunks.push(stream, new TextDecoder().decode(chunk)) })
const got = await kyora.storage.objects.get("b", "k")
const right = got.length === object.length && got.every((byte, at) => byte === object[at])
console.log(JSON.stringify({ by: [...by], arch: process.arch, ok, exitCode, stdout: new TextDecoder().decode(stdout), chunks, right }))
server.closeAllConnections()
server.close()
