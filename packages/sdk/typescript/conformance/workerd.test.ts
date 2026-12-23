import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { startWorkerd } from "./workerd.js"

const seen: Array<string | null> = []
let server: Bun.Server<undefined>
let worker: Awaited<ReturnType<typeof startWorkerd>>

beforeAll(async () => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(request.headers.get("authorization"))
      return Response.json({ ok: true })
    },
  })
  worker = await startWorkerd(join(import.meta.dir, "worker.ts"), {
    flags: ["no_nodejs_compat", "no_nodejs_compat_v2"], env: { KYORA_TOKEN: "from-the-environment" },
  })
})

afterAll(async () => {
  await worker?.stop()
  await server?.stop(true)
})

// stands in for the environment-* conformance cases, which need process.env
test("without Node compatibility a Worker's KYORA_TOKEN is not found, and a token passed in works", async () => {
  for (const token of [undefined, "passed-in"]) {
    const response = await fetch(worker.url, {
      method: "POST",
      body: JSON.stringify({ op: "call", client: { baseUrl: `http://127.0.0.1:${server.port}`, token }, method: "health", args: {}, options: {} }),
    })
    expect(await response.json()).toEqual({ result: { ok: true }, events: [] })
  }
  expect(seen).toEqual([null, "Bearer passed-in"])
})
