import { afterEach, expect, test } from "bun:test"
import type { Addon } from "../../src/engine.js"

/** An addon without a crate behind it: what it says is what the test posts. */
class Fake {
  static last: Fake
  starts: number[] = []
  holds: boolean[] = []
  waiting: unknown[] = []
  closed = 0
  answer: unknown[] | undefined
  wrong: () => string | null = () => null
  constructor(readonly post: (messages: unknown[]) => void) {
    Fake.last = this
  }
  session() {
    const start = (call: number) => {
      this.starts.push(call)
      if (this.answer) this.waiting.push(call, ...this.answer)
      return this.wrong()
    }
    return { start, reading: () => ({ next: () => {}, close: () => void this.closed++ }) }
  }
  hold(held: boolean) {
    this.holds.push(held)
  }
  take() {
    return this.waiting.splice(0)
  }
  cancel() {}
  settles = true
  settled(call: number) {
    if (this.settles) queueMicrotask(() => this.post([call, 2, undefined, undefined, undefined]))
  }
  /** what the crate heard of its questions */
  heard: string[] = []
  done() {
    this.heard.push("done")
  }
  failed() {
    this.heard.push("failed")
  }
  chunk(_call: number, _ask: number, chunk: Uint8Array | null) {
    this.heard.push(chunk ? "chunk" : "end")
  }
}

let copies = 0
const load = async () => {
  const { Engine } = (await import(`${"../../src/engine.js"}?${copies++}`)) as typeof import("../../src/engine.js")
  const engine = new Engine({ Bridge: Fake } as unknown as Addon, {})
  return { engine, addon: Fake.last }
}

afterEach(() => void delete (globalThis as { Deno?: unknown }).Deno)

test("on Deno a call ends although the addon's call was missed", async () => {
  Object.assign(globalThis, { Deno: {} })
  const { engine, addon } = await load()
  addon.answer = [11, 200, "{}", undefined]
  expect(await engine.call("request", {}, { text: true })).toEqual([11, 200, "{}", undefined])
  expect(addon.holds).toEqual([true, false])
})

test.each(["cancel", "abort"])("the addon's stream is closed at once: %s", async (how) => {
  const { engine, addon } = await load()
  const abort = new AbortController()
  const opened = engine.open({}, { signal: abort.signal }, (problem) => problem)
  addon.post([addon.starts[0], 12, 200, undefined, undefined])
  const stream = await opened
  expect(addon.closed).toBe(0)
  if (how === "cancel") await stream.cancel()
  else abort.abort("enough")
  expect(addon.closed).toBe(1)
})

test("a stream's time is the one from its call on, whatever the clock said when the engine was made", async () => {
  const { now } = performance
  // a spy of Jest's gives nothing once it is restored
  let spied: number | undefined = 1000
  performance.now = () => spied!
  const { engine, addon } = await load().finally(() => (performance.now = now))
  spied = undefined
  const open = async (limits: object, after: number) => {
    const at = addon.starts.length
    const opened = engine.open({ operation: "getObject", ...limits }, {}, (problem) => problem)
    await Bun.sleep(after)
    addon.post([addon.starts[at], 12, 200, undefined, undefined])
    const reader = (await opened).getReader()
    const ended = await Promise.race([reader.closed.then(() => "closed", (error) => error.code), Bun.sleep(150).then(() => "open")])
    await reader.cancel().catch(() => {})
    return ended
  }
  expect(await open({ timeoutMs: null }, 0)).toBe("open")
  expect(await open({ timeoutMs: 5000 }, 0)).toBe("open")
  expect(await open({ timeoutMs: 200 }, 150)).toBe("timeout")
  expect(await open({ timeoutMs: 50 }, 100)).toBe("timeout")
})

test("no timer is left of a stream that is over, or that never opened", async () => {
  const { setTimeout, clearTimeout } = globalThis
  const left = new Set<unknown>()
  const set = (work: () => void, ms: number) => {
    const timer = setTimeout(work, ms)
    left.add(timer)
    return timer
  }
  Object.assign(globalThis, { setTimeout: set, clearTimeout: (timer: Timer) => (left.delete(timer), clearTimeout(timer)) })
  const { engine, addon } = await load().finally(() => Object.assign(globalThis, { setTimeout, clearTimeout }))
  const opened = engine.open({ operation: "getObject", timeoutMs: 60_000 }, {}, (problem) => problem)
  addon.post([addon.starts[0], 12, 200, undefined, undefined])
  const stream = await opened
  expect(left.size).toBe(1)
  await stream.cancel()
  expect(left.size).toBe(0)
  const refused = engine.open({ operation: "getObject", timeoutMs: 60_000 }, {}, (problem) => problem)
  expect(left.size).toBe(1)
  addon.post([addon.starts[1], 1, '{"code":"not_found","status":404}', undefined, undefined])
  expect(await refused.catch((error) => error.problem.status)).toBe(404)
  expect(left.size).toBe(0)
})

