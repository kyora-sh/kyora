import { afterEach, expect, test } from "bun:test"
import { waitFor } from "./support/fixtures"
import { execRoute, failure, getRoute, ID, useScenarios } from "./support/scenario"

const scenario = useScenarios()
const reason = `sandbox ${ID} is gone (deleted)`
const gone = () => failure(404, "not_found", reason)
const line = (event: unknown) => new TextEncoder().encode(`${JSON.stringify(event)}\n`)
const ping = (seq: number, guest = false) => ({ type: "ping", from: "machine", source: guest ? undefined : "node", seq })
const exit = { type: "exit", code: 3 }
const last = { type: "stdout", data: "last words\n" }
const timers = new Set<ReturnType<typeof setInterval>>()

afterEach(() => {
  for (const timer of timers) clearInterval(timer)
  timers.clear()
})

function feed(exitAt = Infinity, guest = false, lastPing = Infinity) {
  let timer: ReturnType<typeof setInterval>
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stop = () => clearInterval(timer)
  const response = new Response(new ReadableStream<Uint8Array>({
    start(held) {
      controller = held
      held.enqueue(line({ type: "started", id: "a".repeat(32), resumable: true, from: "machine" }))
      let seq = 0
      timer = setInterval(() => {
        if (++seq >= lastPing || seq >= exitAt) stop()
        held.enqueue(line(seq >= exitAt ? exit : ping(seq, guest)))
      }, 20)
      timers.add(timer)
    },
    cancel: stop,
  }), { headers: { "x-kyora-keepalive-ms": "20000" } })
  return { response, controller, stop }
}

type Feed = ReturnType<typeof feed>

async function exec(probe: (current: Feed, request: Request) => Response | Promise<Response>, options: {
  start?: () => Feed
  attach?: () => Feed
  idle?: number
} = {}) {
  let current: Feed
  let gets = 0
  let started = 0
  const { spawn, env } = await scenario({ intercept: (route, request) => {
    if (route === execRoute) {
      started = Date.now()
      current = options.start?.() ?? feed()
      return current.response
    }
    if (route === getRoute) {
      gets++
      return probe(current, request)
    }
    if (route.endsWith("/stream") && options.attach) {
      current = options.attach()
      return current.response
    }
    return null
  } })
  env.KYORA_VMS_STREAM_IDLE_MS = String(options.idle ?? 100)
  const child = spawn("exec", ID, "--", "true")
  const timer = setTimeout(() => child.proc.kill("SIGKILL"), options.idle ? 3000 : 2000)
  try {
    const result = await child.done
    return { ...result, gets, started }
  } finally {
    clearTimeout(timer)
    current!.stop()
  }
}

test("reattachment cancels the previous stream's probe and ignores its late answer", async () => {
  let signal: AbortSignal | undefined
  const attached = Promise.withResolvers<void>()
  const result = await exec(async (current, request) => {
    if (signal) return Response.json({ id: ID })
    signal = request.signal
    current.stop()
    current.controller.close()
    await attached.promise
    await Bun.sleep(20)
    return gone()
  }, { attach: () => {
    attached.resolve()
    return feed(14)
  } })
  await waitFor(() => signal?.aborted, 1000, "probe cancellation")
  expect(result.code, result.stderr).toBe(3)
})

test("only node keepalives after a sandbox is gone end the stream within the grace", async () => {
  let answered = 0
  const result = await exec(() => {
    answered = Date.now()
    return gone()
  })
  expect(result.code).toBe(125)
  expect(result.stderr).toContain(reason)
  expect(result.stderr).toContain("its stream stayed open")
  expect(Date.now() - answered).toBeLessThan(250)
  expect(result.gets).toBe(1)
})

test("output and exit in separate chunks behind a node keepalive survive a gone answer", async () => {
  for (const delay of [-1, 0, 5, 30, 60]) {
    const result = await exec(({ controller }) => {
      const send = () => {
        controller.enqueue(line(ping(1000)))
        controller.enqueue(line(last))
        controller.enqueue(line(exit))
      }
      if (delay < 0) send()
      else setTimeout(send, delay)
      return gone()
    })
    expect(result.gets).toBe(1)
    expect([result.code, result.stdout]).toEqual([3, last.data])
  }
}, 15_000)

test("an exit while the sandbox is being looked at stands, whatever the look says", async () => {
  const result = await exec(async ({ controller }) => {
    await Bun.sleep(10)
    controller.enqueue(line(exit))
    await Bun.sleep(70)
    return failure(404, "not_found", `sandbox ${ID} is gone (expired)`)
  }, { idle: 1000 })
  expect([result.code, result.stderr, result.gets]).toEqual([3, "", 1])
})

test("a single chunk with output and exit stands either side of a gone answer", async () => {
  for (let ticks = 0; ticks <= 24; ticks++) {
    const result = await exec(({ controller }) => {
      let tick = Promise.resolve()
      for (let i = 0; i < ticks; i++) tick = tick.then(() => {})
      void tick.then(() => controller.enqueue(Buffer.concat([line(last), line(exit)])))
      return gone()
    })
    expect([result.gets, result.code, result.stdout]).toEqual([1, 3, last.data])
  }
}, 30_000)

test("a watchdog due inside the grace does not cut it short", async () => {
  let answered = 0
  const result = await exec(async ({ controller }) => {
    await Bun.sleep(20)
    answered = Date.now()
    setTimeout(() => {
      controller.enqueue(line(last))
      controller.enqueue(line(exit))
    }, 150)
    return gone()
  }, { start: () => feed(Infinity, false, 5), idle: 400 })
  expect(answered - result.started).toBeLessThan(500)
  expect(answered + 150 - result.started).toBeGreaterThan(500)
  expect([result.code, result.stdout]).toEqual([3, last.data])
})

test("keepalives during a slow lookup do not set its answer aside", async () => {
  const result = await exec(async () => {
    await Bun.sleep(150)
    return gone()
  })
  expect(result.code).toBe(125)
  expect(result.stderr).toContain(reason)
  expect(result.gets).toBe(1)
})

test("a quiet guest is asked about only after another quiet spell", async () => {
  const result = await exec(() => Response.json({ id: ID, status: "running" }), { start: () => feed(20) })
  expect(result.code).toBe(3)
  expect(result.gets).toBeGreaterThanOrEqual(2)
  expect(result.gets).toBeLessThanOrEqual(4)
})

test("a guest sending its own keepalives costs no status read", async () => {
  const result = await exec(gone, { start: () => feed(20, true) })
  expect(result.code).toBe(3)
  expect(result.gets).toBe(0)
})
