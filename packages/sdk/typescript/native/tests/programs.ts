import { existsSync } from "node:fs"
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { serve, type Asked, type Handler, type Reply, type Step } from "./server.js"

const root = resolve(import.meta.dir, "../../../../..")
const library = { darwin: "libkyora_node.dylib", win32: "kyora_node.dll" }[process.platform as string] ?? "libkyora_node.so"

/** a folder with the programs, both engines as bundles and the addon twice */
export async function prepare(): Promise<string> {
  const addon = process.env.KYORA_NODE_ADDON ?? join(root, "target/debug", library)
  if (!existsSync(addon)) throw new Error(`no addon at ${addon}: cargo build -p kyora-node`)
  const folder = await mkdtemp(join(tmpdir(), "kyora-node-"))
  for (const [name, entry] of [["engine", "engine.ts"], ["pure", "index.ts"]]) {
    const built = await Bun.build({ entrypoints: [resolve(import.meta.dir, "../../src", entry!)], target: "node", naming: `${name}.mjs`, outdir: folder })
    if (!built.success) throw new AggregateError(built.logs)
  }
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

/** runs a program to its end, or for `ms` */
export async function run(runtime: string, folder: string, program: string[], env: Record<string, string>, ms: number): Promise<Ended> {
  const name = runtime.replace(/.*[\\/]/, "")
  const flags = name.startsWith("node") ? ["--expose-gc"] : name.startsWith("deno") ? ["run", "-A", "--v8-flags=--expose-gc"] : ["run"]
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
const loud = line({ type: "stdout", b64: Buffer.alloc(100, "x").toString("base64") }).repeat(100)

function* forever(first: Step, again: Step): Generator<Step> {
  yield first
  for (;;) yield again
}

/** the first part of the path says how the server behaves */
const handler = (deleted: string[]): Handler => ({
  answer({ method, url }: Asked): Reply {
    if (method === "DELETE") deleted.push(url.pathname)
    const [, way = "", ...rest] = url.pathname.startsWith("/v1/") ? ["", "", ...url.pathname.split("/").slice(1)] : url.pathname.split("/")
    const path = rest.join("/")
    if (path === "v1/health") {
      if (way === "hang") return { status: 200, wait: Infinity }
      if (way === "later") return { status: 503, headers: { ...json, "retry-after": "20" }, body: "{}" }
      return { status: 200, headers: json, body: '{"ok":true}' }
    }
    if (path === "v1/sandboxes") return way === "line" || way === "queue" ? { status: 202, headers: json, body: '{"status":"queued","ticket":"q1","position":1}' } : { status: 201, headers: json, body: '{"id":"sb","status":"running"}' }
    if (path === "v1/queue/q1") return way === "queue" ? { status: 200, wait: Infinity } : { status: 200, headers: json, body: '{"id":"sb","status":"running"}' }
    if (path.endsWith("/cancel")) return { status: 200, headers: json, body: '{"cancelled":true,"running":false}' }
    if (path.endsWith("/exec")) {
      if (way === "loud") return { status: 200, steps: forever(started, loud) }
      if (way === "stall") return { status: 200, steps: [started, "stall"] }
      return { status: 200, steps: [started, loud, line({ type: "exit", code: 0, signal: null, durationMs: 5 })] }
    }
    if (path.endsWith("/uploads")) return { status: 201, headers: json, body: '{"uploadId":"u1","partSize":8388608,"maxPartBytes":8388608}' }
    if (method === "DELETE") return { status: 200, headers: json, body: "{}", wait: 300 }
    if (way === "owed") return { status: 200, wait: Infinity }
    if (method === "PUT") return { status: 200, headers: json, body: '{"ok":true}' }
    if (way === "loud") return { status: 200, steps: forever("x", new Uint8Array(1 << 16)) }
    return { status: 200, steps: way === "stall" ? ["x", "stall"] : ["x", new Uint8Array(1 << 16)] }
  },
})

export async function local() {
  const deleted: string[] = []
  return { ...(await serve(handler(deleted))), deleted }
}
