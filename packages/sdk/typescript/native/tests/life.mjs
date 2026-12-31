// life.mjs <engine> <case>: a program of its own for each case, against the server at BASE
import { AsyncLocalStorage } from "node:async_hooks"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import { calls, load, small } from "./calls.mjs"

const base = process.env.BASE
const never = new Promise(() => {})
const wait = (ms) => new Promise((after) => setTimeout(after, ms))
const collect = globalThis.gc ?? (() => Bun.gc(true))
const client = (made, way = "") => calls(made, base + way)

async function drain(stream) {
  let size = 0
  for await (const chunk of stream) size += chunk.length
  return size
}

/** until the server is through with these streams */
async function over(ways, meanwhile = () => {}) {
  let open = ways
  for (let i = 0; open.length && i < 150; i++) {
    meanwhile()
    await wait(20)
    const through = await (await fetch(`${base}/over`)).json()
    open = ways.filter((way) => !through.includes(way))
  }
  if (open.length) throw new Error(`still open: ${open}`)
}

const slow = (ms) => new ReadableStream({
  async pull(controller) {
    await wait(ms)
    controller.enqueue(new Uint8Array(1000))
  },
})

/** what a worker does until it is ended */
const work = {
  request: async (made) => { for (;;) await Promise.all([1, 2, 3].map(() => client(made).request())) },
  exec: (made) => client(made, "/loud").exec({ cmd: ["x"] }, { onOutput() {} }),
  callback: (made) => client(made, "/loud").exec({ cmd: ["x"] }, { onOutput: () => wait(1) }),
  report: async (made) => { for (;;) await client(made, "/line").create({}, { onQueued: () => {}, onReplayed: () => {} }) },
  download: async (made) => { for (;;) await drain(await client(made).open()) },
  unread: async (made) => { for (;;) (await client(made, "/loud").open()).getReader().read() },
  upload: (made) => client(made).upload(slow(1)),
  bytes: async (made) => { for (;;) await client(made).upload(new Uint8Array(200_000)) },
}

const check = (bytes) => bytes.reduce((all, byte) => (all * 31 + byte) >>> 0, 0)

/** hands everything a client gives in bytes to the main thread, without a copy */
async function give(made) {
  const kyora = client(made)
  const all = []
  const { stdout, stderr } = await kyora.exec({ cmd: ["x"] }, { onOutput: (_, chunk) => void all.push(chunk) })
  for await (const chunk of await kyora.open()) all.push(chunk)
  const full = [stdout, stderr, ...all].filter((bytes) => bytes.length > 0)
  parentPort.postMessage(full.map((bytes) => ({ bytes, sum: check(bytes) })), [...new Set(full.map(({ buffer }) => buffer))])
}

/** "ends": the program has nothing left to do; "stays": something holds it */
const alive = {
  idle: async (made) => void client(made),
  answered: async (made) => void (await client(made).request()),
  asked: async (made) => void client(made, "/hang").request().catch(() => {}),
  pause: async (made) => void client(made, "/later").request().catch(() => {}),
  aborted: async (made) => {
    const abort = new AbortController()
    const call = client(made, "/hang").request({ signal: abort.signal })
    setTimeout(() => abort.abort("enough"), 20)
    await call.catch(() => {})
  },
  line: async (made) => void client(made, "/queue").create({}).catch(() => {}),
  exec: async (made) => void client(made, "/stall").exec({ cmd: ["x"] }).catch(() => {}),
  callback: async (made) => void client(made).exec({ cmd: ["x"] }, { onOutput: () => never }).catch(() => {}),
  source: async (made) => void client(made).upload(new ReadableStream({ pull: () => never })).catch(() => {}),
  small: async (made) => void (globalThis.kept = await client(made).open()),
  large: async (made) => void (globalThis.kept = await client(made, "/loud").open()),
  stalled: async (made) => void (globalThis.kept = await client(made, "/stall").open()),
  reading: async (made) => {
    const reader = (await client(made, "/stall").open()).getReader()
    await reader.read()
    reader.read().catch(() => {})
  },
  paused: async (made) => {
    globalThis.kept = (await client(made, "/loud").open({ timeoutMs: 60_000 })).getReader()
    await globalThis.kept.read()
  },
  read: async (made) => void (await drain(await client(made).open())),
  /** ends in the middle of a part, so the upload is still to be aborted */
  owed: async (made) => {
    const abort = new AbortController()
    const call = client(made, "/owed").upload(new Uint8Array(65 << 20), { signal: abort.signal })
    setTimeout(() => abort.abort("enough"), 500)
    await call.catch(() => {})
  },
  cancelled: async (made) => void (await (await client(made, "/loud").open()).cancel()),
  /** the sandbox is there, and the caller's own code fails */
  unwanted: async (made) => void client(made, "/unwanted").create({}, { onReplayed: () => { throw new Error("no") } }).catch(() => {}),
  stopped: async (made) => {
    const abort = new AbortController()
    client(made, "/loud-stopped").exec({ cmd: ["x"] }, { signal: abort.signal, onOutput: () => abort.abort("enough") }).catch(() => {})
  },
}

