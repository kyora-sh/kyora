import { expect, jest, test } from "bun:test"
import { ApiError, type VmsClient } from "./api"
import { MAX_REATTACH_WINDOW_MS, reattachable, reattachPolicy, runExec } from "./exec"

/** Reattaches tolerate raw network failures and still expire while an attach request hangs. */

const policy = { windowMs: 200, baseDelayMs: 5, maxDelayMs: 20, idleMs: 1_000 }
const initial = () => new Response(`${JSON.stringify({ type: "started", id: "a".repeat(32), resumable: true })}\n${JSON.stringify({ type: "detached", reason: "rollout" })}\n`)

test("a name that does not resolve (ENOTFOUND, EAI_AGAIN) is the network: the reattach goes on and recovers", async () => {
  const dns = (code: string) => Object.assign(new Error(`getaddrinfo ${code} cloud.kyora.sh`), { code })
  const failures = [
    Object.assign(new TypeError("getaddrinfo ENOTFOUND cloud.kyora.sh"), { code: "ENOTFOUND" }),
    dns("ENOTFOUND"),
    dns("EAI_AGAIN"),
    new Error("fetch failed", { cause: dns("EAI_AGAIN") }),
    new ApiError("reattach to the command in sb_test: can't reach https://cloud.kyora.sh (getaddrinfo ENOTFOUND cloud.kyora.sh)", 0),
  ]
  let attempts = 0
  const api = {
    useOnlyNewConnections: () => {},
    exec: async () => initial(),
    attach: async () => {
      const failure = failures[attempts++]
      if (failure) throw failure
      return new Response('{"type":"exit","code":7}\n')
    },
    execExited: () => {},
  } as unknown as VmsClient
  expect(await runExec(api, "sb_test", { cmd: ["true"] }, { json: false, policy })).toMatchObject({ code: 7 })
  expect(attempts).toBe(6)
})

test("only connection and name-resolution errors are worth a reattach among raw errors", () => {
  for (const code of ["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"]) expect(reattachable(Object.assign(new Error(code), { code }))).toBe(true)
  for (const code of ["EACCES", "ENOENT", undefined]) expect(reattachable(Object.assign(new Error("no"), { code }))).toBe(false)
  expect(reattachable(new Error("no", { cause: "ENOTFOUND" }))).toBe(false)
  expect(reattachable(undefined)).toBe(false)
  expect(reattachable("ENOTFOUND")).toBe(false)
})

test("a host that never resolves still gives up at the window, saying why, and the stream counts as lost", async () => {
  const api = {
    useOnlyNewConnections: () => {},
    exec: async () => initial(),
    attach: async () => {
      throw new ApiError("reattach to the command in sb_test: can't reach https://nowhere.invalid (getaddrinfo ENOTFOUND nowhere.invalid)", 0)
    },
  } as unknown as VmsClient
  const at = Date.now()
  const outcome = await runExec(api, "sb_test", { cmd: ["true"] }, { json: false, policy })
  expect(outcome).toMatchObject({ code: 125, lost: true, error: expect.stringMatching(/^exec a{32}: lost the command's stream \(.*getaddrinfo ENOTFOUND nowhere\.invalid\)\) and could not reattach within 200ms; it may still be running in sb_test$/) })
  expect(Date.now() - at).toBeLessThan(1_000)
})

function withWindowEnv<T>(value: string | undefined, body: () => T): T {
  const old = process.env.KYORA_VMS_REATTACH_WINDOW_MS
  if (value === undefined) delete process.env.KYORA_VMS_REATTACH_WINDOW_MS
  else process.env.KYORA_VMS_REATTACH_WINDOW_MS = value
  try {
    return body()
  } finally {
    if (old === undefined) delete process.env.KYORA_VMS_REATTACH_WINDOW_MS
    else process.env.KYORA_VMS_REATTACH_WINDOW_MS = old
  }
}

test("the default exec retry window is ten minutes, and the environment can't stretch it past sixty", () => {
  expect(withWindowEnv(undefined, () => reattachPolicy().windowMs)).toBe(600_000)
  expect(withWindowEnv(undefined, () => reattachPolicy().localWindowMs)).toBe(2_100_000)
  expect(withWindowEnv("5000", () => reattachPolicy().windowMs)).toBe(5_000)
  expect(withWindowEnv("5000", () => reattachPolicy().localWindowMs)).toBe(5_000)
  expect(withWindowEnv("7200000", () => reattachPolicy().localWindowMs)).toBe(3_600_000)
  expect(withWindowEnv(String(10 * 3_600_000), () => reattachPolicy().windowMs)).toBe(MAX_REATTACH_WINDOW_MS)
  expect(MAX_REATTACH_WINDOW_MS).toBe(3_600_000)
  expect(withWindowEnv("3600000", () => reattachPolicy(1_800_000).windowMs)).toBe(1_800_000)
})

/** the notes runExec writes to stderr while `body` runs, as they come (`body` may look at them meanwhile) */
async function notes(body: (lines: string[]) => Promise<unknown>): Promise<string[]> {
  const lines: string[] = []
  const stderr = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(...String(chunk).split("\n").filter(Boolean).map((line) => line.replace(/^\[[^\]]+\] /, "")))
    return true
  }) as typeof process.stderr.write
  try {
    await body(lines)
  } finally {
    process.stderr.write = stderr
  }
  return lines
}

