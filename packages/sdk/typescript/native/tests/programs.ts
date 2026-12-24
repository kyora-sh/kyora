import { existsSync } from "node:fs"
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { SINGLE } from "./calls.mjs"
import { serve, type Asked, type Handler, type Reply, type Step } from "./server.js"

const root = resolve(import.meta.dir, "../../../../..")
const library = { darwin: "libkyora_node.dylib", win32: "kyora_node.dll" }[process.platform as string] ?? "libkyora_node.so"

/** a folder with the programs, both engines as bundles, the pure one also with uploads that soon go up in parts, and the addon twice */
export async function prepare(): Promise<string> {
  const addon = process.env.KYORA_NODE_ADDON ?? join(root, "target/debug", library)
  if (!existsSync(addon)) throw new Error(`no addon at ${addon}: cargo build -p kyora-node`)
  const folder = await mkdtemp(join(tmpdir(), "kyora-node-"))
  for (const [name, entry] of [["engine", "engine.ts"], ["pure", "index.ts"]]) {
    const built = await Bun.build({ entrypoints: [resolve(import.meta.dir, "../../src", entry!)], target: "node", naming: `${name}.mjs`, outdir: folder })
    if (!built.success) throw new AggregateError(built.logs)
  }
  const pure = await readFile(join(folder, "pure.mjs"), "utf8")
  const small = pure.replace(/(SINGLE_UPLOAD_BYTES = )64 \* 1024 \* 1024/, `$1${SINGLE}`)
  if (small === pure) throw new Error("no SINGLE_UPLOAD_BYTES in the bundle")
  await writeFile(join(folder, "small.mjs"), small)
  for (const name of ["kyora.node", "other.node"]) await copyFile(addon, join(folder, name))
  for (const name of await readdir(import.meta.dir)) if (name.endsWith(".mjs")) await copyFile(join(import.meta.dir, name), join(folder, name))
  return folder
}

export const cleared = (folder: string) => rm(folder, { recursive: true, force: true }).catch(() => {})

export interface Ended {
  /** nothing held the process within the time it had */
  alive: boolean
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
}

/** Only these collect: Node 22 now and then fails to start a worker when it was given --expose-gc. */
const COLLECT = ["collected", "clients", "dropped"]