test("a stream that nobody reads ends in time, whatever clock the caller has put in place since the call began", async () => {
  const { engine, addon } = await load()
  const { setTimeout, clearTimeout } = globalThis
  const { now } = performance
  const opened = engine.open({ operation: "getObject", timeoutMs: 50 }, {}, (problem) => problem)
  Object.assign(globalThis, { setTimeout: () => 1, clearTimeout: () => {} })
  performance.now = () => -1e6
  try {
    addon.post([addon.starts[0], 12, 200, undefined, undefined])
    const reader = (await opened).getReader()
    expect(await Promise.race([reader.closed.catch((error) => error), Bun.sleep(2000)])).toMatchObject({ code: "timeout", status: 0, operation: "getObject" })
    expect(addon.closed).toBe(1)
  } finally {
    Object.assign(globalThis, { setTimeout, clearTimeout })
    performance.now = now
  }
})

test("the calls of one signal share a listener, which goes with the last of them", async () => {
  const { engine, addon } = await load()
  const { signal } = new AbortController()
  let listeners = 0
  const { addEventListener, removeEventListener } = signal
  signal.addEventListener = (...given: unknown[]) => (listeners++, Reflect.apply(addEventListener, signal, given))
  signal.removeEventListener = (...given: unknown[]) => (listeners--, Reflect.apply(removeEventListener, signal, given))
  for (const round of [1, 2]) {
    const calls = Array.from({ length: 12 }, () => engine.call("request", {}, { signal, text: true }))
    expect([round, listeners]).toEqual([round, 1])
    const ended = addon.starts.splice(0)
    for (const id of ended.slice(1)) addon.post([id, 11, 200, "{}", undefined])
    await Promise.all(calls.slice(1))
    expect(listeners).toBe(1)
    addon.post([ended[0], 11, 200, "{}", undefined])
    await calls[0]
    expect(listeners).toBe(0)
  }
})

test.each([["abort", "enough"], ["error", "broken"]])("of an abort and a source that breaks, the first is what the caller hears of: %s", async (first, reason) => {
  const { engine, addon } = await load()
  const abort = new AbortController()
  let source!: ReadableStreamDefaultController
  const callbacks = { source: new ReadableStream({ start: (made) => void (source = made) }).getReader() }
  const call = engine.call("upload", {}, { signal: abort.signal, callbacks }).catch((error: unknown) => error)
  const [id] = addon.starts
  addon.post([id, 6, 1, id, undefined])
  if (first === "abort") abort.abort("enough")
  source.error("broken")
  await Bun.sleep(1)
  abort.abort("enough")
  addon.post([id, 1, '{"code":"callback_failed","status":0,"reason":{"kind":"failed"}}', undefined, undefined])
  expect(await call).toBe(reason)
})

test.each([
  ["refused", {}, () => '{"code":"no"}'],
  ["thrown", {}, () => { throw new Error("no") }],
  ["not JSON", { size: 1n }, () => null],
] as [string, object, () => string | null][])("a call that never starts leaves nothing behind, and its source to the caller: %s", async (_, args, wrong) => {
  const { engine, addon } = await load()
  addon.wrong = wrong
  let cancelled = 0
  let reports = 0
  const stream = new ReadableStream({ cancel: () => void cancelled++ })
  const source = stream.getReader()
  const call = engine.call("upload", args, { callbacks: { source, report: () => void reports++ } })
  expect(await call.catch((error: { constructor: { name: string } }) => error.constructor.name)).toBe("Unstarted")
  source.releaseLock()
  expect([cancelled, stream.locked]).toEqual([0, false])
  addon.post([1, 4, 1, "{}", undefined])
  expect([reports, addon.holds]).toEqual([0, []])
})

test.each(["request", "open", "download"])("an abort counts for a call that undoes nothing, also when its answer is there already: %s", async (method) => {
  const { engine, addon } = await load()
  const abort = new AbortController()
  const options = { signal: abort.signal }
  const call = (method === "open" ? engine.open({}, options, (problem) => problem) : engine.call(method, {}, options)).catch((error: unknown) => error)
  addon.post([addon.starts[0], 1, '{"code":"not_found","status":404}', undefined, undefined])
  abort.abort("enough")
  expect(await call).toBe("enough")
})

test.each(["the server", "its source"])("an upload whose abort came while it was given up keeps its error, and ends after that: %s", async (whose) => {
  const { engine, addon } = await load()
  addon.settles = false
  const abort = new AbortController()
  const source = new ReadableStream({ pull: (made) => made.error("broken") }).getReader()
  const call = engine.call("upload", {}, { signal: abort.signal, callbacks: { source } }).catch((error: unknown) => error)
  const [id] = addon.starts
  const broken = whose === "its source"
  if (broken) addon.post([id, 6, 1, id, undefined])
  await Bun.sleep(1)
  abort.abort("too late")
  addon.post([id, 1, broken ? '{"code":"callback_failed","status":0,"reason":{"kind":"failed"}}' : '{"code":"denied","status":403}', undefined, undefined])
  expect(await Promise.race([call, Bun.sleep(50).then(() => "waits")])).toBe("waits")
  addon.post([id, 2, undefined, undefined, undefined])
  if (broken) expect(await call).toBe("broken")
  else expect(await call).toMatchObject({ problem: { status: 403 } })
})

