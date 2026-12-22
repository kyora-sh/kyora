import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApiError, type CreateSpec, type ExecRequest, type VmsClient } from "./api"
import { END_OF_ARCHIVE, headerBlocks, padding } from "./tar"

/** run() keeps a sandbox whose outputs did not come down, and destroys it otherwise. */

const ENV = { KYORA_VMS_REATTACH_BASE_MS: "5", KYORA_VMS_REATTACH_WINDOW_MS: "300", KYORA_VMS_KEEP_ON_FAILURE_TTL: undefined } as Record<string, string | undefined>
const saved: Record<string, string | undefined> = {}
let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "kyora-run-"))
  writeFileSync(join(root, "main.c"), "int main() {}\n")
  for (const [name, value] of Object.entries(ENV)) {
    saved[name] = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(root, { recursive: true, force: true })
})

function tar(name: string, data: string): Uint8Array<ArrayBuffer> {
  const body = new TextEncoder().encode(data)
  return Buffer.concat([...headerBlocks({ name, type: "file", mode: 0o644, size: body.length, mtime: 0 }), body, padding(body.length), END_OF_ARCHIVE])
}

const dns = () => new ApiError("download /work/out: can't reach https://cloud.kyora.sh (getaddrinfo ENOTFOUND cloud.kyora.sh)", 0)
const exit = (code: number) => new Response(`${JSON.stringify({ type: "started", id: "a".repeat(32), resumable: true })}\n${JSON.stringify({ type: "exit", code })}\n`)

const EIGHT_HOURS = 8 * 3_600_000

interface Fake {
  api: VmsClient
  /** the create's epoch ms, as the server answered it */
  createdAt: number
  created: CreateSpec[]
  destroyed: string[]
  updates: { id: string; change: { ttlSeconds?: number } }[]
  downloads: number
  /** looks at the sandbox (api.get) */
  looks: number
}

interface FakeOptions {
  download: (attempt: number) => Response | Promise<Response>
  exec?: (request: ExecRequest) => Response | Promise<Response>
  attach?: () => Promise<Response>
  update?: (signal?: AbortSignal) => void | Promise<void>
  expiresAt?: (createdAt: number) => string
  /** what the create's answer leaves out, or (expiresAt: null) says is unlimited */
  createReply?: { omit?: ("createdAt" | "expiresAt")[]; unlimited?: boolean }
  create?: (spec: CreateSpec) => void
  name?: string
  /** a look at the sandbox; it is there unless this throws */
  get?: (signal?: AbortSignal) => void | Promise<void>
  /** false: the server's answers name no idle timeout */
  idle?: false
}

function fake(options: FakeOptions): Fake {
  const state: Fake = { api: null as unknown as VmsClient, createdAt: 0, created: [], destroyed: [], updates: [], downloads: 0, looks: 0 }
  let idleSeconds = 1200
  state.api = {
    url: "https://cloud.kyora.sh",
    kind: async () => "vmd",
    create: async (spec: CreateSpec) => {
      state.created.push(spec)
      options.create?.(spec)
      state.createdAt = Date.now()
      idleSeconds = spec.idleSeconds ?? 1200
      const reply: Record<string, unknown> = { id: "sb_0123456789abcdef", name: options.name ?? "quiet-otter", status: "running", createdAt: new Date(state.createdAt).toISOString(), expiresAt: options.createReply?.unlimited ? null : new Date(state.createdAt + EIGHT_HOURS).toISOString(), ...(options.idle === false ? {} : { idleSeconds }) }
      for (const key of options.createReply?.omit ?? []) delete reply[key]
      return reply
    },
    upload: async (_id: string, _dest: string, body: ReadableStream<Uint8Array>) => {
      await new Response(body).arrayBuffer()
      return { bytes: 0, entries: 1, durationMs: 0 }
    },
    exec: async (_id: string, request: ExecRequest) => (options.exec ?? (() => exit(0)))(request),
    attach: async () => (options.attach ?? (() => Promise.reject(new ApiError("gone", 404, "exec_not_found"))))(),
    execExited: () => {},
    useOnlyNewConnections: () => {},
    download: async () => options.download(++state.downloads),
    get: async (id: string, signal?: AbortSignal) => {
      state.looks++
      await options.get?.(signal)
      return { id, status: "running", idleSeconds }
    },
    update: async (id: string, change: { ttlSeconds?: number }, signal?: AbortSignal) => {
      state.updates.push({ id, change })
      await options.update?.(signal)
      return { id, createdAt: new Date(state.createdAt).toISOString(), expiresAt: options.expiresAt?.(state.createdAt) ?? new Date(state.createdAt + (change.ttlSeconds ?? 0) * 1000).toISOString(), ...(options.idle === false ? {} : { idleSeconds }) }
    },
    destroy: async (id: string) => {
      state.destroyed.push(id)
    },
  } as unknown as VmsClient
  return state
}

