import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { BunPlugin } from "bun"
import { SINGLE } from "./calls.mjs"
import { isFetched, serve, type Asked, type Handler, type Reply, type Step } from "./server.js"

const root = resolve(import.meta.dir, "../../../../..")
const library = { darwin: "libkyora_node.dylib", win32: "kyora_node.dll" }[process.platform as string] ?? "libkyora_node.so"

const { version } = await Bun.file(resolve(import.meta.dir, "../../package.json")).json()

/** what the package for this machine is called */
export const NAME = `@kyora-sh/sdk-${process.platform}-${process.arch}`
const source = (name: string) => resolve(import.meta.dir, "../../src", name)

/** the public classes find the addon as they do in a program; on Bun, where they would not look for it, they are told */
const told: BunPlugin = {
  name: "told",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]addon\.ts$/ }, () => ({
      loader: "ts",
      contents: `export const load = () => process.getBuiltinModule("node:module").createRequire(import.meta.url)("${NAME}")`,
    }))
  },
}

export async function bundle(entry: string, outdir: string, name: string, plugins: BunPlugin[] = []): Promise<void> {
  const built = await Bun.build({ entrypoints: [entry], target: "node", naming: `${name}.mjs`, outdir, plugins })
  if (!built.success) throw new AggregateError(built.logs)
}

/** this environment without what the addon stands back for, and with the SDK's default server out of reach */
export const surroundings = (): Record<string, string> => ({
  ...(Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy$|^(node|deno|otel|ssl)_/i.test(name))) as Record<string, string>),
  KYORA_VMS_URL: "http://127.0.0.1:9",
})

/** puts the addon where its package is, as that of the SDK's version or another one */
export async function install(folder: string, its = version): Promise<void> {
  const addon = process.env.KYORA_NODE_ADDON ?? join(root, "target/debug", library)
  if (!existsSync(addon)) throw new Error(`no addon at ${addon}: cargo build -p kyora-node`)
  const home = join(folder, "node_modules", NAME)
  await mkdir(home, { recursive: true })
  await copyFile(addon, join(home, "kyora.node"))
  await writeFile(join(home, "package.json"), JSON.stringify({ name: NAME, version: its, main: "kyora.node" }))
}

/** a folder with the programs, the public classes without and with the addon, in `other` all of that once more, and in `small` the classes whose uploads soon go up in parts */
export async function prepare(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "kyora-node-"))
  const other = join(folder, "other")
  await Promise.all([
    bundle(source("index.ts"), folder, "pure"),
    bundle(source("engine.ts"), folder, "engine"),
    ...[folder, other].flatMap((at) => [install(at), bundle(source("native.ts"), at, "native"), bundle(source("native.ts"), at, "told", [told])]),
  ])
  await mkdir(join(folder, "small"))
  for (const name of ["pure", "native", "told"]) {
    const large = await readFile(join(folder, `${name}.mjs`), "utf8")
    const small = large.replace(/(_BYTES = )64 \* 1024 \* 1024/g, `$1${SINGLE}`).replace("builtInRoots: true", `builtInRoots: true, limits: { singleUpload: ${SINGLE} }`)
    if (!small.includes(`SINGLE_UPLOAD_BYTES = ${SINGLE}`) || (name !== "pure" && !small.includes("limits: {"))) throw new Error(`the uploads of ${name} are not small`)
    await writeFile(join(folder, "small", `${name}.mjs`), small)
  }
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
const COLLECT = ["collected", "clients", "dropped", "awaited"]

/** a runtime's own name: the folders it lies in can have the name of another one */
export const called = (runtime: string): string => runtime.replace(/.*[\\/]/, "").replace(/\.exe$/, "")

/** runs a program to its end, or for `ms` */
export async function run(runtime: string, folder: string, program: string[], env: Record<string, string>, ms: number): Promise<Ended> {
  const name = called(runtime)
  const collects = program.some((word) => COLLECT.includes(word))
  const flags = name.startsWith("node") ? (collects ? ["--expose-gc"] : []) : name.startsWith("deno") ? ["run", "-A", ...(collects ? ["--v8-flags=--expose-gc"] : [])] : ["run"]
  const child = Bun.spawn([runtime, ...flags, ...program], { cwd: folder, env: { ...surroundings(), ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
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
const handler = (asked: string[], undone: string[], over: string[], fetched: string[], deletes = new Map<string, number>()): Handler => ({
  early: ({ url }) => (url.pathname.startsWith("/early/") ? { status: 413, headers: { ...json, connection: "close" }, body: '{"error":"no"}' } : undefined),
  answer(request: Asked): Reply {
    const { method, url } = request
    const { searchParams } = url
    if (url.pathname.startsWith("/deletes/")) return { status: 200, headers: json, body: String(deletes.get(url.pathname.slice("/deletes/".length)) ?? 0) }
    asked.push(`${method} ${url.pathname}`)
    if (isFetched(request)) fetched.push(`${method} ${url.pathname}`)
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

/** `asked` has every request, `undone` every delete and cancel that got its answer, `over` the first part of the path of every stream that is through, `fetched` what the SDK sent without the addon */
export async function local() {
  const asked: string[] = []
  const undone: string[] = []
  const over: string[] = []
  const fetched: string[] = []
  return { ...(await serve(handler(asked, undone, over, fetched))), asked, undone, over, fetched }
}