const cases = {
  /** workers that end in the middle of every kind of call, and the environment that is left goes on */
  async terminate(engine, made) {
    for (let round = 0; round < Number(process.env.ROUNDS ?? 3); round++) await Promise.all(Object.keys(work).map(async (kind) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { engine, kind } })
      await new Promise((on, failed) => (worker.once("message", on), worker.once("error", failed)))
      await wait(Math.random() * 12)
      await worker.terminate()
    }))
    await client(made).request()
  },
  /** a client goes with its last call, and not before */
  async collected(engine, made) {
    const calls = [client(made).request(), client(made).exec({ cmd: ["x"] }, { onOutput() {} }), client(made).open().then(drain)]
    for (let i = 0; i < 20; i++) {
      collect()
      await wait(1)
    }
    const [answer, exit, size] = await Promise.all(calls)
    if (answer.status !== 200 || exit.exitCode !== 0 || size === 0) throw new Error("a call was lost")
  },
  /** a stream without a deadline that nobody holds any more lets go of its connection */
  async dropped(engine, made) {
    const ways = ["stall", "loud"].map((way) => `${way}-dropped${process.pid}`)
    for (const way of ways) await (async () => void (await client(made, `/${way}`).open()))()
    await over(ways, collect)
  },
  /** who waits for nothing but a stream's end hears of its deadline, whatever is collected until then */
  async awaited(engine, made) {
    const ends = async () => {
      const reader = (await client(made, "/stall").open({ timeoutMs: 300 })).getReader()
      const error = await reader.closed.catch((error) => error)
      return `${error.code} ${await reader.read().catch((again) => again === error)}`
    }
    const all = Promise.all(Array.from({ length: 5 }, ends))
    const timer = setInterval(collect, 20)
    const seen = await Promise.race([all, wait(5000).then(() => ["never"])])
    clearInterval(timer)
    if (seen.some((one) => one !== "timeout true")) throw new Error(seen.join())
  },
  /** a stream that is cancelled or aborted lets go before anything is collected */
  async closed(engine, made) {
    const ways = ["cancel", "abort"].map((how) => `stall-${how}${process.pid}`)
    const abort = new AbortController()
    globalThis.kept = await Promise.all(ways.map((way) => client(made, `/${way}`).open({ signal: abort.signal })))
    await globalThis.kept[0].cancel()
    abort.abort("enough")
    await over(ways)
  },
  /** what came before the deadline is still handed out, one after the other, and nothing once the call is over */
  async late(engine, made) {
    const seen = []
    const onOutput = async () => {
      seen.push("in")
      await wait(250)
      seen.push("out")
    }
    const call = client(made, "/few").exec({ cmd: ["x"] }, { timeoutMs: 1000, onOutput })
    seen.push(await call.then(() => "a result", (error) => error.code))
    await wait(500)
    if (seen.join() !== `${"in,out,".repeat(5)}timeout`) throw new Error(seen.join())
  },
  /** ends its creates in the moment they have their sandbox or their ticket. What goes is what this call made */
  async given(engine, made) {
    const thrown = () => {
      throw "enough"
    }
    const ends = { abort: (abort) => abort.abort("enough"), throw: thrown, both: (abort) => (abort.abort("less"), thrown()) }
    for (const [way, idempotencyKey] of [["made", "mine"], ["again", "mine"], ["unsaid", "mine"], ["unsaid-fresh"]]) for (const place of ["sandbox", "queue"]) for (const [how, end] of Object.entries(ends)) {
      const abort = new AbortController()
      const call = client(made, `/given-${way}-${place}-${how}`).create({}, { idempotencyKey, signal: abort.signal, onReplayed: () => end(abort) })
      const reason = await call.then(() => "a sandbox", (error) => error)
      if (reason !== "enough") throw new Error(`${way} ${place} ${how}: ${reason}`)
    }
  },
  async clients(engine, made) {
    const round = async () => {
      for (let i = 0; i < 2000; i++) await client(made).request()
      for (let i = 0; i < 5; i++) {
        collect()
        await wait(20)
      }
      return process.memoryUsage().rss / 1048576
    }
    await round()
    const first = await round()
    await round()
    const last = await round()
    if (last > first + 25) throw new Error(`${first.toFixed(0)} MB grew to ${last.toFixed(0)} MB`)
  },
  /** the package twice, once with the same addon and once with an addon of its own */
  async copies(engine, made) {
    const all = [made, ...(await Promise.all([load(engine, ".", "?copy"), load(engine, "./other")]))]
    if (new Set(all.map(({ Kyora }) => Kyora)).size !== 3) throw new Error("not a copy")
    const clients = all.map((made) => client(made))
    await Promise.all(Array.from({ length: 60 }, async (_, i) => {
      const kyora = clients[i % 3]
      await Promise.all([kyora.request(), kyora.exec({ cmd: ["x"] }, { onOutput() {} }), kyora.open().then(drain)])
    }))
  },
  /** a source is given up with its call, and one that yields no bytes fails it */
  async sources(engine, made) {
    let cancelled
    const given = new Promise((resolve) => (cancelled = resolve))
    const abort = new AbortController()
    const call = client(made).upload(new ReadableStream({ pull: () => never, cancel: cancelled }), { signal: abort.signal })
    setTimeout(() => abort.abort("enough"), 20)
    const reason = await call.then(() => "nothing", (error) => error)
    if (reason !== "enough") throw new Error(`the call ended with ${reason}`)
    await Promise.race([given, wait(3000).then(() => Promise.reject(new Error("the source was not cancelled")))])
    const words = new ReadableStream({ pull: (controller) => controller.enqueue("words") })
    const answer = client(made).upload(words).then(() => "an answer", (error) => error)
    const error = await Promise.race([answer, wait(3000).then(() => "nothing")])
    if (!(error instanceof TypeError)) throw new Error(`a source of words ended with ${error}`)
  },
  /** what a call gives belongs to JavaScript: a worker can hand it to another thread and end */
  async moved(engine) {
    const all = []
    for (let i = 0; i < 20; i++) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { engine, kind: "give" } })
      const ended = new Promise((resolve) => worker.once("exit", resolve))
      all.push(...(await new Promise((on, failed) => (worker.once("message", on), worker.once("error", failed)))))
      await ended
    }
    for (const { bytes, sum } of all) if (bytes.length === 0 || check(bytes) !== sum) throw new Error(`${bytes.length} bytes are not what they were`)
  },
  /** a callback runs in the async context of its own call, not in that of the first client */
  async context(engine, made) {
    const store = new AsyncLocalStorage()
    const seen = []
    const kyora = store.run("first", () => client(made))
    await store.run("first", () => kyora.request())
    const note = (what) => void seen.push(`${what} ${store.getStore()}`)
    const source = () => new ReadableStream({
      pull(controller) {
        note("pull")
        controller.enqueue(new Uint8Array(1000))
        controller.close()
      },
    }, { highWaterMark: 0 })
    const open = new ReadableStream({ pull: () => never, cancel: () => note("cancel") }, { highWaterMark: 0 })
    await Promise.all([
      store.run("exec", () => kyora.exec({ cmd: ["x"] }, { onOutput: () => note("output") })),
      store.run("create", () => client(made, "/given-made-sandbox").create({}, { onReplayed: () => note("replayed") })),
      store.run("upload", () => kyora.upload(source())),
      store.run("give up", () => client(made, "/hang").upload(open, { timeoutMs: 200 }).catch(() => {})),
    ])
    await wait(50)
    const told = [...new Set(seen)].sort().join()
    if (told !== "cancel give up,output exec,pull upload,replayed create") throw new Error(told)
  },
  /** a call that never starts lets go of its source too */
  async refused(engine, made) {
    let cancelled = 0
    const source = () => new ReadableStream({ cancel: () => void cancelled++ })
    const reason = await client(made).upload(source(), { signal: AbortSignal.abort("enough") }).catch((error) => error)
    if (reason !== "enough") throw new Error(`the call ended with ${reason}`)
    await wait(20)
    if (cancelled !== 1) throw new Error("the source is still open")
  },
  /** what an object's headers say */
  async heads(engine, made) {
    const told = JSON.stringify(await client(made).head())
    if (told !== '{"size":1234,"etag":"\\"\u00c3\u00a9\\"","contentType":"text/plain, text/html","lastModified":null}') throw new Error(told)
  },
  /** what the caller's callbacks give: only the promise of onOutput is waited for */
  async callbacks(engine, made) {
    let unhandled = 0
    process.on("unhandledRejection", (error) => (error === "rejected" ? unhandled++ : console.error(error)))
    const calls = {
      onOutput: (onOutput) => client(made).exec({ cmd: ["x"] }, { onOutput }),
      onReplayed: (onReplayed) => client(made).create({}, { onReplayed }),
      onQueued: (onQueued) => client(made, "/line").create({}, { onQueued }),
    }
    const seen = {}
    for (const [name, call] of Object.entries(calls)) for (const how of ["settles", "never settles", "rejects", "throws"]) {
      let settled = false
      const gives = {
        "settles": () => wait(400).then(() => void (settled = true)),
        "never settles": () => never,
        "rejects": () => Promise.reject("rejected"),
        "throws": () => {
          throw "thrown"
        },
      }
      let first = true
      unhandled = 0
      const ended = call(() => (first ? ((first = false), gives[how]()) : undefined)).then(() => "a result", (error) => error)
      const end = await Promise.race([ended, wait(1500).then(() => "no end")])
      const before = settled
      await wait(20)
      seen[`${name} ${how}`] = `${end}${before ? " after it" : ""}${unhandled ? ", unhandled" : ""}`
    }
    const ignored = (name) => ({ [`${name} settles`]: "a result", [`${name} never settles`]: "a result", [`${name} rejects`]: "a result, unhandled", [`${name} throws`]: "thrown" })
    const waited = { "onOutput settles": "a result after it", "onOutput never settles": "no end", "onOutput rejects": "rejected", "onOutput throws": "thrown" }
    const expected = { ...waited, ...ignored("onReplayed"), ...ignored("onQueued") }
    if (JSON.stringify(seen) !== JSON.stringify(expected)) throw new Error(JSON.stringify(seen, null, 1))
    // an abort ends the call as well, whatever they gave
    for (const name of ["onReplayed", "onQueued"]) {
      const abort = new AbortController()
      const call = client(made, `/queue-made-${name}`).create({}, { signal: abort.signal, [name]: () => never })
      setTimeout(() => abort.abort("enough"), 50)
      const reason = await Promise.race([call.catch((error) => error), wait(1500).then(() => "no end")])
      if (reason !== "enough") throw new Error(`${name}: ${reason}`)
    }
    console.log("done")
    process.exit(0)
  },
  /** a call that fails ends after what it undoes, which the server takes 300 ms for: the program may exit then */
  async undoing(engine, made) {
    const throws = () => {
      throw "enough"
    }
    const aborted = (call) => {
      const abort = new AbortController()
      setTimeout(() => abort.abort("enough"), 1900)
      return call(abort.signal)
    }
    /** aborts once the server was asked to undo the call, which it takes its time for: too late to change how the call ends */
    const tooLate = async (name, call) => {
      const way = `/${name}-slow-${process.pid}`
      const abort = new AbortController()
      const deletes = async () => (await fetch(`${base}/deletes${way}`)).json()
      const before = await deletes()
      const watch = async () => ((await deletes()) > before ? abort.abort("too late") : wait(10).then(watch))
      watch()
      return call(client(name.startsWith("parts") ? await small(engine) : made, way), { signal: abort.signal }).catch((error) => Promise.reject((error?.problem ?? error)?.code ?? error))
    }
    /** a source that breaks in the second part */
    const breaks = () => {
      let given = 0
      return new ReadableStream({ pull: (controller) => (given++ < 3 ? controller.enqueue(new Uint8Array(40_000)) : controller.error("enough")) })
    }
    const large = new Uint8Array(200_000)
    const calls = {
      sandbox: [300, () => client(made).create({}, { onReplayed: throws })],
      queued: [300, () => client(made, "/line").create({}, { onQueued: throws })],
      line: [2300, () => client(made, "/queue").create({}, { timeoutMs: 2000 })],
      left: [2200, () => aborted((signal) => client(made, "/queue-left").create({}, { signal, timeoutMs: 2000 }))],
      command: [2200, () => aborted((signal) => client(made, "/stall").exec({ cmd: ["x"] }, { signal, timeoutMs: 2000 }))],
      busy: [2200, () => aborted((signal) => client(made, `/stall-busy-${process.pid}`).exec({ cmd: ["x"] }, { signal }))],
      attached: [300, () => client(made, "/stall-attached").attach("e1", { signal: AbortSignal.abort("enough") })],
      late: [3500, () => tooLate("queue", (kyora, options) => kyora.create({}, { ...options, timeoutMs: 2000 })), "timeout"],
      refused: [1500, () => tooLate("queue-lost", (kyora, options) => kyora.create({}, options)), "not_found"],
      reported: [1500, () => tooLate("queue-reported", (kyora, options) => kyora.create({}, { ...options, onQueued: throws }))],
      replayed: [1500, () => tooLate("replayed", (kyora, options) => kyora.create({}, { ...options, onReplayed: throws }))],
      restored: [2500, () => tooLate("restore", (kyora, options) => kyora.restore(options)), "not_found"],
      part: [1500, () => tooLate("parts-denied", (kyora, options) => kyora.upload(large, options)), "denied"],
      parts: [1500, () => tooLate("parts-unfinished", (kyora, options) => kyora.upload(large, options)), "unfinished"],
      source: [1500, () => tooLate("parts-source", (kyora, options) => kyora.upload(breaks(), options))],
      object: [1500, () => tooLate("parts-denied-object", (kyora, options) => kyora.put(large, options)), "denied"],
      objects: [1500, () => tooLate("parts-unfinished-object", (kyora, options) => kyora.put(large, options)), "unfinished"],
    }
    const seen = await Promise.all(Object.entries(calls).map(async ([name, [least, call, end = "enough"]]) => {
      const begun = performance.now()
      const error = await call().catch((error) => error)
      const took = performance.now() - begun
      return (name !== "line" && error !== end) || took < least - 20 || took > least + 3500 ? `${name}: ${error} after ${took} ms` : ""
    }))
    console.log(seen.filter(Boolean).join("\n") || "done")
    process.exit(0)
  },
  /** the server refuses a stream after its first bytes: nobody waits for the next ones */
  async early() {
    const { Engine } = await import("./engine.mjs")
    const addon = process.getBuiltinModule("node:module").createRequire(import.meta.url)(`@kyora-sh/sdk-${process.platform}-${process.arch}`)
    const engine = new Engine(addon, { baseUrl: `${base}/early`, token: "a-token-for-tests", userAgent: "tests", timeoutMs: 20_000, builtInRoots: true })
    let given = 0
    let cancelled = 0
    const source = new ReadableStream({ pull: (controller) => (given++ ? never : controller.enqueue(new Uint8Array(1000))), cancel: () => void cancelled++ }).getReader()
    const call = engine.call("request", { operation: "pushFiles", path: { id: "sb" }, query: {} }, { text: true, callbacks: { source } }).catch(({ problem }) => problem?.status)
    const status = await call
    if (status !== 413 || cancelled !== 1) throw new Error(`${status}, given up ${cancelled} times`)
  },
  /** time is over for a stream while nobody reads it, with a chunk that waits or without */
  async time(engine, made) {
    const ways = ["loud", "stall"].map((way) => `${way}-time-${engine}${process.pid}`)
    for (const way of ways) {
      const reader = (await client(made, `/${way}`).open({ timeoutMs: 400 })).getReader()
      await reader.read()
      const begun = performance.now()
      const error = await Promise.race([reader.closed.then(() => "the end", (error) => error), wait(5000)])
      const took = performance.now() - begun
      const next = await reader.read().catch((error) => error)
      if (error?.code !== "timeout" || error.message !== "pullFiles: the deadline passed" || next !== error || took > 2000) throw new Error(`${way}: ${error} after ${took} ms, then ${next}`)
    }
    await over(ways)
  },
  /** one signal for many calls: no warning, and all of them end */
  async shared(engine, made) {
    const abort = new AbortController()
    const { signal } = abort
    const calls = Array.from({ length: 40 }, () => client(made, "/hang").request({ signal }).catch((error) => error))
    const streams = await Promise.all(Array.from({ length: 20 }, () => client(made, "/loud").open({ signal })))
    await Promise.all(Array.from({ length: 40 }, () => client(made).request({ signal })))
    await wait(100)
    abort.abort("enough")
    const reasons = await Promise.all([...calls, ...streams.map((stream) => drain(stream).catch((error) => error))])
    if (reasons.length !== 60 || reasons.some((reason) => reason !== "enough")) throw new Error(`${reasons}`)
  },
  /** a server that doesn't accept: its queue is full, so nothing answers the next connect */
  async full() {
    const stuck = new Worker(new URL(import.meta.url), { workerData: { kind: "stuck" } })
    const port = await new Promise((told) => stuck.once("message", told))
    const { connect } = await import("node:net")
    const queue = Array.from({ length: 5 }, () => connect(port, "127.0.0.1").on("error", () => {}))
    await wait(300)
    const { Engine } = await import("./engine.mjs")
    const addon = process.getBuiltinModule("node:module").createRequire(import.meta.url)(`@kyora-sh/sdk-${process.platform}-${process.arch}`)
    const engine = new Engine(addon, { baseUrl: `http://127.0.0.1:${port}`, token: "a-token-for-tests", userAgent: "tests", timeoutMs: 20_000, connectMs: 300, retry: { maxAttempts: 2, baseDelayMs: 1 } })
    const begun = performance.now()
    const code = await engine.call("request", { operation: "getHealth", path: {}, query: {} }, { text: true }).catch(({ problem }) => problem?.code)
    const took = performance.now() - begun
    for (const socket of queue) socket.destroy()
    await stuck.terminate()
    if (code !== "network_error" || took < 580 || took > 5000) throw new Error(`${code} after ${took} ms`)
  },
  /** the caller's code goes on after the deadline and aborts then: the command is stopped, or left when they want that */
  async overtime(engine, made) {
    const block = (ms) => {
      for (const until = Date.now() + ms; Date.now() < until;);
    }
    for (const [how, linger, options] of [["waits", wait], ["blocks", block], ["leaves", wait, { cancelOnAbort: false }]]) {
      const abort = new AbortController()
      let first = true
      const onOutput = async () => {
        if (!first) return
        first = false
        await linger(600)
        abort.abort("enough")
      }
      const plain = () => void (first && ((first = false), linger(600), abort.abort("enough")))
      const call = client(made, `/few-overtime-${how}`).exec({ cmd: ["x"] }, { timeoutMs: 300, signal: abort.signal, onOutput: linger === block ? plain : onOutput, ...options })
      const reason = await call.then(() => "a result", (error) => error)
      if (reason !== "enough") throw new Error(`${how}: ${reason}`)
    }
  },
  /** an abort out of the caller's own code in a body comes before the request */
  async serialized(engine, made) {
    const bodies = { toJSON: (end) => ({ toJSON: end }), getter: (end) => ({ get A() { return end() } }), throw: (end) => ({ toJSON: () => { throw end() } }) }
    for (const [how, body] of Object.entries(bodies)) for (const kind of ["exec", "create"]) {
      const abort = new AbortController()
      const env = body(() => (abort.abort("enough"), "less"))
      const call = client(made, `/stall-serialized-${how}`)[kind]({ cmd: ["x"], env }, { signal: abort.signal })
      const reason = await Promise.race([call.then(() => "a result", (error) => error), wait(2000).then(() => "nothing")])
      if (reason !== "enough") throw new Error(`${how} ${kind}: ${reason}`)
    }
  },
  async exit(engine, made) {
    for (const kind of ["exec", "callback", "download", "upload", "report"]) work[kind](made).catch(() => {})
    await wait(Math.random() * 12)
    console.log("done")
    process.exit(0)
  },
}

if (isMainThread) {
  const [engine, name] = process.argv.slice(2)
  const made = await load(engine)
  if (cases[name]) await cases[name](engine, made)
  else await alive[name](made)
  console.log("done")
} else {
  const { engine, kind } = workerData
  if (kind === "stuck") {
    const { createServer } = await import("node:net")
    const server = createServer().listen({ port: 0, host: "127.0.0.1", backlog: 1 }, () => {
      parentPort.postMessage(server.address().port)
      // it never accepts
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000)
    })
    await never
  }
  const made = await load(engine)
  if (kind === "give") await give(made)
  else {
    work[kind](made).catch(() => {})
    parentPort.postMessage("on")
  }
}
