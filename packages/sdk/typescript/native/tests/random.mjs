// random.mjs <first seed> <seeds> [runs] [more runs]: the same random cases on both engines, each some times. one that
// ends differently is repeated, because an abort or a deadline may win once and lose the next time; what the pure code
// never does is told
import { native, pure } from "./calls.mjs"
import { fill, plan } from "./plan.mjs"

const base = process.env.BASE
const [first, count, runs = 1, again = 12] = process.argv.slice(2).map(Number)
const retry = { maxAttempts: 3, baseDelayMs: 2, maxDelayMs: 8 }
const runtime = globalThis.Bun ? "bun" : globalThis.Deno ? "deno" : `node${process.versions.node.split(".")[0]}`
const wait = (ms) => new Promise((after) => setTimeout(after, ms))
const engines = {
  pure: [pure, await import("./pure.mjs")],
  native: [native, { ...(await import("./engine.mjs")), addon: process.getBuiltinModule("node:module").createRequire(import.meta.url)("./kyora.node") }],
}

function told(error, own) {
  for (const [name, one] of Object.entries(own)) if (error === one) return name
  const { code, status, retryable, retryAfterMs, operation, execId, offsets } = error?.problem ?? error ?? {}
  // whose words are the engine's own
  if (error instanceof TypeError) return "TypeError"
  if (code === undefined) return `${error?.name}: ${error?.message}`
  return JSON.stringify({ code, status, retryable, retryAfterMs: retryAfterMs ?? undefined, operation, execId: execId ?? undefined, offsets: offsets && [offsets.stdout, offsets.stderr] })
}

const sum = (chunk) => chunk.reduce((all, byte) => (all * 31 + byte) >>> 0, chunk.length)

async function once(p, engine, turn) {
  const way = `/${p.seed}-${engine}-${turn}`
  const [make, made] = engines[engine]
  const calls = make(made, base + way, { retry })
  const abort = new AbortController()
  const own = { reason: { why: "enough" }, thrown: new Error("thrown"), broken: new Error("the source broke") }
  const events = []
  let over = false
  let late = 0
  let happened = 0
  let gaveUp = false
  const event = (what) => {
    if (over) late++
    events.push(what)
    const now = happened++ === p.at
    if (now && p.act === "abort" && p.ms === undefined) abort.abort(own.reason)
    if (now && p.act === "throw") throw own.thrown
    if (now && p.act === "reject") return Promise.reject(own.thrown)
    if (p.lag !== undefined) return p.lag ? wait(p.lag) : Promise.resolve()
  }
  if (p.act === "abort" && p.ms !== undefined) setTimeout(() => abort.abort(own.reason), p.ms)
  const options = { signal: abort.signal, timeoutMs: p.timeoutMs }
  const run = {
    request: () => calls.request(options),
    create: () => calls.create({}, { ...options, idempotencyKey: p.key, onReplayed: (replayed) => void event(`replayed ${replayed}`)?.catch(() => {}), onQueued: ({ position }) => void event(`queued ${position}`)?.catch(() => {}) }),
    async exec() {
      const { stdout, stderr, truncated, ...exit } = await calls.exec({ cmd: ["x"] }, { ...options, idleMs: 100, reattachWindowMs: p.windowMs, onOutput: (stream, chunk) => event(`${stream} ${chunk.length} ${sum(chunk)}`) })
      return { ...exit, key: undefined, truncated: [truncated.stdout, truncated.stderr], stdout: sum(stdout), stderr: sum(stderr) }
    },
    async open() {
      const reader = (await calls.open(options)).getReader()
      let size = 0
      let check = 0
      for (;;) {
        const now = size >= p.size * p.part
        if (p.act === "stop" && now) return void (await reader.cancel())
        if (p.act === "abort" && p.ms === undefined && now) abort.abort(own.reason)
        const { done, value } = await reader.read()
        if (done) return { size, check }
        for (const byte of value) check = (check * 31 + byte) >>> 0
        size += value.length
      }
    },
    upload() {
      const { chunks, size, end, lag, bytes } = p.source
      if (bytes) return calls.upload(fill(0, chunks * size), options)
      let at = 0
      return calls.upload(new ReadableStream({
        async pull(controller) {
          if (lag) await wait(lag)
          if (p.act === "abort" && p.ms === undefined && at === p.at) abort.abort(own.reason)
          if (at === p.words) controller.enqueue("words")
          else if (at < chunks) controller.enqueue(fill(size * at++, size))
          // a source that has ended by itself can't be cancelled any more
          else if (end === "close") (gaveUp = true), controller.close()
          else if (end === "error") (gaveUp = true), controller.error(own.broken)
          else await new Promise(() => {})
        },
        cancel() {
          gaveUp = true
        },
      }), options)
    },
  }
  let ended
  const guard = setTimeout(() => (ended ??= "HANGS"), 20_000)
  const call = run[p.kind]().then((value) => `ok ${JSON.stringify(value)}`, (error) => told(error, own))
  ended = await Promise.race([call, wait(20_000).then(() => "HANGS")])
  clearTimeout(guard)
  over = true
  await wait(60)
  const state = () => fetch(`${base}${way}/state`).then((answer) => answer.json())
  const { asked, left, line, cancelled, put } = await state().catch(state)
  return { ended, events, late, gaveUp, asked, left: left - (p.kind === "create" && ended.startsWith("ok") ? 1 : 0), line, cancelled, put: put.join() }
}

