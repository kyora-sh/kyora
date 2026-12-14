import { afterEach, expect, spyOn, test } from "bun:test"
import { ApiError, type VmsClient } from "./api"
import { runExec } from "./exec"

const policy = { windowMs: 60_000, baseDelayMs: 5, maxDelayMs: 20, idleMs: 100 }
const line = (event: Record<string, unknown>) => new TextEncoder().encode(`${JSON.stringify(event)}\n`)
const timers = new Set<ReturnType<typeof setInterval>>()
const runs = new Set<AbortController>()

afterEach(() => {
  for (const run of runs) run.abort()
  for (const timer of timers) clearInterval(timer)
  runs.clear()
  timers.clear()
})

/** a resumable command's stream that, after `started`, carries one ping every 20 ms from `ping`, and the exit at `exitAt` (if any) */
function stream(ping: (seq: number) => Record<string, unknown>, exitAt = Infinity, held?: (controller: ReadableStreamDefaultController<Uint8Array>) => void): Response {
  let timer: ReturnType<typeof setInterval> | undefined
  let seq = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        held?.(controller)
        controller.enqueue(line({ type: "started", id: "a".repeat(32), resumable: true, from: "machine" }))
        timer = setInterval(() => {
          seq++
          controller.enqueue(line(seq >= exitAt ? { type: "exit", code: 3 } : ping(seq)))
        }, 20)
        timers.add(timer)
      },
      cancel: () => clearInterval(timer),
    }),
    { headers: { "x-kyora-keepalive-ms": "20000" } },
  )
}

/** runExec in `id`, stopped after the test whatever became of it */
function exec(api: VmsClient, id = "sb_test") {
  const run = new AbortController()
  runs.add(run)
  const work = runExec(api, id, { cmd: ["sleep", "9999"] }, { json: false, policy, signal: run.signal })
  work.catch(() => {})
  return work
}

const nodePing = (seq: number) => ({ type: "ping", from: "machine", source: "node", seq })
const vmdPing = (seq: number) => ({ type: "ping", from: "machine", seq })

/** runExec's outcome, or "hung" if it has none within `ms` */
async function within<T>(ms: number, work: Promise<T>): Promise<T | "hung"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<"hung">((resolve) => (timer = setTimeout(() => resolve("hung"), ms)))
  try {
    return await Promise.race([work, hung])
  } finally {
    clearTimeout(timer)
  }
}

test("reattachment cancels the previous stream's probe and ignores its late answer", async () => {
  let first!: ReadableStreamDefaultController<Uint8Array>
  let signal: AbortSignal | undefined
  let finish!: () => void
  const attached = new Promise<void>((resolve) => (finish = resolve))
  const api = {
    exec: async () => stream(nodePing, Infinity, (controller) => (first = controller)),
    attach: async () => {
      const response = stream(nodePing, 14)
      finish()
      return response
    },
    get: async (id: string, probing: AbortSignal) => {
      if (signal) return {}
      signal = probing
      for (const timer of timers) clearInterval(timer)
      first.close()
      await attached
      await Bun.sleep(20)
      throw new ApiError(`get ${id}: sandbox ${id} is gone (deleted)`, 404, "not_found")
    },
    execExited: () => {},
  } as unknown as VmsClient
  const outcome = await within(2_000, exec(api))
  expect(signal?.aborted).toBe(true)
  expect(outcome).toMatchObject({ code: 3 })
})

test("a sandbox that is gone while only kyora-node's keepalives keep its stream open ends the client with 125 within the grace", async () => {
  let gets = 0
  let answered = 0
  const api = {
    exec: async () => stream(nodePing),
    attach: async () => stream(nodePing),
    get: async (id: string) => {
      gets++
      answered = Date.now()
      throw new ApiError(`get ${id}: sandbox ${id} is gone (deleted)`, 404, "not_found")
    },
    execExited: () => {},
  } as unknown as VmsClient
  const outcome = await within(2_000, exec(api))
  expect(outcome).toMatchObject({ code: 125, exit: null, lost: true, gone: "sandbox sb_test is gone (deleted)", error: expect.stringContaining("sandbox sb_test is gone (deleted)") })
  expect(Date.now() - answered).toBeLessThan(policy.idleMs + 150)
  expect(gets).toBe(1)
})

test("output and an exit sent as separate chunks behind a node keepalive, at any time around a gone answer, are all delivered", async () => {
  let out = ""
  const written = spyOn(process.stdout, "write").mockImplementation(((data: unknown, done?: () => void) => {
    out += String(data)
    done?.()
    return true
  }) as typeof process.stdout.write)
  try {
    for (const delay of [-1, 0, 5, 30, 60]) {
      let controller!: ReadableStreamDefaultController<Uint8Array>
      out = ""
      const send = () => {
        try {
          controller.enqueue(line(nodePing(1_000)))
          controller.enqueue(line({ type: "stdout", data: "last words\n" }))
          controller.enqueue(line({ type: "exit", code: 3 }))
        } catch {}
      }
      const api = {
        exec: async () => stream(nodePing, Infinity, (held) => (controller = held)),
        get: async (id: string) => {
          if (delay < 0) send()
          else setTimeout(send, delay)
          throw new ApiError(`get ${id}: sandbox ${id} is gone (deleted)`, 404, "not_found")
        },
        execExited: () => {},
      } as unknown as VmsClient
      const outcome = await within(2_000, exec(api))
      expect({ delay, outcome, out }).toMatchObject({ delay, outcome: { code: 3 }, out: "last words\n" })
    }
  } finally {
    written.mockRestore()
  }
}, 30_000)

