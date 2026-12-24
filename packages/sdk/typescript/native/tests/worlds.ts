import { brotliCompressSync, gzipSync } from "node:zlib"
import { fill, plan, sum } from "./plan.mjs"
import { isFetched, serve, type Asked, type Handler, type Reply, type Step } from "./server.js"

interface World {
  plan: ReturnType<typeof plan>
  asked: number
  polls: number
  streams: number
  sandboxes: Map<string, string>
  deleted: number
  line: "none" | "open" | "left"
  cancels: number
  /** how often its ticket was given up */
  tickets: number
  /** an upload in parts: the parts that came, and what became of it */
  parts?: Uint8Array[]
  upload: "none" | "open" | "left" | "done"
  /** how often it was given up */
  aborts: number
  /** deletes and cancels that have no answer yet */
  undoing: number
  /** when the first of them came, and how many were refused */
  undoneAt?: number
  refused: number
  /** the size of each upload that came whole, and a sum of its bytes */
  put: string[]
  /** where each upload wants to go */
  dest: string[]
  /** the exit of the command went out */
  exited: boolean
  /** the SDK sent something without the addon */
  fetched: boolean
  /** a refused connection closes after the answer's headers */
  late: boolean
}

const json = { "content-type": "application/json" }
const base64 = (chunk: Uint8Array) => Buffer.from(chunk).toString("base64")

/** cut or stalled after so many bytes */
function* broken(steps: Iterable<Step>, size: number, how: Step): Generator<Step> {
  let left = size
  for (const step of steps) {
    if (typeof step === "object" && "wait" in step) {
      yield step
      continue
    }
    const chunk = typeof step === "string" ? Buffer.from(step) : step
    if (chunk.length > left) {
      yield chunk.subarray(0, left)
      break
    }
    left -= chunk.length
    yield chunk
  }
  yield how
}

function* pieces(size: number): Generator<Uint8Array> {
  for (let at = 0; at < size; at += 30_000) yield fill(at, Math.min(30_000, size - at))
}

/** a download, which can take its time */
function* download({ size, stored, pace }: World["plan"]): Generator<Step> {
  const all = fill(0, size)
  const half = size >> 1
  const kept = { gzip: () => gzipSync(all), two: () => Buffer.concat([gzipSync(all.subarray(0, half)), gzipSync(all.subarray(half))]), br: () => brotliCompressSync(all) }
  const chunks = stored ? [0, 1, 2, 3].map((at, _, { length }) => ((whole) => whole.subarray((whole.length * at) / length, (whole.length * (at + 1)) / length))(kept[stored as "br"]())) : [...pieces(size)]
  for (const chunk of chunks) {
    if (pace) yield { wait: pace }
    yield chunk
  }
}

