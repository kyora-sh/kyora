// random.mjs <first seed> <seeds> [runs] [more runs]: the same random cases on both engines, each some times. one that
// ends differently is repeated, because an abort or a deadline may win once and lose the next time; what the pure code
// never does is told
import { calls as make, load, SINGLE, small } from "./calls.mjs"
import { fill, plan, sum } from "./plan.mjs"

const base = process.env.BASE
const [first, count, runs = 1, again = 12] = process.argv.slice(2).map(Number)
/** the addon's first try finds an object's encoding, before the troubles begin */
const retry = (engine, p) => ({ maxAttempts: engine === "native" && p.stored ? 4 : 3, baseDelayMs: 2, maxDelayMs: 8 })
const runtime = globalThis.Bun ? "bun" : globalThis.Deno ? "deno" : `node${process.versions.node.split(".")[0]}`
/** Bun and Deno ask again by themselves when a connection closes before the answer's headers are through, so for them it closes after those */
const asksAgain = !runtime.startsWith("node")
const wait = (ms) => new Promise((after) => setTimeout(after, ms))
/** the errors that callbacks reject with, and what is to happen when nobody handles one */
const rejected = new Map()
process.on("unhandledRejection", (error) => {
  if (rejected.has(error)) return rejected.get(error)()
  console.log(`nobody handled ${error?.stack ?? error}`)
  process.exit(1)
})
const engines = { pure: await load("pure"), native: await load("native") }
const inParts = { pure: await small("pure"), native: await small("native") }

function told(error, own) {
  for (const [name, one] of Object.entries(own)) if (error === one) return name
  const { name, class: sort, code, status, retryable, retryAfterMs, operation, execId, offsets } = error ?? {}
  // whose words are the engine's own
  if (error instanceof TypeError) return "TypeError"
  if (code === undefined) return `${error?.name}: ${error?.message}`
  return JSON.stringify({ code, status, retryable, retryAfterMs: retryAfterMs ?? undefined, operation, execId: execId ?? undefined, offsets: offsets && [offsets.stdout, offsets.stderr], name, class: sort })
}

