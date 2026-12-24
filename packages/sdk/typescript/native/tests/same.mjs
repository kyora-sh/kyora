// same.mjs: one table of calls, each made with the TypeScript code and with the addon; prints what a caller sees of both
import { load } from "./calls.mjs"

const json = (status, body, headers = {}) => ({ status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
const response = async (answer) => [answer instanceof Response, answer.status, answer.type, new URL(answer.url).pathname.replace(/^\/[^/]*/, ""), ["etag", "content-type", "content-length"].map((name) => answer.headers.get(name)), await answer.text()]
const text = (status, body, headers = {}) => ({ status, headers, body })
const zlib = process.getBuiltinModule("node:zlib")
const encoded = (name, how, words = "hello ".repeat(50)) => ({ status: 200, headers: { "content-type": "application/json", "content-encoding": name }, steps: [zlib[`${how}Sync`](words)] })
const lines = (...frames) => ({ status: 200, steps: frames.map((frame) => (typeof frame === "string" ? frame : `${JSON.stringify(frame)}\n`)) })
const refusal = (name, how, status, words = '{"error":"x","message":"no","retryable":false}') => ({ ...encoded(name, how, words), status })
const page = (status) => refusal("br", "brotliCompress", status, "<html>no</html>")
const joined = { status: 200, headers: { "content-encoding": "gzip" }, steps: [Buffer.concat(["one", "two"].map((one) => zlib.gzipSync(one)))] }
const refuse = { status: 0, refuse: true }
const hang = { status: 200, wait: Infinity }
const cut = (body, status = 200) => ({ status, headers: { "content-type": "application/json" }, steps: [body, "cut"] })
const no = json(404, { error: "not_found", message: "no such thing", hint: "look elsewhere" })
const sandbox = { id: "sb_1", status: "running" }
const ticket = { status: "queued", ticket: "q_1", position: 2 }
const started = { type: "started", id: "e1", resumable: true }
const attached = { type: "attached", id: "e1" }
const out = (words, type = "stdout") => ({ type, b64: btoa(words) })
const exit = { type: "exit", code: 0, signal: null, durationMs: 5 }
const words = (...all) => new ReadableStream({ start: (c) => (all.forEach((one) => c.enqueue(typeof one === "string" ? new TextEncoder().encode(one) : one)), c.close()) })
const broken = (error) => new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(3)), pull: (c) => c.error(error) })
const read = async (stream) => new Response(stream).text()
const big = new Uint8Array(65 << 20)
const parts = { uploadId: "u_1", partSize: 32 << 20, maxPartBytes: 32 << 20 }
const own = new Error("the caller's own")
const ownError = async (k) => {
  const error = await k.sandboxes.get("").catch((error) => error)
  return k.sandboxes.create({}, { idempotencyKey: "mine", onReplayed: () => { throw error } })
}
const after = (ms, reason) => {
  const abort = new AbortController()
  setTimeout(() => abort.abort(reason), ms)
  return abort.signal
}
/** a tar archive with one file */
const tar = (name = "a.txt", size = 5) => {
  const header = new Uint8Array(512)
  const put = (at, words) => header.set(new TextEncoder().encode(words), at)
  const fields = { 0: name, 100: "0000644\0", 108: "0000000\0", 116: "0000000\0", 124: `${size.toString(8).padStart(11, "0")}\0`, 136: "00000000017\0", 148: "        ", 156: "0", 257: "ustar\x0000" }
  for (const [at, words] of Object.entries(fields)) put(Number(at), words)
  put(148, `${header.reduce((all, byte) => all + byte, 0).toString(8).padStart(6, "0")}\0 `)
  return new Uint8Array([...header, ...new TextEncoder().encode("hello".padEnd(512, "\0")), ...new Uint8Array(1024)])
}

/**
 * name: [what the server answers in turn (the last one again and again), the call, what is known to differ]
 * "words": why a connection broke, in the runtime's words; "again": Deno's and Bun's `fetch` ask once more by themselves;
 * "pure": such a call always goes through `fetch`; "key": a random one; "cause", "archive", "type": other words;
 * "edge": a millisecond decides whether another attempt fits into the window;
 * "by ...": who makes the requests; "left by ...: code": `fetch` has no more tries and time than the call had left, so it ends with this code; "twice": the addon leaves the encoding to `fetch`, which asks once more; "unread": that isn't done with a write, which fails, or with its refusal ("status"), which is judged by its status;
 * "token": the addon never shows it; "reason": Node 20 and 22 write a new stack into the caller's own reason
 */