/** the first part of the path is a world of its own: `<seed>-<engine>-<try>`, with `-late` at the end or not */
export function handler(): Handler {
  const worlds = new Map<string, World>()
  const world = (name: string) => {
    let made = worlds.get(name)
    if (!made) worlds.set(name, (made = { plan: plan(parseInt(name)), asked: 0, polls: 0, streams: 0, sandboxes: new Map(), deleted: 0, line: "none", cancels: 0, tickets: 0, upload: "none", aborts: 0, undoing: 0, refused: 0, put: [], dest: [], exited: false, fetched: false, late: name.endsWith("-late") }))
    return made
  }
  const refusal = ({ plan: { page } }: World, status: number, after: string | undefined, body: string): Reply => {
    const headers = { ...json, ...(after ? { "retry-after": after } : {}), ...(page ? { "content-encoding": "br" } : {}) }
    return { status, headers, ...(page ? { steps: [brotliCompressSync("<html>no</html>")] } : { body }) }
  }
  const troubled = (w: World, sound: Reply): Reply => {
    const { cut: size, stall, status, after, refuse, wait } = w.plan.troubles[w.asked++] ?? {}
    const cut = refuse ? 0 : size
    if (refuse && !w.late) return { status: 0, refuse }
    if (status) return refusal(w, status, after, '{"error":"no","code":"nope"}')
    const whole = sound.steps ?? [sound.body ?? ""]
    if (cut !== undefined || stall !== undefined) return { ...sound, steps: broken(whole, cut ?? stall, cut === undefined ? "stall" : "cut") }
    return { ...sound, wait }
  }
  const undone = (w: World, body: string, undo: () => void): Reply => {
    w.undoneAt ??= Date.now()
    if (w.refused++ < w.plan.busy) return refusal(w, 429, "0", '{"error":"busy"}')
    undo()
    w.undoing++
    return { status: 200, headers: json, body, wait: w.plan.undo, sent: () => void w.undoing-- }
  }
  function* output(w: World, from: [number, number], first: string): Generator<string> {
    yield first
    const seen = { stdout: 0, stderr: 0 }
    const skip = { stdout: from[0], stderr: from[1] }
    for (const [stream, size] of w.plan.frames as ["stdout" | "stderr", number][]) {
      const at = Math.max(seen[stream], skip[stream])
      seen[stream] += size
      if (at < seen[stream]) yield `${JSON.stringify({ type: stream, b64: base64(fill(at, seen[stream] - at)) })}\n`
    }
    yield `${JSON.stringify({ type: "exit", code: w.plan.code, signal: null, durationMs: 5, bytes: seen })}\n`
    w.exited = true
  }
  const stream = (w: World, from: [number, number], first: string): Reply => {
    const cut = w.plan.cuts[w.streams++]
    const lines = output(w, from, first)
    return troubled(w, { status: 200, headers: { "x-kyora-keepalive-ms": "15000" }, steps: cut === undefined ? lines : broken(lines, cut, "cut") })
  }
  return {
    early({ url, method }: Asked): Reply | undefined {
      const w = world(url.pathname.split("/")[1]!)
      if (method === "PUT" && w.plan.early) return { status: 413, headers: { ...json, connection: "close" }, body: '{"error":"too large","code":"too_large"}' }
    },
    answer(asked: Asked): Reply {
      const { url, method, headers, body, whole } = asked
      const [, name = "", ...rest] = url.pathname.split("/")
      const path = rest.join("/")
      const w = world(name)
      if (isFetched(asked)) w.fetched = true
      if (path === "state") {
        return { status: 200, headers: json, body: JSON.stringify({ asked: w.asked, left: w.sandboxes.size - w.deleted, deleted: w.deleted, exited: w.exited, fetched: w.fetched, line: w.line, cancelled: w.cancels, tickets: w.tickets, upload: w.upload, aborts: w.aborts, undoing: w.undoing, undoneAt: w.undoneAt, put: w.put, dest: w.dest }) }
      }
      if (path === "v1/health") return troubled(w, { status: 200, headers: json, body: '{"ok":true}' })
      if (path === "v1/sandboxes") {
        const replayed: Record<string, string> = w.plan.replayed ? { "idempotent-replayed": w.plan.replayed } : {}
        const key = headers.get("idempotency-key") ?? ""
        if (w.plan.queue > 0) w.line = "open"
        else if (!w.sandboxes.has(key)) w.sandboxes.set(key, `sb${w.sandboxes.size}`)
        return troubled(w, w.plan.queue > 0 ? { status: 202, headers: { ...json, ...replayed }, body: '{"status":"queued","ticket":"q1","position":3}' } : { status: 201, headers: { ...json, ...replayed }, body: `{"id":"${w.sandboxes.get(key)}","status":"running"}` })
      }
      if (path === "v1/queue/q1" && method === "DELETE") return undone(w, "{}", () => ((w.line = "left"), w.tickets++, w.sandboxes.delete("queue")))
      if (path === "v1/queue/q1" && w.line === "left") return { status: 404, headers: json, body: '{"error":"no such ticket","code":"not_found"}' }
      if (path === "v1/queue/q1") {
        if (++w.polls < w.plan.queue) return troubled(w, { status: 202, headers: json, body: `{"status":"queued","ticket":"q1","position":${w.polls}}` })
        w.sandboxes.set("queue", "sbq")
        w.line = "none"
        return troubled(w, { status: 200, headers: json, body: '{"id":"sbq","status":"running"}' })
      }
      if (path.endsWith("/cancel")) return undone(w, '{"cancelled":true,"running":false}', () => w.cancels++)
      if (path.endsWith("/exec")) return stream(w, [0, 0], '{"type":"started","resumable":true,"id":"e1"}\n')
      if (path.endsWith("/stream")) return stream(w, url.searchParams.get("from")!.split(",").map(Number) as [number, number], '{"type":"attached","id":"e1"}\n')
      if (method === "DELETE" && path.endsWith("/uploads/u1")) return undone(w, "{}", () => ((w.upload = "left"), w.aborts++))
      if (method === "DELETE") return undone(w, "{}", () => w.deleted++)
      if (path.endsWith("/uploads")) {
        const opened = JSON.parse(Buffer.from(body).toString())
        w.dest.push("dest" in opened ? `to ${opened.dest}` : "without")
        w.upload = "open"
        w.parts = []
        return troubled(w, { status: 201, headers: json, body: '{"uploadId":"u1","partSize":65536,"maxPartBytes":65536}' })
      }
      const part = Number(path.match(/\/parts\/(\d+)$/)?.[1])
      if (part) {
        if (whole) w.parts![part - 1] = body
        return troubled(w, { status: 200, headers: json, body: `{"n":${part},"etag":"e${part}"}` })
      }
      if (path.endsWith("/complete")) {
        const all = Buffer.concat(w.parts!)
        w.upload = "done"
        w.put.push(`${all.length} ${sum(all)}`)
        return troubled(w, { status: 200, headers: json, body: '{"ok":true}' })
      }
      if (method === "PUT") {
        if (whole) w.put.push(`${body.length} ${sum(body)}`)
        w.dest.push(url.searchParams.has("dest") ? `to ${url.searchParams.get("dest")}` : "without")
        return troubled(w, { status: 200, headers: json, body: '{"ok":true}' })
      }
      const encoding = w.plan.stored && (w.plan.stored === "br" ? "br" : "gzip")
      const found = { status: 200, ...(encoding ? { headers: { "content-encoding": encoding } } : {}), steps: download(w.plan) }
      // the addon only finds out that the object is for `fetch`
      return encoding && name.includes("-native-") && !isFetched(asked) ? found : troubled(w, found)
    },
  }
}

export const start = () => serve(handler())