/** what has to be the same; how far a call came when time ended it is not */
const timed = (p) => p.act === "abort" || p.timeoutMs < 10_000
const key = (p, { ended, events, cancelled, put, gaveUp }, but) => {
  const cut = timed(p) && !ended.startsWith("ok")
  const how = cut ? ended.replace(/,"offsets":\[[^\]]*\]/, "") : ended
  return `${how} | ${cut ? "" : events.join()} | ${cancelled && but !== "cancel" ? "cancelled" : ""} | ${cut ? "" : put} | ${gaveUp ? "gave up" : ""}`
}
const starts = (some, all) => some.every((one, i) => i >= all.length || one === all[i])

/** where the addon is known to differ from the pure code, and is meant to */
const rows = {
  /** the abort comes with the sandbox or the ticket: its reason comes out, and what this call made is given up */
  abortInReport(p, one) {
    const owned = p.key === undefined || p.replayed === "false"
    return p.kind === "create" && p.act === "abort" && p.ms === undefined && one.ended === "reason" && one.left === (owned || p.queue ? 0 : 1) && (!owned || one.line !== "open")
  },
  /** the abort comes with output: the pure code still gives the result when it has read the exit already */
  abortInOutput: (p, one, pure) => p.kind === "exec" && p.act === "abort" && p.ms === undefined && one.ended === "reason" && pure.some(({ ended }) => ended.startsWith("ok")),
  /** the addon knows the command's id a moment earlier, and so has something to cancel */
  cancelSent: (p, one, pure) => p.kind === "exec" && p.act === "abort" && one.cancelled && pure.some((other) => key(p, other) === key(p, one, "cancel")),
  /** Bun and Deno ask again by themselves when a connection was closed before the answer */
  runtimeAskedAgain: (p, one, pure) => !runtime.startsWith("node") && p.troubles.some(({ refuse }) => refuse) && pure.every((other) => other.asked > one.asked),
  /** time was over between a failure and the next try, so the failure comes out */
  lastFailure: (p, one) => p.timeoutMs < 10_000 && p.troubles.some(({ status, refuse, cut }) => (status >= 429 && one.ended.includes(`"status":${status},"retryable":true`)) || ((refuse || cut !== undefined) && one.ended.includes('"network_error"'))),
  /** time was over while the source was read, which takes the pure code no time when nothing has to be waited for */
  readingSource: (p, one, pure) => p.kind === "upload" && p.timeoutMs < 10_000 && one.ended.includes('"timeout"') && one.ended.includes('"uploadTar"') && pure.some(({ ended }) => ended.includes('"timeout"')),
}

/** the moments at which the pure code is ended when a case is repeated: whatever it does at one of them is fine */
const moments = [1, 1, 0, 0.1, 0.25, 0.5, 0.75, 1.5, 2, 3, 5, 8]
const at = (p, n) => {
  const times = timed(p) && n >= runs ? moments[(n - runs) % moments.length] : 1
  return { ...p, ms: p.ms && p.ms * times, timeoutMs: p.timeoutMs < 10_000 ? Math.max(1, p.timeoutMs * times) : p.timeoutMs }
}

async function compare(seed) {
  const p = plan(seed)
  const seen = { pure: [], native: [] }
  const turn = async (n) => Promise.all(Object.keys(seen).map(async (engine) => seen[engine].push(await once(engine === "pure" ? at(p, n) : p, engine, n))))
  for (let n = 0; n < runs; n++) await turn(n)
  const different = () => {
    const known = new Set(seen.pure.map((one) => key(p, one)))
    const longest = seen.pure.map((one) => one.events).sort((a, b) => b.length - a.length)[0]
    const most = Math.max(...seen.pure.map((one) => one.left))
    const open = seen.pure.some((one) => one.line === "open")
    return seen.native.filter((one) => !known.has(key(p, one)) || !starts(one.events, longest) || one.late || one.left > most || (one.line === "open" && !open))
  }
  if (different().length === 0) return
  for (let n = runs; n < runs + again; n++) await turn(n)
  const left = different().filter((one) => {
    const row = !one.late && Object.keys(rows).find((name) => rows[name](p, one, seen.pure))
    if (row) met[row] = (met[row] ?? 0) + 1
    return !row
  })
  if (left.length === 0) return
  const short = (all) => [...new Set(all.map((one) => `${key(p, one)} left ${one.left} line ${one.line} late ${one.late} asked ${one.asked}`.slice(0, 700)))].slice(0, 6)
  return { seed, runtime, times: `${left.length} of ${seen.native.length}`, plan: p, native: short(left), pure: short(seen.pure) }
}

const met = {}
let seed = first
let bad = 0
await Promise.all(Array.from({ length: 16 }, async () => {
  while (seed < first + count) {
    const found = await compare(seed++)
    if (found && ++bad) console.log(JSON.stringify(found))
  }
}))
console.log(`${count} cases, ${bad} different, known: ${JSON.stringify(met)}`)