test("an exit that comes while the sandbox is being looked at stands, whatever the look says", async () => {
  let gets = 0
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const api = {
    exec: async () => stream(nodePing, Infinity, (held) => (controller = held)),
    get: async (id: string) => {
      gets++
      setTimeout(() => controller.enqueue(line({ type: "exit", code: 3 })), 10)
      await new Promise((resolve) => setTimeout(resolve, 80))
      throw new ApiError(`get ${id}: sandbox ${id} is gone (expired)`, 404, "not_found")
    },
    execExited: () => {},
  } as unknown as VmsClient
  expect(await within(2_000, exec(api))).toMatchObject({ code: 3, error: null })
  expect(gets).toBe(1)
})

test("an exit the stream gives up together with a gone answer stands, with its output, at any ordering of the two", async () => {
  let out = ""
  const written = spyOn(process.stdout, "write").mockImplementation(((data: unknown, done?: () => void) => {
    out += String(data)
    done?.()
    return true
  }) as typeof process.stdout.write)
  try {
    for (let ticks = 0; ticks <= 24; ticks++) {
      let controller!: ReadableStreamDefaultController<Uint8Array>
      let accepted = false
      out = ""
      const api = {
        exec: async () => stream(nodePing, Infinity, (held) => (controller = held)),
        get: async (id: string) => {
          let tick = Promise.resolve()
          for (let i = 0; i < ticks; i++) tick = tick.then(() => {})
          tick.then(() => {
            try {
              controller.enqueue(new Uint8Array([...line({ type: "stdout", data: "last words\n" }), ...line({ type: "exit", code: 3 })]))
              accepted = true
            } catch {}
          })
          throw new ApiError(`get ${id}: sandbox ${id} is gone (deleted)`, 404, "not_found")
        },
        execExited: () => {},
      } as unknown as VmsClient
      const outcome = await within(2_000, exec(api))
      if (accepted) expect({ ticks, outcome, out }).toMatchObject({ ticks, outcome: { code: 3 }, out: "last words\n" })
    }
  } finally {
    written.mockRestore()
  }
}, 30_000)

test("a watchdog due inside the grace does not cut it short: output and the exit sent after it are delivered", async () => {
  let out = ""
  const written = spyOn(process.stdout, "write").mockImplementation(((data: unknown, done?: () => void) => {
    out += String(data)
    done?.()
    return true
  }) as typeof process.stdout.write)
  try {
    const idleMs = 400
    const lastPing = 100
    const late = 150
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let gone = 0
    const api = {
      exec: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(held) {
              controller = held
              held.enqueue(line({ type: "started", id: "a".repeat(32), resumable: true, from: "machine" }))
              setTimeout(() => {
                try {
                  held.enqueue(line(nodePing(1)))
                } catch {}
              }, lastPing)
            },
          }),
          { headers: { "x-kyora-keepalive-ms": "20000" } },
        ),
      get: async (id: string) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        gone = Date.now()
        setTimeout(() => {
          controller.enqueue(line({ type: "stdout", data: "last words\n" }))
          controller.enqueue(line({ type: "exit", code: 3 }))
        }, late)
        throw new ApiError(`get ${id}: sandbox ${id} is gone (deleted)`, 404, "not_found")
      },
      execExited: () => {},
    } as unknown as VmsClient
    const run = new AbortController()
    runs.add(run)
    const started = Date.now()
    const work = runExec(api, "sb_test", { cmd: ["sleep", "9999"] }, { json: false, policy: { ...policy, idleMs }, signal: run.signal })
    work.catch(() => {})
    const outcome = await within(3_000, work)
    const watchdog = lastPing + idleMs
    expect(gone - started).toBeLessThan(watchdog)
    expect(gone + late - started).toBeGreaterThan(watchdog)
    expect({ outcome, out }).toMatchObject({ outcome: { code: 3 }, out: "last words\n" })
  } finally {
    written.mockRestore()
  }
})

test("keepalives that come while a slow look is on its way do not set its answer aside", async () => {
  let gets = 0
  const api = {
    exec: async () => stream(nodePing),
    get: async (id: string) => {
      gets++
      await new Promise((resolve) => setTimeout(resolve, 150))
      throw new ApiError(`get ${id}: sandbox ${id} is gone (deleted)`, 404, "not_found")
    },
    execExited: () => {},
  } as unknown as VmsClient
  expect(await within(2_000, exec(api))).toMatchObject({ code: 125, gone: "sandbox sb_test is gone (deleted)" })
  expect(gets).toBe(1)
})

test("a sandbox still there when its guest is quiet is waited on as before, and asked again only after another quiet spell", async () => {
  let gets = 0
  const api = {
    exec: async () => stream(nodePing, 20),
    get: async (id: string) => {
      gets++
      return { id, status: "running" }
    },
    execExited: () => {},
  } as unknown as VmsClient
  const outcome = await within(2_000, exec(api))
  expect(outcome).toMatchObject({ code: 3 })
  expect(gets).toBeGreaterThanOrEqual(2)
  expect(gets).toBeLessThanOrEqual(4)
})

test("a guest that keeps sending its own keepalives costs no status read", async () => {
  let gets = 0
  const api = {
    exec: async () => stream(vmdPing, 20),
    get: async () => {
      gets++
      throw new Error("not asked")
    },
    execExited: () => {},
  } as unknown as VmsClient
  expect(await within(2_000, exec(api))).toMatchObject({ code: 3 })
  expect(gets).toBe(0)
})