export const cases = {
  "a plain answer": [[json(200, { ok: true })], (k) => k.health()],
  "an answer without a body": [[text(204, "")], (k) => k.me()],
  "an empty answer": [[text(200, "")], (k) => k.me()],
  "null": [[text(200, "null")], (k) => k.me()],
  "not JSON": [[text(200, "<html>")], (k) => k.me()],
  "JSON behind a byte order mark": [[text(200, '\ufeff{"id":"x"}')], (k) => k.me()],
  "numbers, big and small": [[text(200, '{"a":12345678901234567890,"b":1e400,"c":0.1,"d":-0,"__proto__":1}')], (k) => k.me()],
  "words outside ASCII": [[text(200, '{"a":"\\ud83d\\ude00 \\ud800","b":"é"}')], (k) => k.me()],
  "404": [[no], (k) => k.sandboxes.get("sb_1")],
  "a refusal without JSON": [[text(400, "<html>no</html>")], (k) => k.me()],
  "a refusal without a body": [[text(403, "")], (k) => k.me()],
  "a refusal that is a list": [[text(400, "[1,2]")], (k) => k.me()],
  "a refusal with its own class": [[json(409, { error: "taken", class: "conflict", retryable: false, details: { a: [1] } })], (k) => k.ports.release("x")],
  "a refusal with the token": [[json(400, { error: "bad", message: "Bearer a-token-for-tests" })], (k) => k.me(), "token"],
  "429 for too long": [[json(429, { error: "rate_limited" }, { "retry-after": "3600" })], (k) => k.me()],
  "429 and a date": [[json(429, { error: "rate_limited" }, { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" })], (k) => k.me()],
  "503 until tries are spent": [[json(503, { error: "node_offline" })], (k) => k.me()],
  "503 and then an answer": [[json(503, { error: "node_offline" }), json(200, { id: "x" })], (k) => k.me()],
  "500 on a call that isn't asked again": [[json(500, { error: "internal" })], (k) => k.tokens.create({ name: "a", scopes: [] })],
  "a redirect": [[text(302, "", { location: "http://elsewhere.test/x?token=abc" })], (k) => k.me()],
  "no connection": [[refuse], (k) => k.me(), "words again"],
  "an answer that breaks off": [[cut('{"id":')], (k) => k.me(), "words"],
  "a refusal that breaks off": [[cut('{"error":', 400)], (k) => k.me(), "words"],
  "a time limit": [[hang], (k) => k.me({ timeoutMs: 200 })],
  "a time limit in the body": [[{ status: 200, steps: ["{", "stall"] }], (k) => k.me({ timeoutMs: 200 })],
  "a time limit in a refusal": [[{ status: 400, steps: ["{", "stall"] }], (k) => k.me({ timeoutMs: 200 })],
  "a deadline that has passed": [[json(200, {})], (k) => k.me({ deadline: Date.now() - 5 })],
  "a time limit of nothing": [[json(200, {})], (k) => k.me({ timeoutMs: 0 })],
  "no time limit": [[json(200, { id: "x" })], (k) => k.me({ timeoutMs: Infinity })],
  "a time limit that is no number": [[json(200, { id: "x" })], (k) => k.me({ timeoutMs: NaN }), "pure"],
  "an abort": [[hang], (k) => k.me({ signal: after(100, own) })],
  "an abort without a reason": [[hang], (k) => k.me({ signal: after(100) }), "reason"],
  "an abort with words": [[hang], (k) => k.me({ signal: after(100, "enough") })],
  "aborted before": [[json(200, {})], (k) => k.me({ signal: AbortSignal.abort(own) })],
  "AbortSignal.timeout": [[hang], (k) => k.me({ signal: AbortSignal.timeout(100) }), "reason"],
  "a signal that is none": [[json(200, { id: "x" })], (k) => k.me({ signal: {} }), "pure"],
  "own headers": [[json(200, { id: "x" })], (k) => k.me({ headers: { "x-one": "1", "X-Two": "a  b" } })],
  "a header name that can't be": [[json(200, { id: "x" })], (k) => k.me({ headers: { "a b": "1" } }), "pure"],
  "a header value that can't be": [[json(200, { id: "x" })], (k) => k.me({ headers: { a: "1\n2" } }), "pure"],
  "a header outside Latin 1": [[json(200, { id: "x" })], (k) => k.me({ headers: { a: "ü€" } }), "pure"],
  "a header the SDK sets": [[json(200, { id: "x" })], (k) => k.me({ headers: { accept: "a/b", "x-one": "1" } }), "pure"],
  "own tries": [[json(503, { error: "x" })], (k) => k.me({ retry: { maxAttempts: 2, baseDelayMs: 1 } })],
  "no tries": [[json(503, { error: "x" })], (k) => k.me({ retry: false })],
  "none of anything": [[json(503, { error: "x" })], (k) => k.me({ retry: { maxAttempts: 0 } })],
  "tries that are no number": [[json(503, { error: "x" })], (k) => k.me({ retry: { maxAttempts: "2" } }), "pure"],
  "null for tries": [[json(503, { error: "x" })], (k) => k.me({ retry: { maxAttempts: null } }), "pure"],
  "null for a wait": [[json(503, { error: "x" })], (k) => k.me({ retry: { maxRetryAfterMs: null } }), "pure"],
  "waits that are longer than allowed": [[json(503, { error: "x" })], (k) => k.me({ retry: { baseDelayMs: 50, maxDelayMs: 50, maxRetryAfterMs: 10 } }), "pure"],
  "waits that get longer than allowed": [[json(503, { error: "x" })], (k) => k.me({ retry: { baseDelayMs: 4, maxDelayMs: 50, maxRetryAfterMs: 10, maxAttempts: 5 } }), "pure"],
  "a client whose waits are longer than allowed": [[json(503, { error: "x" })], (k) => k.me(), "pure", { retry: { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 5, maxRetryAfterMs: 0 } }],
  "tries changed after a call": [[json(200, { ok: true }), json(503, { error: "x" })], async (k) => { await k.health(); k.transport.config.retry.maxAttempts = 1; return k.me() }, "pure"],
  "a client without any time": [[json(200, {})], (k) => k.me(), "", { timeoutMs: 0 }],
  "JSON in br": [[encoded("br", "brotliCompress", '{"id":"x"}')], (k) => k.me(), "twice"],
  "JSON in gzip": [[encoded("gzip", "gzip", '{"id":"x"}')], (k) => k.me()],
  "JSON in br, after a refusal and with one more try": [[json(503, { error: "x" }), encoded("br", "brotliCompress", '{"id":"x"}')], (k) => k.me({ retry: { maxAttempts: 2, baseDelayMs: 1 } }), "by addon addon fetch"],
  "JSON in br, without another try": [[encoded("br", "brotliCompress", '{"id":"x"}')], (k) => k.me({ retry: false }), "by addon fetch"],
  "JSON in br, and then the server is busy": [[encoded("br", "brotliCompress", '{"id":"x"}'), json(503, { error: "x" })], (k) => k.me(), "left by addon fetch fetch: x"],
  "JSON in br, and then the server is busy, without another try": [[encoded("br", "brotliCompress", '{"id":"x"}'), json(503, { error: "x" })], (k) => k.me({ retry: false }), "left by addon fetch: x"],
  "JSON in br, late, and then the server is slow": [[{ ...encoded("br", "brotliCompress", '{"id":"x"}'), wait: 500 }, { ...json(200, { id: "x" }), wait: 1000 }], (k) => k.me({ timeoutMs: 1250 }), "left by addon fetch: timeout"],
  "refused in br again and again": [[refusal("br", "brotliCompress", 503, '{"error":"x"}')], (k) => k.me(), "by addon addon addon fetch"],
  "a refusal in br": [[refusal("br", "brotliCompress", 404)], (k) => k.me(), "twice"],
  "a write that is refused in br": [[refusal("br", "brotliCompress", 503)], (k) => k.sandboxes.create({}), "status"],
  "a delete that is answered in br": [[encoded("br", "brotliCompress")], (k) => k.sandboxes.delete("sb_1")],
  "a delete of what isn't there, in br": [[refusal("br", "brotliCompress", 404)], (k) => k.sandboxes.delete("sb_1")],
  "create, and a poll meets a page in br": [[json(202, ticket), page(502), json(200, { id: "sb_1" })], (k) => k.sandboxes.create({ wait: 60 }, { idempotencyKey: "mine" })],
  "a command that meets a page in br when it attaches": [[lines(started, out("a"), { type: "detached", reason: "slow" }), page(503), lines({ type: "attached", id: "ex_1" }, out("b"), exit)], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" })],
  "a command that is answered in br": [[encoded("br", "brotliCompress")], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { reattachWindowMs: 1000 }), "unread"],
  "a command that is refused in br": [[refusal("br", "brotliCompress", 503)], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { reattachWindowMs: 1000 }), "status"],
  "attach, answered in br": [[encoded("br", "brotliCompress")], (k) => k.exec.attach("sb_1", "ex_1", { reattachWindowMs: 1000 }), "unread"],
  "a write that is answered in br": [[encoded("br", "brotliCompress", '{"id":"x"}')], (k) => k.tokens.create({ name: "a", scopes: [] }), "unread"],
  "dots": [[json(200, {})], (k) => k.sandboxes.get("..")],
  "an empty id": [[json(200, {})], (k) => k.sandboxes.get("")],
  "no id": [[json(200, sandbox)], (k) => k.sandboxes.get(undefined)],
  "an id that is a number": [[json(200, sandbox)], (k) => k.sandboxes.get(7)],
  "an id with all sorts": [[json(200, sandbox)], (k) => k.sandboxes.get("a b/c?d#e%2f;é'()*!~")],
  "a query with all sorts": [[json(200, { objects: [], prefixes: [], cursor: null })], (k) => k.storage.objects.list("b", { prefix: "a b+c&d=é'()*!~", limit: 3 })],
  "a list, page by page": [[json(200, { sandboxes: [sandbox], nextCursor: "c" }), json(200, { sandboxes: [sandbox], nextCursor: null })], async (k) => { const all = []; for await (const one of k.sandboxes.iterate()) all.push(one); return all }],
  "a body with all sorts": [[json(201, { id: "t" })], (k) => k.tokens.create({ name: "é\ud83d\ude00\ud800", scopes: ["a"], when: new Date(0), no: undefined, list: [undefined, NaN], toJSON: undefined })],
  "a body that goes in circles": [[json(201, { id: "t" })], (k) => { const body = { name: "a" }; body.self = body; return k.tokens.create(body) }],
  "a body with a BigInt": [[json(201, { id: "t" })], (k) => k.tokens.create({ name: 1n })],
  "any operation": [[json(201, { name: "b" })], (k) => k.call("createBucket", { body: { name: "b" } })],
  "an operation that isn't there": [[json(200, {})], (k) => k.call("nothing", {})],
  "a path without its part": [[json(200, {})], (k) => k.call("getSandbox", { path: {} })],
  "HEAD": [[text(200, "hello", { etag: '"x"', "content-type": "text/plain", "last-modified": "Wed, 28 Oct 2026 00:00:00 GMT" })], (k) => k.storage.objects.head("b", "a b/ü")],
  "HEAD without headers": [[text(200, "")], (k) => k.storage.objects.head("b", "k")],
  "HEAD of what isn't there": [[json(503, { error: "x" }), text(404, "")], (k) => k.storage.objects.head("b", "k")],
  "a HEAD that is refused": [[text(403, "")], (k) => k.storage.objects.head("b", "k")],
  "a HEAD that hangs": [[hang], (k) => k.storage.objects.head("b", "k", { timeoutMs: 200 })],
  "the answer to a HEAD": [[text(200, "hello", { etag: '"x"' })], async (k) => response(await k.call("headObject", { path: { name: "b", objectKey: "k" } })), "pure"],
  "the answer with bytes": [[text(200, "hello", { etag: '"x"', "content-type": "text/plain" })], async (k) => response(await k.call("getObject", { path: { name: "b", objectKey: "k" } })), "pure"],

  "delete": [[text(204, "")], (k) => k.sandboxes.delete("sb_1")],
  "delete what isn't there": [[no], (k) => k.sandboxes.delete("sb_1")],
  "delete again and it's gone": [[json(503, { error: "x" }), no], (k) => k.sandboxes.delete("sb_1")],
  "a delete that is refused": [[json(409, { error: "busy" })], (k) => k.snapshots.delete("sn_1")],

  "create": [[json(201, sandbox)], (k) => k.sandboxes.create({ image: "node" }), "key"],
  "create with a key": [[json(201, sandbox, { "idempotent-replayed": "true" })], (k, note) => k.sandboxes.create({}, { idempotencyKey: "mine", onReplayed: note("replayed") })],
  "create with a key in a header": [[json(201, sandbox)], (k) => k.sandboxes.create({}, { headers: { "Idempotency-Key": "mine" } })],
  "create with an empty key": [[json(201, sandbox)], (k) => k.sandboxes.create({}, { idempotencyKey: "" }), "key"],
  "create with a key that can't be": [[json(201, sandbox)], (k) => k.sandboxes.create({}, { idempotencyKey: "a\nb" })],
  "create in line": [[json(202, ticket), json(202, { ...ticket, position: 1 }), json(201, sandbox)], (k, note) => k.sandboxes.create({ wait: 60 }, { idempotencyKey: "mine", onQueued: note("queued"), onReplayed: note("replayed") })],
  "create, and what comes is neither": [[json(201, { what: "this" })], (k) => k.sandboxes.create({}, { idempotencyKey: "mine" })],
  "create, and what comes isn't JSON": [[text(201, "<html>")], (k) => k.sandboxes.create({}, { idempotencyKey: "mine" }), "cause"],
  "create, refused": [[json(402, { error: "no_credit" })], (k) => k.sandboxes.create({}, { idempotencyKey: "mine" })],
  "create, refused in line": [[json(202, ticket), json(503, { error: "no_capacity", retryable: false }), text(204, "")], (k) => k.sandboxes.create({ wait: 60 }, { idempotencyKey: "mine" })],
  "create, too long in line": [[json(202, ticket), hang], (k) => k.sandboxes.create({ wait: 60 }, { idempotencyKey: "mine", timeoutMs: 1200 }), "undone"],
  "create, aborted": [[hang], (k) => k.sandboxes.create({}, { idempotencyKey: "mine", signal: after(100, own) })],
  "create, too late": [[hang], (k) => k.sandboxes.create({}, { idempotencyKey: "mine", timeoutMs: 200 })],
  "create, and onQueued throws": [[json(202, ticket), text(204, "")], (k) => k.sandboxes.create({ wait: 60 }, { idempotencyKey: "mine", onQueued: () => { throw own } }), "undone"],
  "create, and onReplayed throws": [[json(201, sandbox, { "idempotent-replayed": "false" }), text(204, "")], (k) => k.sandboxes.create({}, { idempotencyKey: "mine", onReplayed: () => { throw own } })],
  "create, and onReplayed throws an error of the SDK's": [[json(201, sandbox, { "idempotent-replayed": "false" }), text(204, "")], ownError],
  "create, and onReplayed throws an error of the SDK's for somebody else's sandbox": [[json(201, sandbox, { "idempotent-replayed": "true" })], ownError],
  "create, and the callbacks use their object": [[json(202, ticket), json(201, sandbox)], async (k) => {
    const options = { idempotencyKey: "mine", seen: [], onReplayed(replayed) { this.seen.push(replayed) }, onQueued({ position }) { this.seen.push(position) } }
    return [await k.sandboxes.create({ wait: 60 }, options), options.seen]
  }],
  "create, waited for": [[json(200, { ...sandbox, status: "starting" }), json(200, sandbox)], (k) => k.sandboxes.waitUntilRunning("sb_1", { intervalMs: 5 })],
  "a region of the client's": [[json(201, sandbox)], (k) => k.sandboxes.create({ image: "a" }, { idempotencyKey: "mine" }), "", { region: "us" }],
  "restore": [[json(202, { ...sandbox, status: "starting" }, { "idempotent-replayed": "false" }), json(200, { ...sandbox, status: "failed" }), text(204, "")], (k) => k.snapshots.restore("sn_1", {}, { idempotencyKey: "mine", intervalMs: 5 }), "undone"],

  "exec": [[lines(started, out("a"), out("b", "stderr"), out("c"), exit)], (k, note) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { onOutput: note("output") })],
  "exec without a key": [[lines(started, exit)], (k) => k.exec.run("sb_1", { cmd: ["x"], stdin: "é" }), "key"],
  "exec, ended by a signal": [[lines(started, { ...exit, code: null, signal: "KILL", timedOut: true })], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" })],
  "exec, more than is kept": [[lines(started, out("abcdef"), exit)], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { maxOutputBytes: 4 })],
  "exec, all kept": [[lines(started, out("abcdef"), exit)], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { maxOutputBytes: Infinity })],
  "exec, 404": [[no], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" })],
  "exec, refused": [[json(400, { error: "invalid_request", message: "cmd" })], (k) => k.exec.run("sb_1", { cmd: [], key: "k" })],
  "exec, its own error": [[lines(started, { type: "error", message: "no such file" })], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" })],
  "exec, attached again": [[{ ...lines(started, out("ab")) }, lines(attached, out("c"), exit)], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" })],
  "exec, never named": [[lines({ type: "stdout", b64: btoa("a") })], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { reattachWindowMs: 900 }), "edge"],
  "exec, lost for good": [[lines(started, out("a")), no], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { reattachWindowMs: 900 }), "edge"],
  "exec, let go of": [[lines(started, { type: "detached", reason: "slow" }), json(503, { error: "x" })], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { reattachWindowMs: 900 }), "edge"],
  "exec, silent": [[lines(started, "stall")], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { idleMs: 100, reattachWindowMs: 500 }), "edge"],
  "exec, garbled": [[lines(started, '{"type":"stdout","b64":"***"}\n'), lines(attached, exit)], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" })],
  "exec, too late": [[lines(started, out("a"), "stall")], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { timeoutMs: 250 })],
  "exec, aborted": [[lines(started, out("a"), "stall"), json(200, { cancelled: true, running: false })], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { signal: after(250, own) }), "undone"],
  "exec, aborted and left running": [[lines(started, out("a"), "stall")], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { signal: after(250, own), cancelOnAbort: false })],
  "exec, onOutput throws": [[lines(started, out("a"), exit)], (k) => k.exec.run("sb_1", { cmd: ["x"], key: "k" }, { onOutput: () => { throw own } })],
  "exec through a Proxy": [[lines(started, out("a"), exit)], (k) => new Proxy(k.exec, {}).run("sb_1", { cmd: ["x"], key: "k" })],
  "attach through a Proxy": [[lines(attached, exit)], (k) => new Proxy(k.exec, {}).attach("sb_1", "e1")],
  "create through a Proxy": [[json(201, sandbox)], (k) => new Proxy(k.sandboxes, {}).create({}, { idempotencyKey: "mine" })],
  "upload with an object made of files": [[json(200, { ok: true })], (k) => Object.create(k.files).uploadTar("sb_1", new Uint8Array(3))],
  "download through a Proxy": [[{ status: 200, steps: [tar()] }], (k) => new Proxy(k.files, {}).download("sb_1", ["/a"])],
  "put through a Proxy": [[json(200, { etag: "e" })], (k) => new Proxy(k.storage.objects, {}).put("b", "k", "x")],
  "attach": [[lines(attached, out("c"), exit)], (k) => k.exec.attach("sb_1", "e1", { from: { stdout: 2, stderr: 1 } })],
  "attach, 404": [[no], (k) => k.exec.attach("sb_1", "e1")],
  "attach, 401": [[json(401, { error: "unauthorized" })], (k) => k.exec.attach("sb_1", "e1")],

  "upload": [[json(200, { ok: true })], (k) => k.files.uploadTar("sb_1", new Uint8Array([1, 2]), { dest: "/a b" })],
  "upload in parts to null": [[json(400, { error: "bad" })], (k) => k.files.uploadTar("sb_1", big, { dest: null })],
  "upload in parts to nothing": [[json(400, { error: "bad" })], (k) => k.files.uploadTar("sb_1", big, { dest: "" })],
  "upload without options": [[json(200, { ok: true })], (k) => k.files.uploadTar("sb_1", new Uint8Array(2), null).then(() => {}, () => "rejected")],
  "upload to null": [[json(200, { ok: true })], (k) => k.files.uploadTar("sb_1", new Uint8Array(2), { dest: null })],
  "upload a stream": [[json(200, { ok: true })], (k) => k.files.uploadTar("sb_1", words("one", "two"), { contentType: "application/zstd" })],
  "upload nothing": [[json(200, { ok: true })], (k) => k.files.uploadTar("sb_1", new Uint8Array())],
  "upload a stream of nothing": [[json(200, { ok: true })], (k) => k.files.uploadTar("sb_1", words())],
  "upload, 413": [[json(413, { error: "too_large" })], (k) => k.files.uploadTar("sb_1", new Uint8Array(9))],
  "upload, not JSON": [[text(200, "ok")], (k) => k.files.uploadTar("sb_1", new Uint8Array(9)), "cause"],
  "upload, and the source breaks": [[json(200, {})], (k) => k.files.uploadTar("sb_1", broken(own))],
  "upload, and the source hangs": [[json(200, {})], (k) => k.files.uploadTar("sb_1", new ReadableStream({}), { timeoutMs: 200 })],
  "upload, and the source gives words": [[json(200, {})], (k) => k.files.uploadTar("sb_1", new ReadableStream({ pull: (c) => c.enqueue("words") })), "type"],
  "upload a stream that is in use": [[json(200, {})], (k) => { const stream = words("a"); stream.getReader(); return k.files.uploadTar("sb_1", stream) }],
  "upload what is no data": [[json(200, {})], (k) => k.files.uploadTar("sb_1", { length: 1 })],
  "upload words": [[json(200, {})], (k) => k.files.uploadTar("sb_1", "words")],
  "upload in parts, no id": [[json(201, { partSize: 1 }), text(204, "")], (k) => k.files.uploadTar("sb_1", big)],
  "upload in parts, sizes that can't be": [[json(201, { ...parts, partSize: 1024 }), text(204, "")], (k) => k.files.uploadTar("sb_1", big), "undone"],
  "upload in parts, a part is refused": [[json(201, parts), json(400, { error: "bad_part" })], (k) => k.files.uploadTar("sb_1", big), "undone parts"],
  "download": [[{ status: 200, steps: [tar()] }], (k) => k.files.download("sb_1", ["/a", "b c"])],
  "download in br": [[encoded("br", "brotliCompress", tar())], (k) => k.files.download("sb_1", ["/a"]), "twice"],
  "download, cut": [[{ status: 200, steps: [tar().subarray(0, 700)] }], (k) => k.files.download("sb_1", ["/a"]), "archive"],
  "download, no archive": [[{ status: 200, steps: ["x".repeat(1024)] }], (k) => k.files.download("sb_1", ["/a"]), "archive"],
  "download, 404": [[no], (k) => k.files.download("sb_1", ["/a"])],
  "download a stream": [[{ status: 200, steps: ["abc", "def"] }], async (k) => read(await k.files.downloadTar("sb_1", ["/a"]))],
  "download a stream that breaks": [[{ status: 200, steps: ["abc", { wait: 60 }, "cut"] }], async (k) => read(await k.files.downloadTar("sb_1", ["/a"])), "words"],
  "download a stream, too late": [[{ status: 200, steps: ["abc", "stall"] }], async (k) => read(await k.files.downloadTar("sb_1", ["/a"], { timeoutMs: 250 }))],
  "download a stream, 404": [[no], (k) => k.files.downloadTar("sb_1", ["/a"])],
  "read": [[{ status: 200, steps: [tar("a")] }], (k) => k.files.read("sb_1", "/a")],
  "read what isn't there": [[no], (k) => k.files.read("sb_1", "/a")],

  "put": [[json(200, { etag: "e" })], (k) => k.storage.objects.put("b", "d/k", "words", { contentType: "text/plain" })],
  "put bytes": [[json(200, { etag: "e" })], (k) => k.storage.objects.put("b", "k", new Uint8Array(3))],
  "put a stream": [[json(200, { etag: "e" })], (k) => k.storage.objects.put("b", "k", words("a", "b"))],
  "put, refused": [[json(507, { error: "full" })], (k) => k.storage.objects.put("b", "k", "x")],
  "put, a type that can't be": [[json(200, { etag: "e" })], (k) => k.storage.objects.put("b", "k", "x", { contentType: "a\nb" }), "pure"],
  "get": [[text(200, "hello")], async (k) => k.storage.objects.get("b", "k")],
  "get, stored with gzip": [[encoded("gzip", "gzip")], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get, stored as two that were gzipped each": [[joined], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get a stream, stored as two that were gzipped each": [[joined], async (k) => read(await k.storage.objects.getStream("b", "k")), "twice"],
  "get, stored with br": [[encoded("br", "brotliCompress")], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get, stored with GZIP": [[encoded("GZIP", "gzip")], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get, stored with deflate": [[encoded("deflate", "deflate")], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get, stored with a raw deflate": [[encoded("deflate", "deflateRaw")], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get, stored with an encoding nobody knows": [[encoded("own", "gzip")], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get, refused in gzip": [[refusal("gzip", "gzip", 404)], (k) => k.storage.objects.get("b", "k"), "twice"],
  "get, stored with gzip and slower than the client's time": [[{ ...encoded("gzip", "gzip"), steps: [...zlib.gzipSync("hello")].flatMap((byte) => [Uint8Array.of(byte), { wait: 30 }]) }], (k) => k.storage.objects.get("b", "k"), "twice", { timeoutMs: 300 }],
  "get, stored with br, again and as a stream": [[encoded("br", "brotliCompress")], async (k) => [await k.storage.objects.get("b", "k"), await read(await k.storage.objects.getStream("b", "k")), await k.storage.objects.get("b", "k")], "twice"],
  "a small call after objects stored with br": [[encoded("br", "brotliCompress"), encoded("br", "brotliCompress"), json(200, { id: "x" })], async (k) => { for (const key of ["a", "b"]) await k.storage.objects.get("b", key); return k.me() }, "by addon fetch fetch addon"],
  "get a stream, stored with br": [[encoded("br", "brotliCompress")], async (k) => read(await k.storage.objects.getStream("b", "k")), "twice"],
  "get, 404": [[no], (k) => k.storage.objects.get("b", "k")],
  "get a stream": [[text(200, "hello")], async (k) => read(await k.storage.objects.getStream("b", "k"))],
}

const plainly = (value) => (value instanceof Uint8Array ? { bytes: [...value.subarray(0, 40)], size: value.length } : value)

/** all that can be told of an error, its causes too */
function told(error, depth = 0) {
  if (!(error instanceof Error)) return { thrown: plainly(error), type: typeof error }
  if (error === own) return "the caller's own error"
  const about = { class: error.constructor.name }
  for (const name of Object.getOwnPropertyNames(error).sort()) if (!/^(stack|line|column|originalLine|originalColumn|sourceURL)$/.test(name)) about[name] = name === "cause" ? depth < 3 && error.cause !== undefined && told(error.cause, depth + 1) : plainly(error[name])
  return { ...about, name: error.name, shown: Object.keys(error).sort().join(), ...(depth === 0 ? { asker: /\basks\b/.test(error.stack) } : {}) }
}

async function once(engine, at, run, config) {
  const { Kyora } = engine
  const kyora = new Kyora({ baseUrl: `${process.env.BASE}/${at}`, token: "a-token-for-tests", retry: { maxAttempts: 3, baseDelayMs: 2, maxDelayMs: 5 }, ...config })
  const events = []
  const note = (what) => (...args) => void events.push([what, ...args.map(plainly)])
  async function asks() {
    return await run(kyora, note)
  }
  const ended = await asks().then((value) => ({ value: value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainly(v)])) : plainly(value), nothing: value === undefined }), (error) => ({ error: told(error) }))
  return { ...ended, events }
}

if (process.env.BASE) {
  const engines = { pure: await load("pure"), native: await load("native") }
  const seen = {}
  const left = Object.entries(cases).map((one, index) => [...one, index])
  const next = async () => {
    const [name, [, run, , config], index] = left.shift()
    const all = await Promise.all(Object.entries(engines).map(async ([engine, made]) => [engine, await once(made, `${index}-${engine}`, run, config)]))
    seen[name] = Object.fromEntries(all)
    if (left.length) await next()
  }
  await Promise.all(Array.from({ length: 8 }, next))
  // a cleanup that nobody waits for may still be on its way
  await new Promise((after) => setTimeout(after, 400))
  console.log(JSON.stringify(seen, (_, value) => (value === undefined ? "undefined" : typeof value === "number" && !Number.isFinite(value) ? String(value) : value)))
}
