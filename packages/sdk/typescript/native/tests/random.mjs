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
      const { stdout, stderr, truncated, ...exit } = await calls.exec({ cmd: ["x"] }, { ...options, idleMs: 100, reattachWindowMs: 800, onOutput: (stream, chunk) => event(`${stream} ${chunk.length} ${sum(chunk)}`) })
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
          else if (end === "close") controller.close()
          else if (end === "error") controller.error(own.broken)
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
  const { left, line, cancelled, put } = await (await fetch(`${base}${way}/state`)).json()
  return { ended, events, late, gaveUp, left: left - (p.kind === "create" && ended.startsWith("ok") ? 1 : 0), line, cancelled, put: put.join() }
}

/** what has to be the same; how far a call came when time ended it is not */
const timed = (p) => p.act === "abort" || p.timeoutMs < 10_000
const key = (p, { ended, events, cancelled, put, gaveUp }) => {
  const how = timed(p) ? ended.replace(/,"offsets":\[[^\]]*\]/, "") : ended
  return `${how} | ${timed(p) && !ended.startsWith("ok") ? "" : events.join()} | ${cancelled ? "cancelled" : ""} | ${put} | ${gaveUp ? "gave up" : ""}`
}
const starts = (some, all) => some.every((one, i) => i >= all.length || one === all[i])

async function compare(seed) {
  const p = plan(seed)
  const seen = { pure: [], native: [] }
  const turn = async (n) => Promise.all(Object.keys(seen).map(async (engine) => seen[engine].push(await once(p, engine, n))))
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
  const left = different()
  if (left.length === 0) return
  const short = (all) => [...new Set(all.map((one) => `${key(p, one)} left ${one.left} line ${one.line} late ${one.late}`.slice(0, 700)))].slice(0, 4)
  return { seed, runtime, times: `${left.length} of ${seen.native.length}`, plan: p, native: short(left), pure: short(seen.pure) }
}

let seed = first
let bad = 0
await Promise.all(Array.from({ length: 16 }, async () => {
  while (seed < first + count) {
    const found = await compare(seed++)
    if (found && ++bad) console.log(JSON.stringify(found))
  }
}))
console.log(`${count} cases, ${bad} different`)
