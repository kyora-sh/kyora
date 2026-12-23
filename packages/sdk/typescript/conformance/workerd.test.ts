import { afterAll, beforeAll, describe, expect, test } from "bun:test"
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

describe("one client for all requests of a Worker", () => {
  const MiB = 1024 * 1024
  const line = (frame: object) => new TextEncoder().encode(`${JSON.stringify(frame)}\n`)
  const log: string[] = []
  const waiting = new Map<string, () => void>()
  let kyora: Bun.Server<undefined>
  let worker: Awaited<ReturnType<typeof startWorkerd>>

  /** answers an exec whose second output waits for `waiting` when the command starts with "wait" */
  function exec(cmd: string) {
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(line({ type: "started", id: `id-${cmd}`, resumable: true, key: cmd }))
        controller.enqueue(line({ type: "stdout", data: `${cmd} one,` }))
        if (cmd.startsWith("wait")) await new Promise<void>((resolve) => waiting.set(cmd, resolve))
        controller.enqueue(line({ type: "stdout", data: `${cmd} two` }))
        controller.enqueue(line({ type: "exit", code: 0, signal: null, durationMs: 1, timedOut: false }))
        controller.close()
      },
    }))
  }

  async function answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    log.push(`${request.method} ${pathname}`)
    request.signal.addEventListener("abort", () => log.push(`closed ${pathname}`))
    if (pathname.endsWith("/exec")) return exec(((await request.json()) as { cmd: string[] }).cmd[0]!)
    if (pathname.endsWith("/key")) return new Response(new Uint8Array(3 * MiB + 5).fill(1))
    if (pathname.endsWith("/stall")) return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(10)) }))
    if (pathname.endsWith("/me")) return new Promise(() => {})
    if (pathname.endsWith("/cancel")) return Response.json({ cancelled: true })
    let size = 0
    if (request.body) for await (const chunk of request.body) size += chunk.length
    if (pathname.endsWith("/uploads")) return Response.json({ uploadId: "up", partSize: 64 * MiB, maxPartBytes: 64 * MiB })
    if (pathname.includes("/parts/")) return Response.json({ n: Number(pathname.split("/").at(-1)), etag: String(size) })
    return Response.json({ bytes: size })
  }

  const until = async (what: () => boolean) => {
    while (!what()) await Bun.sleep(5)
  }

  beforeAll(async () => {
    kyora = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 1024 * MiB, fetch: answer })
    worker = await startWorkerd(join(import.meta.dir, "workerd-fixture.ts"), {
      env: { KYORA_TOKEN: "test", KYORA_VMS_URL: `http://127.0.0.1:${kyora.port}` },
    })
  })

  afterAll(async () => {
    await worker?.stop()
    await kyora?.stop(true)
  })

  test("requests that overlap keep to themselves, also when the first one ends last", async () => {
    const run = async (cmd: string) => (await fetch(`${worker.url}/run?cmd=${cmd}`)).json()
    const expected = (cmd: string) => ({ exitCode: 0, stdout: `${cmd} one,${cmd} two`, seen: [`${cmd} one,`, `${cmd} two`] })
    const first = run("wait-first")
    await until(() => waiting.has("wait-first"))
    const others = Array.from({ length: 20 }, (_, i) => `other-${i}`)
    expect(await Promise.all(others.map(run))).toEqual(others.map(expected))
    waiting.get("wait-first")!()
    expect(await first).toEqual(expected("wait-first"))
  })

  test("a download is a stream the Worker can answer with, or read into its own buffers", async () => {
    const passed = await (await fetch(`${worker.url}/get`)).bytes()
    expect([passed.length, passed.every((byte) => byte === 1)]).toEqual([3 * MiB + 5, true])
    expect(await (await fetch(`${worker.url}/byob`)).json()).toEqual({ size: 3 * MiB + 5, sum: 3 * MiB + 5 })
  })

  for (const place of ["headers", "body", "exec"]) {
    test(`an abort gives the caller its own reason back: ${place}`, async () => {
      expect(await (await fetch(`${worker.url}/abort?in=${place}`)).json()).toMatchObject({ same: true })
    })
  }

  test("a client that leaves ends the exec stream, and the command is not cancelled", async () => {
    log.length = 0
    const leave = new AbortController()
    const left = fetch(`${worker.url}/run?cmd=wait-leave`, { signal: leave.signal }).catch(() => "left")
    await until(() => waiting.has("wait-leave"))
    leave.abort()
    expect(await left).toBe("left")
    await until(() => log.includes("closed /v1/sandboxes/sb_a/exec"))
    await Bun.sleep(100)
    expect(log).toEqual(["POST /v1/sandboxes/sb_a/exec", "closed /v1/sandboxes/sb_a/exec"])
  })

  test("a client that leaves cancels the command when the Worker passes request.signal and waits", async () => {
    log.length = 0
    const leave = new AbortController()
    const left = fetch(`${worker.url}/run?cmd=wait-cancel&cancel`, { signal: leave.signal }).catch(() => "left")
    await until(() => waiting.has("wait-cancel"))
    // once another command is through, the Worker also knows the id of the first
    await (await fetch(`${worker.url}/run?cmd=after`)).text()
    log.splice(1)
    leave.abort()
    expect(await left).toBe("left")
    await until(() => log.length === 3)
    expect([...log].sort()).toEqual(["POST /v1/sandboxes/sb_a/exec", "POST /v1/sandboxes/sb_a/execs/id-wait-cancel/cancel", "closed /v1/sandboxes/sb_a/exec"])
  })

  test("a request body of 200 MiB goes up without filling a Worker's 128 MB", async () => {
    const socket = new WebSocket(worker.inspector)
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    const replies = new Map<number, (result: Record<string, number>) => void>()
    socket.onmessage = ({ data }) => {
      const { id, result } = JSON.parse(String(data))
      replies.get(id)?.(result)
    }
    const send = (method: string) => new Promise<Record<string, number>>((resolve) => {
      replies.set(replies.size + 1, resolve)
      socket.send(JSON.stringify({ id: replies.size, method }))
    })
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(MiB))
        if (++sent === 200) controller.close()
      },
    })
    log.length = 0
    let busy = true
    const upload = fetch(`${worker.url}/upload`, { method: "POST", body }).then((response) => response.json()).finally(() => (busy = false))
    let peak = 0
    while (busy) {
      const started = performance.now()
      // answered only while the worker has a request
      await Promise.race([send("HeapProfiler.collectGarbage"), upload])
      const { usedSize, embedderHeapUsedSize, backingStorageSize } = await send("Runtime.getHeapUsage")
      peak = Math.max(peak, usedSize! + embedderHeapUsedSize! + backingStorageSize!)
      // the upload gets at least as much of the worker's time as the collections, however slow the machine is
      await Bun.sleep(Math.max(5, performance.now() - started))
    }
    socket.close()
    expect(await upload).toHaveProperty("bytes")
    expect(log.filter((entry) => entry.includes("/parts/"))).toHaveLength(4)
    expect(peak).toBeGreaterThan(60 * MiB)
    expect(peak).toBeLessThan(110 * MiB)
  }, 30_000)
})