async function once(p, engine, turn) {
  const way = `/${p.seed}-${engine}-${turn}${asksAgain ? "-late" : ""}`
  const calls = make((p.kind === "upload" ? inParts : engines)[engine], base + way, { retry: retry(engine, p), ...(p.clientMs ? { timeoutMs: p.clientMs } : {}) })
  const abort = new AbortController()
  const own = { reason: { why: "enough" }, thrown: new Error("thrown"), broken: new Error("the source broke") }
  const events = []
  let abortedAt
  const stop = () => {
    abortedAt ??= Date.now()
    abort.abort(own.reason)
  }
  let over = false
  let late = 0
  let unhandled = 0
  rejected.set(own.thrown, () => unhandled++)
  let happened = 0
  let gaveUp = false
  let other = false
  let whole = p.source?.bytes
  const event = (what) => {
    if (over) late++
    events.push(what)
    const now = happened++ === p.at
    if (now && p.act === "abort" && p.ms === undefined) stop()
    if (now && p.act === "overtime") return wait(p.timeoutMs + 30).then(() => stop())
    if (now && p.act === "throw") throw own.thrown
    if (now && p.act === "reject") return Promise.reject(own.thrown)
    if (p.gives === "never") return new Promise(() => {})
    if (p.gives === "rejection") return Promise.reject(own.thrown)
    if (p.lag !== undefined) return p.lag ? wait(p.lag) : Promise.resolve()
  }
  const begun = performance.now()
  if (p.act === "abort" && p.ms !== undefined) setTimeout(() => stop(), p.ms)
  const options = { signal: abort.signal, timeoutMs: p.clientMs ? undefined : p.timeoutMs }
  const body = p.act === "body" ? { env: { toJSON: () => stop() } } : {}
  const run = {
    request: () => calls.request(options),
    create: () => calls.create(body, { ...options, idempotencyKey: p.key, onReplayed: (replayed) => event(`replayed ${replayed}`), onQueued: ({ position }) => event(`queued ${position}`) }),
    async exec() {
      const { stdout, stderr, truncated, ...exit } = await calls.exec({ cmd: ["x"], ...body }, { ...options, idleMs: 100, reattachWindowMs: p.windowMs, onOutput: (stream, chunk) => event(`${stream} ${chunk.length} ${sum(chunk)}`) })
      return { ...exit, key: undefined, truncated: [truncated.stdout, truncated.stderr], stdout: sum(stdout), stderr: sum(stderr) }
    },
    async open() {
      const reader = (await (p.kind === "object" ? calls.getStream : calls.open)(options)).getReader()
      let size = 0
      const all = fill(0, p.size)
      for (;;) {
        const now = size >= p.size * p.part
        if (p.act === "stop" && now) return void (await reader.cancel())
        if (p.act === "abort" && p.ms === undefined && now) stop()
        const { done, value } = await reader.read()
        if (done) return { size }
        if (value.some((byte, i) => byte !== all[size + i])) other = true
        size += value.length
      }
    },
    async object() {
      if (p.streamed) return run.open()
      const all = await calls.get(options)
      return { size: all.length, sum: sum(all) }
    },
    upload() {
      const { chunks, size, end, lag, bytes } = p.source
      if (bytes) return calls.upload(fill(0, chunks * size), { ...options, dest: p.dest })
      let at = 0
      return calls.upload(new ReadableStream({
        async pull(controller) {
          if (lag) await wait(lag)
          if (p.act === "abort" && p.ms === undefined && at === p.at) stop()
          if (at === p.words) controller.enqueue("words")
          else if (at < chunks) controller.enqueue(fill(size * at++, size))
          else if (end === "stall") await new Promise(() => {})
          else {
            // a source that has ended by itself can't be cancelled any more
            gaveUp = true
            whole = end === "close"
            if (whole) controller.close()
            else controller.error(own.broken)
          }
        },
        cancel() {
          gaveUp = true
        },
      }), { ...options, dest: p.dest })
    },
  }
  let ended
  const call = run[p.kind]().then((value) => `ok ${JSON.stringify(value)}`, (error) => told(error, own))
  ended = await Promise.race([call, wait(20_000).then(() => "HANGS")])
  const took = performance.now() - begun
  over = true
  const state = () => fetch(`${base}${way}/state`).then((answer) => answer.json())
  const { undoing } = await state().catch(state)
  await wait(60)
  let now = await state().catch(state)
  // nobody waits until a source has heard of the end, or for an upload's cleanup after the deadline
  for (let n = 0; n < 40 && !ended.startsWith("ok") && p.kind === "upload" && ((!gaveUp && !p.source.bytes) || now.upload === "open"); n++) {
    await wait(25)
    now = await state().catch(state)
  }
  const { asked, left, line, cancelled, tickets, upload, aborts, put, dest, deleted, exited, fetched, undoneAt } = now
  return { ended, events, late, gaveUp, whole, other, took, unhandled, tickets, upload, aborts, undoing, undoneAt, abortedAt, deleted, exited, fetched, asked, left: left - (p.kind === "create" && ended.startsWith("ok") ? 1 : 0), line, cancelled, put: put.join(), dest: dest.join() }
}

/** what has to be the same; how far a call came when time ended it is not */
const offsets = /,"offsets":\[[^\]]*\]/
const id = ',"execId":"e1"'
const timed = (p) => p.act === "abort" || p.timeoutMs < 10_000
const key = (p, { ended, events, cancelled, put, dest, gaveUp, unhandled }, but) => {
  const cut = timed(p) && !ended.startsWith("ok")
  const how = cut ? ended.replace(offsets, "") : ended
  return `${but === "known" ? how.replace(id, "") : how} | ${cut ? "" : events.join()} | ${cancelled && !(but === "known" && ended === "reason") ? "cancelled" : ""} | ${cut ? "" : `${put} ${dest}`} | ${gaveUp ? "gave up" : ""} | ${cut ? "" : unhandled}`
}
const starts = (some, all) => some.every((one, i) => i >= all.length || one === all[i])