async function captured(work: () => Promise<number>, onEvent?: (event: Record<string, unknown>) => void | Promise<void>): Promise<{ code: number; notes: string[]; events: Record<string, unknown>[] }> {
  const notes: string[] = []
  const events: Record<string, unknown>[] = []
  const stderr = process.stderr.write.bind(process.stderr)
  const stdout = process.stdout.write.bind(process.stdout)
  process.stderr.write = ((chunk: string | Uint8Array) => {
    notes.push(...String(chunk).split("\n").filter(Boolean).map((line) => line.replace(/^\[[^\]]+\] /, "")))
    return true
  }) as typeof process.stderr.write
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    let blocked: void | Promise<void> = undefined
    for (const line of String(chunk).split("\n").filter(Boolean)) {
      events.push(JSON.parse(line))
      blocked = onEvent?.(events.at(-1)!) ?? blocked
    }
    const done = rest.find((arg) => typeof arg === "function") as (() => void) | undefined
    if (blocked) void blocked.then(() => done?.())
    else done?.()
    return true
  }) as typeof process.stdout.write
  try {
    return { code: await work(), notes, events }
  } finally {
    process.stderr.write = stderr
    process.stdout.write = stdout
  }
}

async function runWith(state: Fake, json = false, outs = ["/work/out"], prepare?: (to: string) => void, spec: CreateSpec = {}, onEvent?: (event: Record<string, unknown>) => void | Promise<void>, keep = false, exec: ExecRequest = { cmd: ["make"] }) {
  const { run } = await import("./run")
  const to = mkdtempSync(join(root, "to-"))
  prepare?.(to)
  const result = await captured(() => run(state.api, { dir: root, git: false, spec, wait: 0, exec, outs, to, keep, json }), onEvent)
  return { ...result, to }
}

const REAPED = "sandbox sb_0123456789abcdef is gone (reaped on its machine (idle timeout, or kyora-vmd restarted))"
const reaped = (action: string) => new ApiError(`${action}: ${REAPED}`, 404, "not_found")

const detachedExec = () => new Response(`${JSON.stringify({ type: "started", id: "a".repeat(32), resumable: true })}\n${JSON.stringify({ type: "detached", reason: "rollout" })}\n`)

test("Ctrl-C after the look said the sandbox ended: 130, and still neither kept nor destroyed, with --keep or without", async () => {
  for (const keep of [true, false]) {
    const state = fake({
      download: () => {
        throw reaped("download /work/out")
      },
      get: () => {
        throw reaped("get sb_0123456789abcdef")
      },
    })
    const { code, notes, events } = await runWith(state, true, ["/work/out"], undefined, {}, (event) => {
      if (event.type === "download") process.emit("SIGINT")
    }, keep)
    expect(code).toBe(130)
    expect(notes.some((line) => line.startsWith("kept "))).toBe(false)
    expect(state.destroyed).toEqual([])
    expect(state.updates).toEqual([])
    expect(events.find((event) => event.type === "gone")).toEqual({ type: "gone", id: "sb_0123456789abcdef", reason: REAPED })
    expect(events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 130, kept: false })
  }
})