/** runs a program to its end, or for `ms` */
export async function run(runtime: string, folder: string, program: string[], env: Record<string, string>, ms: number): Promise<Ended> {
  const name = runtime.replace(/.*[\\/]/, "")
  const collects = program.some((word) => COLLECT.includes(word))
  const flags = name.startsWith("node") ? (collects ? ["--expose-gc"] : []) : name.startsWith("deno") ? ["run", "-A", ...(collects ? ["--v8-flags=--expose-gc"] : [])] : ["run"]
  const child = Bun.spawn([runtime, ...flags, ...program], { cwd: folder, env: { ...process.env, KYORA_VMS_URL: "http://127.0.0.1:9", ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  let alive = false
  const timer = setTimeout(() => {
    alive = true
    child.kill("SIGKILL")
  }, ms)
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  clearTimeout(timer)
  return { alive, code: child.exitCode, signal: child.signalCode, stdout, stderr }
}

const json = { "content-type": "application/json" }
const line = (frame: object) => `${JSON.stringify(frame)}\n`
const started = line({ type: "started", resumable: true, id: "e1" })
const few = line({ type: "stdout", b64: Buffer.alloc(100, "x").toString("base64") }).repeat(5)
const loud = few.repeat(20)

function* forever(first: Step, again: Step): Generator<Step> {
  yield first
  for (;;) yield again
}

/** says when the answer was sent or its connection is gone */
function* watched(steps: Iterable<Step>, over: () => void): Generator<Step> {
  try {
    yield* steps
  } finally {
    over()
  }
}

/** the first part of the path says how the server behaves, in words with a dash between them */
const handler = (asked: string[], undone: string[], over: string[], deletes = new Map<string, number>()): Handler => ({
  answer({ method, url }: Asked): Reply {
    const { searchParams } = url
    if (url.pathname.startsWith("/deletes/")) return { status: 200, headers: json, body: String(deletes.get(url.pathname.slice("/deletes/".length)) ?? 0) }
    asked.push(`${method} ${url.pathname}`)
    if (url.pathname === "/over") return { status: 200, headers: json, body: JSON.stringify(over) }
    const [, first = "", ...rest] = url.pathname.startsWith("/v1/") ? ["", "", ...url.pathname.split("/").slice(1)] : url.pathname.split("/")
    const path = rest.join("/")
    if (method === "DELETE") deletes.set(first, (deletes.get(first) ?? 0) + 1)
    const is = (word: string) => first.split("-").includes(word)
    const stream = (steps: Iterable<Step>): Reply => ({ status: 200, steps: watched(steps, () => over.push(first)) })
    if (path === "v1/health") {
      if (is("hang")) return { status: 200, wait: Infinity }
      if (is("later")) return { status: 503, headers: { ...json, "retry-after": "20" }, body: "{}" }
      return { status: 200, headers: json, body: '{"ok":true}' }
    }
    if (path === "v1/sandboxes") {
      const headers: Record<string, string> = { ...json, ...(is("made") ? { "idempotent-replayed": "false" } : is("again") ? { "idempotent-replayed": "true" } : {}) }
      if (is("restore")) return { status: 201, headers, body: '{"id":"sb","status":"restoring"}' }
      return is("line") || is("queue") ? { status: 202, headers, body: '{"status":"queued","ticket":"q1","position":1}' } : { status: 201, headers, body: '{"id":"sb","status":"running"}' }
    }
    if (method === "HEAD") return { status: 200, headers: { etag: '"\u00e9"', "content-type": "text/plain", "Content-Type": "text/html" }, body: "x".repeat(1234) }
    const busy = is("busy") && asked.filter((one) => one === `${method} ${url.pathname}`).length % 3 > 0
    if (busy && path.endsWith("/cancel")) return { status: 429, headers: { ...json, "retry-after": "0" }, body: '{"error":"busy"}' }
    if (method === "DELETE" || path.endsWith("/cancel")) return { status: 200, headers: json, body: '{"cancelled":true,"running":false}', wait: is("slow") ? 1500 : 300, sent: () => undone.push(`${method} ${url.pathname}`) }
    if (path === "v1/queue/q1" && is("lost")) return { status: 404, headers: json, body: '{"error":"not_found"}' }
    if (path === "v1/queue/q1") return is("queue") ? { status: 200, wait: Infinity } : { status: 200, headers: json, body: '{"id":"sb","status":"running"}' }
    if (path.endsWith("/exec")) {
      if (is("loud")) return stream(forever(started, loud))
      if (is("stall")) return stream([started, "stall"])
      if (is("few")) return stream([started + few, "stall"])
      return stream([started, loud, line({ type: "exit", code: 0, signal: null, durationMs: 5 })])
    }
    if (is("parts")) {
      const part = Number(searchParams.get("partNumber") ?? path.match(/\/parts\/(\d+)$/)?.[1] ?? 0)
      if (part === 2 && is("denied")) return { status: 403, headers: json, body: '{"error":"denied"}' }
      if (part) return { status: 200, headers: json, body: JSON.stringify({ n: part, partNumber: part, etag: "e" }) }
      if (path.endsWith("/uploads") || searchParams.has("uploads")) return { status: 201, headers: json, body: '{"uploadId":"u1","partSize":65536,"maxPartBytes":65536,"maxParts":9}' }
      return { status: 403, headers: json, body: '{"error":"unfinished"}' }
    }
    if (path === "v1/sandboxes/sb" && method === "GET") return { status: 404, headers: json, body: '{"error":"not_found"}' }
    if (path.endsWith("/uploads")) return { status: 201, headers: json, body: '{"uploadId":"u1","partSize":8388608,"maxPartBytes":8388608}' }
    if (is("owed")) return { status: 200, wait: Infinity }
    if (method === "PUT") return { status: 200, headers: json, body: '{"ok":true}' }
    if (is("loud")) return stream(forever("x", new Uint8Array(1 << 16)))
    return stream(is("stall") ? ["x", "stall"] : ["x", new Uint8Array(1 << 16)])
  },
})

/** `asked` has every request, `undone` every delete and cancel that got its answer, `over` the first part of the path of every stream that is through */
export async function local() {
  const asked: string[] = []
  const undone: string[] = []
  const over: string[] = []
  return { ...(await serve(handler(asked, undone, over))), asked, undone, over }
}