test.each([["wants no more", 3], ["closes it", 7]])("a source is given up at once, not at the call's end: the crate %s", async (_, kind) => {
  const { engine, addon } = await load()
  let cancelled = 0
  const source = new ReadableStream({ cancel: () => void cancelled++ }).getReader()
  const call = engine.call("upload", {}, { callbacks: { source } })
  const [id] = addon.starts
  addon.post([id, 6, 1, id, undefined])
  addon.post([id, kind, 1, undefined, undefined])
  await Bun.sleep(1)
  expect([cancelled, addon.heard]).toEqual([1, kind === 3 ? ["failed"] : ["done", "failed"]])
  addon.post([id, 11, 200, "{}", undefined])
  await call
})

test.each([true, false])("a report in whose callback the caller aborts is not taken for heard: %p", async (aborts) => {
  const { engine, addon } = await load()
  const abort = new AbortController()
  const report = () => void (aborts && abort.abort("enough"))
  const call = engine.call("create", {}, { signal: abort.signal, callbacks: { report } }).catch((error: unknown) => error)
  const [id] = addon.starts
  addon.post([id, 4, 1, "{}", undefined])
  expect(addon.heard).toEqual([aborts ? "failed" : "done"])
  addon.post([id, 1, '{"code":"cancelled","status":0}', undefined, undefined])
  await call
})

test.each(["the call ends", "the caller aborts", "the crate has enough", "the source ends with the abort"])("data that breaks off is not taken for its end: %s", async (how) => {
  const { engine, addon } = await load()
  const abort = new AbortController()
  const source = new ReadableStream({ start: (made) => abort.signal.addEventListener("abort", () => how.startsWith("the source") && made.close()) }).getReader()
  const call = engine.call("upload", {}, { signal: abort.signal, callbacks: { source } }).catch(() => {})
  const [id] = addon.starts
  addon.post([id, 6, 1, id, undefined])
  if (how === "the crate has enough") addon.post([id, 3, 1, undefined, undefined])
  else if (how !== "the call ends") abort.abort("enough")
  if (how.startsWith("the source")) await Bun.sleep(1)
  addon.post([id, 1, how === "the call ends" ? '{"code":"denied","status":403}' : '{"code":"cancelled","status":0}', undefined, undefined])
  await call
  await Bun.sleep(1)
  expect(addon.heard).toEqual(["failed"])
})

test.each([[true, 1], [false, 2]])("a command is cancelled once, whoever does it: the crate has done it %p", async (stopped, starts) => {
  const { engine, addon } = await load()
  const abort = new AbortController()
  const call = engine.call("exec", { sandbox: "sb" }, { signal: abort.signal }).catch((error: unknown) => error)
  abort.abort("enough")
  addon.post([addon.starts[0], 1, JSON.stringify({ code: "timeout", execId: "e1", stopped }), undefined, undefined])
  await Bun.sleep(1)
  expect(addon.starts.length).toBe(starts)
  if (!stopped) addon.post([addon.starts[1], 11, 200, "{}", undefined])
  expect(await call).toBe("enough")
})

test.each(["upload", "request", "download"])("a call that undoes nothing it is waited for ends at once: %s", async (method) => {
  const { engine, addon } = await load()
  addon.settles = false
  let given = 0
  const source = new ReadableStream({ cancel: () => void given++ }).getReader()
  const call = engine.call(method, {}, { callbacks: { source } }).catch((error: unknown) => error)
  addon.post([addon.starts[0], 1, '{"code":"too_large","status":413}', undefined, undefined])
  expect(await Promise.race([call, Bun.sleep(100)])).toMatchObject({ problem: { status: 413 } })
  expect(given).toBe(1)
})

test("a call that never starts fails for its own reason, whatever its source does then", async () => {
  const { engine, addon } = await load()
  addon.wrong = () => '{"code":"no"}'
  const abort = new AbortController()
  const source = new ReadableStream({ cancel: () => abort.abort("enough") }).getReader()
  const error = await engine.call("upload", {}, { signal: abort.signal, callbacks: { source } }).catch((error: unknown) => error)
  expect(error).toMatchObject({ why: { problem: { code: "no" } } })
})

test("there is no engine where callbacks would lose their context", async () => {
  const { getBuiltinModule } = process
  Object.assign(process, { getBuiltinModule: undefined })
  await expect(load().finally(() => Object.assign(process, { getBuiltinModule }))).rejects.toThrow("async_hooks")
})