/** what the server has for the caller: the callbacks of a command, and what a call gives that goes well */
function truth(p) {
  const seen = { stdout: [], stderr: [] }
  const size = { stdout: 0, stderr: 0 }
  const events = p.frames.map(([stream, length]) => {
    const chunk = fill(size[stream], length)
    seen[stream].push(...chunk)
    size[stream] += length
    return `${stream} ${length} ${sum(chunk)}`
  })
  const results = {
    request: () => ({ status: 200, body: { ok: true } }),
    exec: () => ({ exitCode: p.code, signal: null, timedOut: false, durationMs: 5, execId: "e1", truncated: [false, false], stdout: sum(seen.stdout), stderr: sum(seen.stderr) }),
    open: () => ({ size: p.size }),
    object: () => (p.streamed ? { size: p.size } : { size: p.size, sum: sum(fill(0, p.size)) }),
    upload: () => ({ ok: true }),
  }
  const sent = p.kind === "upload" && `${p.source.chunks * p.source.size} ${sum(fill(0, p.source.chunks * p.source.size))}`
  return { events, sent, result: p.kind === "create" || (p.stored === "two" && asksAgain) ? undefined : `ok ${JSON.stringify(results[p.kind]())}` }
}

/** What is wrong whatever the pure code does. */
function wrong(p, one, { events, sent, result }) {
  const { ended, took } = one
  if (rows.node20(p, one)) return
  if (one.fetched && !p.stored) return "went without the addon"
  if (p.stored && !one.fetched && ended.startsWith("ok")) return "the addon read what is for fetch"
  const limit = Math.min(p.timeoutMs, p.act === "abort" && p.ms !== undefined ? p.ms : Infinity)
  // timers may be a little early by this clock, and a create whose next poll would come too late ends at once
  const polls = p.kind === "create" && p.queue > 0
  if (took < limit - 3 && ((ended.includes('"code":"timeout"') && !polls) || (ended === "reason" && p.ms !== undefined))) return "too early"
  if (limit < 10_000 && took > limit + 5000) return "too late"
  if (one.other) return "other bytes"
  if (p.kind === "exec" && ended.includes('"offsets"')) {
    const handed = (stream) => one.events.filter((event) => event.startsWith(stream)).reduce((all, event) => all + Number(event.split(" ")[1]), 0)
    if (JSON.parse(ended).offsets.join() !== [handed("stdout"), handed("stderr")].join()) return "other offsets"
  }
  if (one.late > 0) return "a callback after the end"
  if (one.cancelled > 1 || one.tickets > 1 || one.aborts > 1) return "given up more than once"
  // an upload is given up without the caller once that has aborted or its time is over
  const waits = p.kind !== "upload" || (one.undoneAt < (one.abortedAt ?? Infinity) - 5 && took < p.timeoutMs - 5)
  if (one.undoing > 0 && waits) return "it ended before what it undoes"
  if ((p.kind === "create" || p.kind === "upload") && ended === "reason" && one.undoneAt < one.abortedAt - 5) return "an abort that came too late"
  // what onReplayed and onQueued give is the caller's own, and nobody handles it
  const acted = one.events.length > p.at
  const own = p.kind !== "create" ? 0 : p.gives === "rejection" ? one.events.length - (p.act === "throw" && acted ? 1 : 0) : p.act === "reject" && acted ? 1 : 0
  if (one.unhandled !== own) return `${one.unhandled} rejections that nobody handled, and not ${own}`
  // the callback that aborts came to its end after the deadline, and the command had its name
  if (p.act === "overtime" && one.events.length > p.at && !ended.startsWith("ok") && (ended !== "reason" || one.cancelled !== 1)) return "the late abort was lost"
  if (p.act === "body" && (ended !== "reason" || one.asked > 0)) return "sent after an abort"
  if (p.kind === "exec" && one.cancelled && p.act !== "abort" && p.act !== "overtime") return "a cancel nobody asked for"
  if (p.kind === "exec" && (one.events.length > events.length || !starts(one.events, events))) return "other output"
  if ((p.kind === "request" || p.kind === "object") && one.asked > 3) return "too many tries"
  if (ended === "HANGS") return "no end"
  if (ended === "ok undefined" && p.act === "stop") return
  if (ended.startsWith("ok")) {
    if (result && ended !== result) return "another result"
    if (p.kind === "exec" && one.events.length !== events.length) return "output is missing"
    if (p.kind === "upload" && !one.put.split(",").includes(sent)) return "not the whole upload"
    return p.kind === "create" && one.left < 0 ? "its sandbox is gone" : undefined
  }
  // what a create has heard of and made itself is given up; of an answer that was lost nobody knows
  const owned = p.key === undefined || p.replayed === "false"
  if (p.kind === "create" && one.events.length > 0 && owned && (one.left > 0 || one.line === "open")) return "a sandbox or a ticket is left"
  if (p.kind === "create" && !owned && (one.deleted > 0 || one.line === "left")) return "a sandbox or a ticket of somebody else is gone"
  if (p.kind === "exec" && ended === "reason" && one.events.length > 0 && !one.cancelled && !one.exited) return "the command was not cancelled"
  if (p.kind === "upload" && !p.source.bytes && !one.gaveUp) return "the source is still open"
}

