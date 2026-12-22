import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { cli, WINDOWS } from "./fixtures"
import { BUILD, cloud, env, root } from "./images"

export const REMOTE_DIR = "/work/.kyora-image-build"
export const OUTPUT = "/work/rootfs.ext4"

const LOG = [
  { t: "t", phase: "spec", step: null, stream: "sys", data: "spec platform on kyora/default: 8 phases, 2 run steps" },
  { t: "t", phase: "apt", step: null, stream: "err", data: "Reading package lists..." },
  { t: "t", phase: "run", step: 2, stream: "out", data: "Progress: resolved 412, reused 0" },
  { fsBytes: 4 * 1024 * 1024, digest: "sha256:" + "e".repeat(64), rootfs: { digest: "sha256:" + "f".repeat(64) } },
].map((record) => JSON.stringify(record)).join("\n") + "\n"

/** what of the builder is a program, for Windows, whose files have no mode that says so */
const PROGRAMS = ["kyora-image-build", "lib/chroot-install.sh"]

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, sorted(v)]))
  return value
}

async function recorded(dir: string) {
  const read = (file: string) => Bun.file(join(dir, file))
  const compiled = await read("spec.json").json()
  const { name, description, ...spec } = compiled
  const files = []
  const uploaded = new Map<string, string>()
  const builder = createHash("sha256")
  for (const path of (await readdir(dir, { recursive: true })).map((name) => name.replaceAll("\\", "/")).sort()) {
    const info = await stat(join(dir, path))
    if (!info.isFile()) continue
    const text = await read(path).text()
    uploaded.set(path, text)
    if (path === "kyora-image-build" || path.startsWith("lib/")) {
      builder.update([path, WINDOWS ? (PROGRAMS.includes(path) ? 0o755 : 0o644) : info.mode & 0o777, text.length, text].join("\0"))
    }
  }
  for (const line of uploaded.get("files.list")!.split("\n").filter(Boolean)) {
    const [index, mode, path] = line.split(" ")
    files.push({ mode, path, sha256: sha(new Uint8Array(await read("files/" + index).arrayBuffer())) })
  }
  const doc = { format: 1, base: { image: spec.base.slice(6), build: BUILD }, spec, files, builder: "sha256:" + builder.digest("hex") }
  return { compiled, uploaded, key: "sha256:" + sha(JSON.stringify(sorted(doc))) }
}

function stream(text: string, code: number | null) {
  const events: object[] = []
  for (let at = 0; at < text.length; at += 37) events.push({ type: "stdout", data: text.slice(at, at + 37) })
  events.push({ type: "stderr", data: "a line of the driver's own\n" })
  if (code !== null) events.push({ type: "exit", code, signal: null })
  return new Response(events.map((event) => JSON.stringify(event)).join("\n") + "\n")
}

export async function build(options: { args?: string[]; beforeStage?: () => Promise<void>; code?: number | null; log?: string; quota?: boolean } = {}) {
  const calls: string[] = []
  const commands: Array<{ cmd: string[]; timeoutSeconds?: number }> = []
  let staged: Awaited<ReturnType<typeof recorded>> | undefined
  let sandbox = ""
  cloud.options.respond = (request, url) => {
    if (url.pathname === "/v1/regions") return Response.json({ you: { region: "eu" }, regions: [] })
    if (url.pathname === "/v1/images" && request.method === "GET" && !calls.length) calls.push("builds")
    if (url.pathname === "/v1/sandboxes" && request.method === "POST") calls.push("create")
    if (url.pathname.endsWith("/uploads") && request.method === "POST") calls.push("upload")
    if (url.pathname.endsWith("/files") && request.method === "GET") calls.push("download " + url.searchParams.get("path"))
    if (request.method === "DELETE" && url.pathname.startsWith("/v1/sandboxes/")) calls.push("destroy")
    if (url.pathname === "/v1/images" && request.method === "POST") {
      calls.push("push")
      if (options.quota) return Response.json({ error: "quota_exceeded", message: "quota_exceeded" }, { status: 403 })
    }
    return null
  }
  cloud.options.onExec = async (id, body) => {
    sandbox = id
    commands.push(body)
    if (body.cmd[0] === "cat") {
      calls.push(body.cmd.join(" "))
      await options.beforeStage?.()
      return stream(JSON.stringify({ id: BUILD, profile: "full", builtAt: "2026-10-01T00:00:00+00:00" }), 0)
    }
    calls.push("stream")
    staged = await recorded(join(cloud.work(id), ".kyora-image-build"))
    const image = new Uint8Array(4 * 1024 ** 2)
    image[0] = 1
    await Bun.write(join(cloud.work(id), "rootfs.ext4"), image)
    return stream(options.log ?? LOG, options.code === undefined ? 0 : options.code)
  }
  const result = await cli(options.args ?? ["image", "build", "--json"], { cwd: root, env: env() })
  if (sandbox) expect(cloud.destroyed.at(-1)).toBe(sandbox)
  return { ...result, staged, calls, commands, sandbox }
}

export async function probe(args?: string[]) {
  const result = await build({ args, code: 1 })
  expect(result.code).toBe(1)
  expect(result.staged).toBeDefined()
  cloud.created.length = 0
  cloud.requests.length = 0
  return result.staged!
}