test("Ctrl-C while --json writes the gone event: the interrupt still wins", async () => {
  const state = fake({
    exec: detachedExec,
    attach: () => Promise.reject(reaped("reattach to the command in sb_0123456789abcdef")),
    download: () => new Response(tar("out/app", "binary")),
    get: () => {
      throw reaped("get sb_0123456789abcdef")
    },
  })
  const { code, events } = await runWith(state, true, [], undefined, {}, (event) => {
    if (event.type === "gone") process.emit("SIGINT")
  })
  expect(code).toBe(130)
  expect(state.destroyed).toEqual([])
  expect(events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 130, kept: false })
})

test("without a policy, a pull keeps its three tries, for callers with deadlines of their own", async () => {
  const { pull, TRANSFER_ATTEMPTS } = await import("./transfer")
  let attempts = 0
  const api = {
    download: async () => {
      attempts++
      throw new ApiError("download /work/out: unavailable", 503)
    },
  } as unknown as VmsClient
  await captured(async () => {
    await expect(pull(api, "sb_test", "/work/out", mkdtempSync(join(root, "to-")))).rejects.toThrow("download /work/out: unavailable")
    return 0
  })
  expect(attempts).toBe(TRANSFER_ATTEMPTS)
}, 10_000)

test("Ctrl-C while --json writes the kept event: the interrupt still wins", async () => {
  const state = fake({ download: () => {
    throw dns()
  } })
  const { code, events } = await runWith(state, true, ["/work/out"], undefined, {}, (event) => {
    if (event.type === "kept") process.emit("SIGINT")
  })
  expect(code).toBe(130)
  expect(state.destroyed).toEqual(["sb_0123456789abcdef"])
  expect(events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 130, kept: false })
})

const execLimit = (after?: number) => new ApiError("exec in sb_0123456789abcdef: this sandbox's limit of 32 execs is reached; wait for one to finish or cancel it", 429, "exec_limit", after)

/** pause()'s waits (1 s to a minute) end at once, on a clock moved on by each wait */
async function onSkippedWaits<T>(work: (clock: { advance: (ms: number) => void; stop: () => void }) => Promise<T>): Promise<T> {
  const realNow = Date.now
  const realTimeout = globalThis.setTimeout
  let offset = 0
  let skipping = true
  Date.now = () => realNow() + offset
  globalThis.setTimeout = ((handler: () => void, ms?: number) => {
    if (!skipping || ms === undefined || ms < 1_000 || ms > 60_000) return realTimeout(handler, ms)
    offset += ms
    return realTimeout(handler, 0)
  }) as unknown as typeof setTimeout
  try {
    return await work({ advance: (ms) => (offset += ms), stop: () => (skipping = false) })
  } finally {
    Date.now = realNow
    globalThis.setTimeout = realTimeout
  }
}

test("a --timeout over 5 minutes is the waits' only bound: a wait ending past 5 minutes still takes its try", async () => {
  let tries = 0
  const { code, state } = await onSkippedWaits(async (clock) => {
    const state = fake({
      exec: () => {
        if (++tries > 1) {
          clock.stop()
          return exit(0)
        }
        clock.advance(270_000)
        throw execLimit(60_000)
      },
      download: () => new Response(tar("out/app", "binary")),
    })
    const { code } = await runWith(state, false, [], undefined, {}, undefined, false, { cmd: ["make"], timeoutSeconds: 600 })
    return { code, state }
  })
  expect(code).toBe(0)
  expect(tries).toBe(2)
  expect(state.destroyed).toEqual(["sb_0123456789abcdef"])
})

test("a refused exec's wait is the server's, from 1 s to a minute, and 5 s when it names none", async () => {
  const { execStartWaitMs } = await import("./run")
  expect(execStartWaitMs(execLimit(30_000))).toBe(30_000)
  expect(execStartWaitMs(execLimit(600_000))).toBe(60_000)
  expect(execStartWaitMs(execLimit())).toBe(5_000)
  for (const after of [0, -5_000, 200, Number.NaN]) expect(execStartWaitMs(execLimit(after))).toBe(1_000)
})
