/** what happens in a random case, on the server and in the program, all of it out of the seed */
export function plan(seed) {
  let state = (seed * 0x9e3779b1) >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  const below = (n) => Math.floor(next() * n)
  const pick = (...all) => all[below(all.length)]
  const many = (n, make) => Array.from({ length: n }, make)
  const kind = pick("request", "create", "exec", "open", "upload", "object")
  const trouble = () => {
    if (next() < 0.5) return {}
    return pick({ refuse: true }, { cut: below(60) }, { cut: below(60) }, { stall: below(60) }, { status: 500 }, { status: 503, after: "0" }, { status: 429, after: "0" }, { status: 404 }, { status: 409 }, { wait: below(20) }, { status: 502 })
  }
  const troubles = many(4, trouble)
  const act = pick("none", "none", "abort", "abort", "deadline", "throw", "reject", "stop")
  const stalls = troubles.some((one) => one.stall !== undefined)
  const source = kind === "upload" ? { chunks: below(6), size: pick(1, 700, 70_000), end: pick("close", "close", "error", "stall"), lag: below(3), bytes: next() < 0.3 } : undefined
  const made = {
    seed, kind, troubles, act, source,
    /** the event at which the program acts; an abort may also come after some ms */
    at: below(6),
    ms: next() < 0.5 ? below(40) : undefined,
    timeoutMs: act === "deadline" || stalls || source?.end === "stall" ? 20 + below(120) : 10_000,
    lag: pick(undefined, undefined, 0, 1),
    key: next() < 0.3 ? "mine" : undefined,
    replayed: pick(undefined, "true", "false"),
    queue: pick(0, 1, 3),
    frames: many(below(12), () => [pick("stdout", "stdout", "stderr"), pick(1, 90, 5000)]),
    /** how many bytes of each exec stream come before it breaks */
    cuts: many(below(3), () => below(9000)),
    code: below(3),
    size: pick(0, 10, 100_000, 400_000),
    early: next() < 0.1,
    /** the part of a download after which the program acts */
    part: next(),
    /** how long the server takes for a delete or a cancel */
    undo: pick(0, 40, 80),
    /** how often it is too busy for one */
    busy: pick(0, 0, 1, 2),
    /** the chunk of a source that is no Uint8Array */
    words: next() < 0.05 ? below(4) : undefined,
    /** four tries fit into the long one */
    windowMs: next() < 0.15 ? 60 : 6000,
    dest: pick(undefined, undefined, "a b", null, ""),
    /** how an object is stored */
    stored: kind === "object" ? pick(undefined, "gzip", "two", "br") : undefined,
    /** an object is read as a stream */
    streamed: kind === "open" || (kind === "object" && next() < 0.5),
    /** a refusal is a page in an encoding that nobody has asked for, as something on the way may send it. A read goes to `fetch` for it */
    page: /create|exec|upload/.test(kind) && next() < 0.3,
    /** the client's own limit, and how long a download waits before each piece */
    clientMs: undefined,
    pace: 0,
  }
  // the caller's own code aborts: in a callback that goes on after the deadline, or while the body is made into JSON
  const own = next()
  if (kind === "exec" && own < 0.15) return { ...made, act: "overtime", at: below(3), ms: undefined, timeoutMs: 20 + below(120) }
  // the abort and the deadline come at once
  if (kind === "exec" && own < 0.3) return { ...made, act: "abort", ms: (made.timeoutMs = 20 + below(120)) }
  if (kind === "create" && own < 0.3) return { ...made, gives: pick("never", "rejection") }
  // no time to wait in line, and the abort comes while the ticket is given up
  if (kind === "create" && own < 0.45) return { ...made, act: "abort", ms: below(100), queue: pick(1, 3), timeoutMs: 20 + below(120), undo: 80 }
  // an upload in parts that fails, and the abort comes while it is given up
  if (kind === "upload" && own < 0.4) {
    const fails = Object.assign(many(1 + below(4), () => ({})), { [1 + below(3)]: { status: pick(403, 409) } })
    return { ...made, act: pick("abort", "abort", "none"), ms: below(150), troubles: pick(troubles, fails, fails), source: { ...source, chunks: 2 + below(4), size: 70_000, end: pick("close", "error") }, timeoutMs: 10_000, early: false, undo: pick(40, 80) }
  }
  // the client's own limit is not for a download, which goes on for longer
  if ((kind === "open" || kind === "object") && own < 0.3) return { ...made, act: act === "deadline" ? "none" : act, troubles: troubles.map((one) => (one.stall === undefined ? one : {})), timeoutMs: 10_000, clientMs: 20 + below(60), pace: 25 }
  if ((kind === "exec" || kind === "create") && own > 0.95) return { ...made, act: "body", ms: undefined }
  return made
}

/** byte `at` of everything that is sent */
export const fill = (from, size) => Uint8Array.from({ length: size }, (_, i) => (from + i) % 251)
export const sum = (chunk) => chunk.reduce((all, byte) => (all * 31 + byte) >>> 0, chunk.length)