const lines = (...events: Array<Record<string, unknown>>) => new Response(events.map((event) => `${JSON.stringify(event)}\n`).join(""))
const attached = { type: "attached", from: "machine" }

const tick = setImmediate

/** runs `work` on fake timers, jumping to the next timer whenever nothing else is left to run */
async function onFakeTime<T>(work: () => Promise<T>): Promise<{ value: T; elapsed: number }> {
  jest.useFakeTimers()
  try {
    const start = Date.now()
    let settled = false
    const running = work().finally(() => {
      settled = true
    })
    running.catch(() => {})
    for (let turns = 0; !settled; turns++) {
      if (turns > 100_000) throw new Error("fake time did not settle")
      await new Promise<void>((resolve) => tick(resolve))
      if (!settled && jest.getTimerCount() > 0) jest.advanceTimersToNextTimer()
    }
    return { value: await running, elapsed: Date.now() - start }
  } finally {
    jest.useRealTimers()
  }
}

const blipPolicy = () => ({ ...withWindowEnv(undefined, reattachPolicy), stillMs: 3_600_000 })
const broken = (...events: Array<Record<string, unknown>>) => lines({ type: "started", id: "a".repeat(32), resumable: true }, ...events, { type: "detached", reason: "the machine disconnected" })

test("a blip longer than two minutes but inside the window: the output goes on from where it broke, and the exit code is the command's", async () => {
  const out: string[] = []
  const from: unknown[] = []
  let blipEnds = 0
  const api = {
    useOnlyNewConnections: () => {},
    exec: async () => {
      blipEnds = Date.now() + 3 * 60_000
      return broken({ type: "stdout", data: "before " })
    },
    attach: async (_id: string, _exec: string, offsets: unknown) => {
      if (Date.now() < blipEnds) throw new TypeError("fetch failed")
      from.push({ ...(offsets as object) })
      return lines(attached, { type: "stdout", data: "after" }, { type: "exit", code: 7 })
    },
    execExited: () => {},
  } as unknown as VmsClient
  const { value, elapsed } = await onFakeTime(() => notes(() => runExec(api, "sb_test", { cmd: ["true"] }, { json: false, policy: blipPolicy(), output: (_stream, data) => void out.push(String(data)) })))
  expect(value.at(-1)).toBe("reattached")
  expect(out.join("")).toBe("before after")
  expect(from).toEqual([{ stdout: 7, stderr: 0 }])
  expect(elapsed).toBeGreaterThanOrEqual(3 * 60_000)
  expect(elapsed).toBeLessThan(3 * 60_000 + 10_000)
})

test("a blip longer than the window gives up as before: 125, saying how long it tried", async () => {
  let outcome: unknown
  const api = {
    useOnlyNewConnections: () => {},
    exec: async () => broken(),
    attach: async () => {
      throw new ApiError("bad gateway", 502)
    },
  } as unknown as VmsClient
  const { elapsed } = await onFakeTime(() => notes(async () => (outcome = await runExec(api, "sb_test", { cmd: ["true"] }, { json: false, policy: blipPolicy() }))))
  expect(outcome).toMatchObject({ code: 125, exit: null, error: `exec ${"a".repeat(32)}: lost the command's stream (bad gateway) and could not reattach within 10m00s; it may still be running in sb_test` })
  expect(elapsed).toBe(600_000)
})

test("the waits between reattaches double up to the cap, jittered by up to half, never past it", async () => {
  const at: number[] = []
  const api = {
    useOnlyNewConnections: () => {},
    exec: async () => broken(),
    attach: async () => {
      at.push(Date.now())
      throw new TypeError("fetch failed")
    },
  } as unknown as VmsClient
  const policy = blipPolicy()
  await onFakeTime(() => notes(() => runExec(api, "sb_test", { cmd: ["true"] }, { json: false, policy })))
  const waits = at.map((time, index) => time - (index ? at[index - 1]! : at[0]! - policy.baseDelayMs))
  for (const [index, wait] of waits.slice(1).entries()) {
    const nominal = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (index + 1))
    expect(wait).toBeGreaterThanOrEqual(Math.floor(nominal / 2))
    expect(wait).toBeLessThanOrEqual(nominal)
  }
  expect(new Set(waits.slice(-20)).size).toBeGreaterThan(1)
  expect(at.length).toBeLessThanOrEqual(policy.windowMs / (policy.maxDelayMs / 2) + 10)
  expect(at.at(-1)! - at[0]!).toBeLessThanOrEqual(policy.windowMs)
})