/** where the addon is known to differ from the pure code, and is meant to */
const rows = {
  /** Node 20's `fetch` sometimes never ends when it is stopped while it decodes, whoever asks */
  node20: (p, one) => runtime === "node20" && p.stored !== undefined && timed(p) && one.ended === "HANGS",
  /** an abort in time ends the call with its reason. The pure code may have the sandbox or the exit already, or not hear of the abort while it works */
  aborted: (p, one, pure) => one.ended === "reason" && (p.ms !== undefined || ((p.kind === "create" || p.kind === "exec") && pure.some(({ ended }) => ended.startsWith("ok") || ended.includes('"timeout"')))),
  /** so does the deadline, and the error names what the call was at, also when the server never saw an upload in parts begin */
  inTime(p, one) {
    const names = { request: "getHealth", create: "createSandbox", exec: "execCommand", open: "pullFiles", object: "getObject", upload: one.whole ? "pushFiles" : "uploadTar" }
    const large = p.kind === "upload" && p.source.chunks * p.source.size > SINGLE
    const begins = large && one.asked === 0 && one.ended.includes('"operation":"createUpload"')
    const inParts = p.kind === "upload" && one.upload !== "none" && /"operation":"(createUpload|uploadPart|completeUpload)"/.test(one.ended)
    return p.timeoutMs < 10_000 && one.ended.startsWith('{"code":"timeout","status":0,"retryable":true,') && (begins || inParts || one.ended.includes(`"operation":"${names[p.kind]}"`)) && !one.cancelled
  },
  /** the addon knows the command's id a moment earlier, so it has something to cancel and an error names it */
  known: (p, one, pure) => p.kind === "exec" && timed(p) && pure.some((other) => key(p, other) === key(p, one, "known")),
  /**
   * what came before a connection broke is handed out. Some runtimes' fetch drops what was not read yet, down to the answer's
   * headers and the command's id, so the pure code asks again, or fails where the addon has a stream or can name the command
   */
  kept(p, one, pure) {
    if (p.cuts.length === 0 && !p.troubles.some(({ cut, refuse }) => cut !== undefined || (asksAgain && refuse))) return false
    if (p.streamed) return (one.ended === "ok undefined" || one.ended === "reason") && pure.every(({ ended }) => /"code":"(network_error|timeout)"/.test(ended))
    if (p.kind !== "exec") return false
    const own = one.events.length > p.at && one.ended === { throw: "thrown", reject: "thrown", abort: "reason" }[p.act]
    // without the id it runs the command again, where the addon attaches to it
    const how = ({ ended }) => ended.replace(offsets, "").replace('"attachExec"', '"execCommand"')
    const named = ({ ended }) => ended.includes(id)
    // the server refuses the addon that attaches, which ends the command for it
    const refused = named(one) && one.ended.includes(`"status":${p.troubles[one.asked - 1]?.status},`)
    const sound = own || refused || one.ended.startsWith("ok") || pure.some((other) => how(other) === how(one) || how(other) === how(one).replace(id, ""))
    return sound && pure.every((other) => other.events.length < one.events.length || other.asked > one.asked || (named(one) && !named(other)) || (one.ended.startsWith("ok") && !other.ended.startsWith("ok")))
  },
  /** time was over between a failure and the next try, so the failure comes out */
  lastFailure(p, one) {
    const { status, refuse, cut } = p.troubles[one.asked - 1] ?? {}
    return p.timeoutMs < 10_000 && one.ended.includes(status ? `"status":${status},"retryable":true` : '"network_error"') && (status !== undefined || refuse || cut !== undefined)
  },
  /** time was over when the source had just ended */
  readingSource: (p, one) => p.kind === "upload" && p.timeoutMs < 10_000 && one.whole && one.ended.includes('"timeout"') && one.ended.includes('"uploadTar"'),
}

