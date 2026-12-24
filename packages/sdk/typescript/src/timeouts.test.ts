import { expect, test } from "bun:test"
import { faked as client, json, ndjson, sandbox } from "./testing/fake.js"

const id = "0123456789abcdef0123456789abcdef"
const exit = { type: "exit", code: 0, durationMs: 1, signal: null }

test("requests arm the default timers for their operation", async () => {
  const timers: number[] = []
  const schedule = globalThis.setTimeout
  const now = Date.now
  try {
    const start = now()
    Date.now = () => start
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      timers.push(ms)
      return schedule(fn, ms)
    }) as typeof setTimeout
    const { kyora } = client(({ url }) => url.pathname.includes("/exec") ? ndjson([{ type: "started", id, resumable: true }, exit]) : json(200, sandbox("sb_a")))
    await kyora.me()
    expect(timers.splice(0)).toEqual([30_000])
    await kyora.sandboxes.create()
    expect(timers.splice(0)).toEqual([120_000])
    await kyora.sandboxes.create({ wait: 12 })
    expect(timers.splice(0)).toEqual([72_000])
    await kyora.snapshots.create("sb_a", {}, { wait: false })
    expect(timers.splice(0)).toEqual([120_000])
    const polling = client(() => json(200, sandbox("sb_a")), { timeoutMs: 7_200_000 })
    await polling.kyora.sandboxes.waitUntilRunning("sb_a")
    expect(timers.splice(0)).toEqual([3_600_000])
    await kyora.files.uploadTar("sb_a", new Uint8Array(1))
    expect(timers.splice(0)).toEqual([600_000])
    await kyora.exec.run("sb_a", { cmd: ["cat"], stdin: "0123456789abcdefg" })
    expect(timers.splice(0)).toContain(120_002)
    await kyora.exec.attach("sb_a", id)
    expect(timers).toContain(30_000)
    expect(timers).toContain(60_000)
  } finally {
    globalThis.setTimeout = schedule
    Date.now = now
  }
})

test("otherwise unbounded exec and download error bodies expire after 30 seconds", async () => {
  const schedule = globalThis.setTimeout
  try {
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      return schedule(fn, ms === 30_000 ? 10 : ms)
    }) as typeof setTimeout
    const { kyora } = client(({ signal }) => {
      const body = ndjson(["{"], { signal, hang: true }).body
      return new Response(body, { status: 500 })
    })
    await expect(kyora.exec.run("sb_a", { cmd: ["cat"] })).rejects.toMatchObject({ code: "timeout" })
    await expect(kyora.files.downloadTar("sb_a", ["a"])).rejects.toMatchObject({ code: "timeout" })
    await expect(kyora.storage.objects.getStream("b", "k")).rejects.toMatchObject({ code: "timeout" })
  } finally {
    globalThis.setTimeout = schedule
  }
})

test("an unanswered exec start is recovered under the original key", async () => {
  const schedule = globalThis.setTimeout
  try {
    globalThis.setTimeout = ((fn: () => void, ms: number) =>
      schedule(fn, ms === 120_000 ? 10 : ms)) as typeof setTimeout
    const { kyora, requests } = client((_, index) =>
      index === 0 ? new Promise<Response>(() => {}) : ndjson([{ type: "started", id, resumable: true }, exit]))
    expect((await kyora.exec.run("sb_a", { cmd: ["cat"], key: "recover" })).execId).toBe(id)
    expect(requests.map(request => request.json)).toEqual(Array(2).fill({ cmd: ["cat"], key: "recover", resumable: true }))
  } finally {
    globalThis.setTimeout = schedule
  }
})

test("the default reattach window bounds recovery without progress", async () => {
  const now = Date.now
  const schedule = globalThis.setTimeout
  try {
    let clock = now()
    Date.now = () => clock
    globalThis.setTimeout = ((fn: () => void, ms: number) => schedule(() => {
      clock += ms
      fn()
    }, ms <= 10_000 ? 0 : ms)) as typeof setTimeout
    const { kyora, requests } = client((_, index) => {
      if (index > 30) return json(400, { error: "invalid_request" })
      return ndjson([{ type: index ? "attached" : "started", id, resumable: true }])
    })
    const start = clock
    await expect(kyora.exec.run("sb_a", { cmd: ["cat"] })).rejects.toMatchObject({ code: "stream_lost" })
    expect(requests.length).toBeGreaterThan(1)
    expect(clock - start).toBe(120_000)
  } finally {
    globalThis.setTimeout = schedule
    Date.now = now
  }
})

test("a stalled reattach error body leaves time for another attempt", async () => {
  const schedule = globalThis.setTimeout
  try {
    globalThis.setTimeout = ((fn: () => void, ms: number) =>
      schedule(fn, ms === 30_000 ? 10 : ms)) as typeof setTimeout
    const { kyora, requests } = client(({ signal }, index) => {
      if (index === 0) return ndjson([{ type: "started", id, resumable: true }, { type: "stdout", data: "ab" }])
      if (index === 1) return new Response(ndjson(["{"], { signal, hang: true }).body, { status: 503 })
      return ndjson([{ type: "attached", id, running: false }, exit])
    })
    const result = await kyora.exec.run("sb_a", { cmd: ["cat"], key: "recover" })
    expect(result.exitCode).toBe(0)
    expect(requests.slice(1).map(request => request.url.searchParams.get("from"))).toEqual(["2,0", "2,0"])

    const byKey = client(({ signal }, index) => {
      if (index === 0) return ndjson([])
      if (index === 1) return new Response(ndjson(["{"], { signal, hang: true }).body, { status: 401 })
      return ndjson([{ type: "started", id, resumable: true }, exit])
    })
    expect((await byKey.kyora.exec.run("sb_a", { cmd: ["cat"], key: "recover" })).exitCode).toBe(0)
    expect(byKey.requests.map(request => request.json)).toEqual(Array(3).fill({ cmd: ["cat"], key: "recover", resumable: true }))
  } finally {
    globalThis.setTimeout = schedule
  }
})