/** When a case is repeated the pure code has some ms more or less, from none at all to plenty: whatever it does then is fine. */
const moments = [0, -1000, 1000, 0, 3, -3, 10, -10, 30, 100, 300, 0]
const at = (p, n) => {
  const shift = n < runs ? 0 : moments[(n - runs) % moments.length]
  return { ...p, ms: p.ms === undefined ? undefined : Math.max(0, p.ms + shift), timeoutMs: p.timeoutMs < 10_000 ? Math.max(1, p.timeoutMs + shift) : p.timeoutMs }
}

async function compare(seed) {
  const p = plan(seed)
  const seen = { pure: [], native: [] }
  const turn = async (n) => Promise.all(Object.keys(seen).map(async (engine) => seen[engine].push(await once(engine === "pure" ? at(p, n) : p, engine, n))))
  for (let n = 0; n < runs; n++) await turn(n)
  const real = truth(p)
  const different = () => {
    const known = new Set(seen.pure.map((one) => key(p, one)))
    const longest = seen.pure.map((one) => one.events).sort((a, b) => b.length - a.length)[0]
    const most = Math.max(...seen.pure.map((one) => one.left))
    const open = seen.pure.some((one) => one.line === "open")
    const lying = seen.pure.some((one) => one.upload === "open")
    return seen.native.filter((one) => !known.has(key(p, one)) || (one.upload === "open" && !lying) || !starts(one.events, longest) || wrong(p, one, real) || one.left > most || (one.line === "open" && !open))
  }
  if (different().length === 0) return
  for (let n = runs; n < runs + again; n++) await turn(n)
  const left = different().filter((one) => {
    const row = !wrong(p, one, real) && Object.keys(rows).find((name) => rows[name](p, one, seen.pure))
    if (row) (met[row] ??= new Set()).add(seed)
    return !row
  })
  if (left.length === 0) return
  const short = (all) => [...new Set(all.map((one) => `${key(p, one)} left ${one.left} line ${one.line} late ${one.late} asked ${one.asked}`.slice(0, 700)))].slice(0, 6)
  return { seed, runtime, wrong: [...new Set(left.map((one) => wrong(p, one, real)))], times: `${left.length} of ${seen.native.length}`, plan: p, native: short(left), pure: short(seen.pure) }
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
console.log(`${count} cases, ${bad} different, known: ${JSON.stringify(met, (_, one) => (one instanceof Set ? [...one] : one))}`)
