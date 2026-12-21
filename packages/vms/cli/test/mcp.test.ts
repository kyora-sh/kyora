import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { symlinkSync } from "node:fs"
import { mkdir, readFile, readlink, realpath, rename, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import { startFakeCloud, type FakeCloud } from "./support/fake-cloud"
import { startFakePlatform, TOKEN, type FakeVmd } from "./support/fake-vmd"
import { cliCommand, KYORA_ENTRY, platformEnv, sh, tempDir, waitFor, write } from "./support/fixtures"

interface Frame { jsonrpc: string; id: number | string | null; result?: unknown; error?: { code: number; message: string } }

setDefaultTimeout(30_000)
let platform: FakeVmd

let cloud: FakeCloud
let root: string

beforeAll(async () => {
  cloud = startFakeCloud()
  platform = await startFakePlatform()
  root = await realpath(await tempDir("mcp"))
})
afterAll(async () => {
  await platform.stop()
  cloud.stop()
  await rm(root, { recursive: true, force: true })
})

describe("kyora mcp: the process", () => {
  test("stdout carries only JSON-RPC frames, and no token reaches stdout or stderr", async () => {
    cloud.me = { login: "ada", kind: "user", token: { name: TOKEN, scopes: ["vms"], expiresAt: null } }
    const proc = Bun.spawn({
      cmd: [...cliCommand(KYORA_ENTRY), "mcp"],
      cwd: root,
      env: Object.fromEntries(Object.entries(platformEnv(cloud.url)).filter(([, value]) => value !== undefined)) as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    const send = (message: unknown) => proc.stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`)
    let stdout = ""
    const reading = (async () => {
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) stdout += new TextDecoder().decode(chunk)
    })()
    const stderr = new Response(proc.stderr).text()
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } })
    send({ jsonrpc: "2.0", method: "notifications/initialized" })
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whoami", arguments: {} } })
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "vms_list", arguments: {} } })
    send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "pages_delete", arguments: { name: "missing-page" } } })
    send("this is not json")
    await waitFor(() => stdout.split("\n").filter(Boolean).length >= 6, 20_000, "six frames")
    proc.stdin.end()
    expect(await proc.exited).toBe(0)
    await reading
    const errors = await stderr
    const frames = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Frame)
    for (const frame of frames) expect(frame.jsonrpc).toBe("2.0")
    expect(stdout.endsWith("\n")).toBe(true)
    expect(frames.map((frame) => frame.id).sort()).toEqual([1, 2, 3, 4, 5, null].sort())
    const whoami = frames.find((frame) => frame.id === 3)!.result as { content: Array<{ text: string }> }
    expect(JSON.parse(whoami.content[0]!.text)).toMatchObject({ login: "ada", token: { name: "[redacted]" } })
    expect(stdout).not.toContain(TOKEN)
    expect(errors).not.toContain(TOKEN)
    expect(errors).toContain("MCP server on stdio")
  }, 30_000)
})

const clients: { close(): Promise<Array<Frame | Frame[]>> }[] = []
afterEach(async () => {
  for (const client of clients.splice(0)) expect(await client.close()).toEqual([])
})

function serverFor(url: string, token: string | null = TOKEN) {
  const proc = Bun.spawn([...cliCommand(KYORA_ENTRY), "mcp"], {
    cwd: root,
    env: Object.fromEntries(Object.entries(platformEnv(url, { KYORA_TOKEN: token ?? undefined })).filter(([, value]) => value !== undefined)) as Record<string, string>,
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  })
  const errors = new Response(proc.stderr).text()
  const frames: Array<Frame | Frame[]> = []
  const read = (async () => {
    let buffer = ""
    const decoder = new TextDecoder()
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop()!
      for (const line of lines) frames.push(JSON.parse(line))
    }
    expect(buffer).toBe("")
  })()
  const send = (value: unknown) => {
    proc.stdin.write((typeof value === "string" ? value : JSON.stringify(value)) + "\n")
    void proc.stdin.flush()
  }
  const next = () => waitFor(() => frames.shift(), 10_000, "JSON-RPC response")
  const client = {
    send,
    next,
    async line(line: string) {
      send(line)
      return [await next()]
    },
    async cancel(requestId: string | number) {
      send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })
      send({ jsonrpc: "2.0", id: "sync", method: "ping" })
      expect(await next()).toEqual({ jsonrpc: "2.0", id: "sync", result: {} })
    },
    async close(): Promise<Array<Frame | Frame[]>> {
      if (clients.includes(client)) clients.splice(clients.indexOf(client), 1)
      proc.stdin.end()
      const [code, stderr] = await Promise.all([proc.exited, errors, read])
      expect(code).toBe(0)
      expect(stderr).not.toContain(TOKEN)
      expect(JSON.stringify(frames)).not.toContain(TOKEN)
      return frames
    },
  }
  clients.push(client)
  return client
}

type Client = ReturnType<typeof serverFor>
interface Tool {
  name: string
  description: string
  inputSchema: { properties?: Record<string, { description?: string }>; required?: string[] }
  annotations: Record<string, boolean>
}

async function listTools() {
  const frame = await request(serverFor(platform.url), "tools/list")
  return (frame.result as { tools: Tool[] }).tools
}

let ids = 0
async function request(server: Client, method: string, params?: unknown): Promise<Frame> {
  const frames = await server.line(JSON.stringify({ jsonrpc: "2.0", id: ++ids, method, ...(params === undefined ? {} : { params }) }))
  expect(frames).toHaveLength(1)
  expect(frames[0]).toMatchObject({ jsonrpc: "2.0", id: ids })
  return frames[0] as Frame
}

/** a tool's answer: its JSON, or its error text */
async function call(server: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; value: any }> {
  const frame = await request(server, "tools/call", { name, arguments: args })
  if (frame.error) throw new Error(`${frame.error.code}: ${frame.error.message}`)
  const result = frame.result as { content: Array<{ type: string; text: string }>; isError: boolean }
  expect(result.content[0]!.type).toBe("text")
  const text = result.content[0]!.text
  let value: unknown = null
  try { value = JSON.parse(text) } catch {}
  return { isError: result.isError, text, value }
}

describe("kyora mcp: the tools", () => {
  test("the tool list: names and required arguments", async () => {
    const tools = await listTools()
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema.required ?? []]))).toEqual({
      whoami: [],
      vms_list: [],
      vms_create: [],
      vms_exec: ["sandbox", "command"],
      vms_run: ["command"],
      vms_push: ["sandbox"],
      vms_pull: ["sandbox", "paths"],
      vms_destroy: ["sandboxes"],
      vms_rename: ["sandbox", "name"],
      vms_ttl: ["sandbox", "ttl"],
      images_list: [],
      regions_list: [],
      usage_top: [],
      session_status: [],
      projects_list: [],
      deploy: [],
      deployments_list: [],
      deployment_logs: [],
      domains_add: ["hostname"],
      domains_list: [],
      domains_status: ["hostname"],
      domains_remove: ["hostname"],
      expose: ["sandbox", "port"],
      ports_list: [],
      unexpose: ["label"],
      storage_buckets: [],
      storage_ls: ["bucket"],
      storage_put: ["bucket", "key"],
      storage_get: ["bucket", "key"],
      storage_rm: ["bucket", "key"],
      storage_presign: ["bucket", "key"],
      publish: ["path"],
      pages_list: [],
      pages_delete: ["name"],
      pages_login_url: ["name"],
    })
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z][a-z_]*$/)
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false })
      for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
        expect(name).toMatch(/^[a-z][a-z_]*$/)
        expect(property.description?.length ?? 0).toBeGreaterThan(5)
      }
      for (const name of tool.inputSchema.required ?? []) expect(tool.inputSchema.properties).toHaveProperty(name)
    }
  })

  test("vms_create, vms_exec with its exit code and output tails, vms_list, vms_destroy", async () => {
    const server = serverFor(platform.url)
    const created = await call(server, "vms_create", { name: "mcp-box", network: "registries", size: "s" })
    expect(created.isError).toBe(false)
    expect(created.value).toMatchObject({ name: "mcp-box", network: "registries", vcpus: 2 })
    const id = created.value.id as string

    const ran = await call(server, "vms_exec", { sandbox: "mcp-box", command: "printf out; printf err >&2; exit 3", env: { A: "1" }, timeout_seconds: 60 })
    expect(ran.value).toMatchObject({ sandbox: id, exit_code: 3, stdout: "out", stderr: "err", stdout_bytes: 3, stderr_bytes: 3 })
    expect(platform.execs.at(-1)).toMatchObject({ cmd: ["sh", "-c", "printf out; printf err >&2; exit 3"], env: { A: "1" }, timeoutSeconds: 60 })

    const long = await call(server, "vms_exec", { sandbox: id, command: "i=0; while [ $i -lt 500 ]; do printf 0123456789; i=$((i+1)); done; echo; echo end", output_limit: 1000 })
    expect(long.value.exit_code).toBe(0)
    expect(long.value.stdout).toHaveLength(1000)
    expect(long.value.stdout.endsWith("\nend\n")).toBe(true)
    expect(long.value.stdout_bytes).toBe(5005)
    expect(long.value.truncated).toEqual({ stdout: true, stderr: false })

    expect((await call(server, "vms_list")).value.sandboxes.map((s: { id: string }) => s.id)).toContain(id)
    expect((await call(server, "vms_destroy", { sandboxes: ["mcp-box"] })).value).toEqual({ removed: [id], gone: [] })
    expect(platform.destroyed).toContain(id)
  })

  test("cancelling during runtime detection prevents the create", async () => {
    const calls: string[] = []
    const gate = Promise.withResolvers<void>()
    const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      calls.push(request.method + " " + new URL(request.url).pathname)
      await gate.promise
      return Response.json({ ok: true, version: "kyora-cloud" })
    } })
    try {
      const server = serverFor(slow.url.origin, "test")
      server.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vms_create" } })
      await waitFor(() => calls.includes("GET /v1/health"))
      await server.cancel(1)
      gate.resolve()
      expect(await server.close()).toEqual([])
      expect(calls).not.toContain("POST /v1/sandboxes")
    } finally {
      gate.resolve()
      slow.stop(true)
    }
  })

  test("cancelling a tool suppresses even a successful late answer", async () => {
    const gate = Promise.withResolvers<void>()
    const server = serverFor(cloud.url)
    let started = false
    cloud.respond = async () => {
      started = true
      await gate.promise
      return Response.json({ login: "late", kind: "user" })
    }
    try {
      server.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami" } })
      await waitFor(() => started)
      await server.cancel(1)
      gate.resolve()
      expect(await server.close()).toEqual([])
    } finally {
      gate.resolve()
      delete cloud.respond
    }
  })

  test("granting uploads and changing a domain target are disclosed as writes", async () => {
    const tools = await listTools()
    expect(tools.find((tool) => tool.name === "storage_presign")?.annotations.readOnlyHint).toBe(false)
    expect(tools.find((tool) => tool.name === "domains_add")?.annotations.destructiveHint).toBe(true)
  })

  test("a VM that arrives after its create was cancelled is destroyed", async () => {
    const pending = Promise.withResolvers<null>()
    const slow = await startFakePlatform({ intercept: (route) => route === "POST /v1/sandboxes" ? pending.promise : null })
    try {
      const server = serverFor(slow.url)
      server.send({ jsonrpc: "2.0", id: "create-1", method: "tools/call", params: { name: "vms_create", arguments: { name: "late-box" } } })
      await waitFor(() => slow.requests.includes("POST /v1/sandboxes"), 5_000, "the create")
      await server.cancel("create-1")
      pending.resolve(null)
      const created = await waitFor(() => slow.sandboxes.size === 0 && slow.destroyed.length === 1 && slow.destroyed, 5_000, "the destroy")
      expect(created).toHaveLength(1)
      expect(await server.close()).toEqual([])
    } finally {
      pending.resolve(null)
      await slow.stop()
    }
  })

  test("a cancelled vms_run destroys its VM at once, while its upload still hangs", async () => {
    const pending = Promise.withResolvers<null>()
    const stuck = await startFakePlatform({ part: () => pending.promise })
    try {
      const server = serverFor(stuck.url)
      await write(root, "stuck/a.txt", "a")
      server.send({ jsonrpc: "2.0", id: "run-1", method: "tools/call", params: { name: "vms_run", arguments: { dir: "stuck", git: false, command: "true" } } })
      await waitFor(() => stuck.partPuts.length > 0, 5_000, "the upload")
      await server.cancel("run-1")
      await waitFor(() => stuck.destroyed.length === 1, 3_000, "the destroy")
      expect(await server.close()).toEqual([])
    } finally {
      pending.resolve(null)
      await stuck.stop()
    }
  }, 20_000)

  test("vms_run uploads the directory, runs, pulls `out` back and destroys the VM; vms_push and vms_pull", async () => {
    const server = serverFor(platform.url)
    const project = join(root, "project")
    await write(project, "hello.txt", "hello from here\n")
    const out = join(root, "results")
    const ran = await call(server, "vms_run", { dir: "project", git: false, command: "mkdir -p dist && tr a-z A-Z < hello.txt > dist/HELLO.txt && cat dist/HELLO.txt", out: ["dist"], to: "results" })
    expect(ran.isError).toBe(false)
    expect(ran.value).toMatchObject({ kept: false, exit_code: 0, stdout: "HELLO FROM HERE\n" })
    expect(ran.value.downloads[0]).toMatchObject({ path: "/work/dist", to: out })
    expect(await readFile(join(out, "dist/HELLO.txt"), "utf8")).toBe("HELLO FROM HERE\n")
    expect(platform.destroyed).toContain(ran.value.sandbox.id)

    const kept = await call(server, "vms_run", { dir: "project", git: false, command: "exit 7", keep: true })
    expect(kept.value).toMatchObject({ kept: true, exit_code: 7 })
    const id = kept.value.sandbox.id as string
    expect(platform.destroyed).not.toContain(id)
    await write(root, "more/extra.txt", "extra\n")
    expect((await call(server, "vms_push", { sandbox: id, dir: "more", git: false, dest: "/work/more" })).value).toMatchObject({ sandbox: id, dest: "/work/more" })
    const pulled = await call(server, "vms_pull", { sandbox: id, paths: ["more/extra.txt", "missing.txt"], to: "pulled" })
    expect(pulled.value.downloads[0]).toMatchObject({ path: "/work/more/extra.txt" })
    expect(pulled.value.downloads[1]).toMatchObject({ path: "/work/missing.txt" })
    expect(pulled.value.downloads[1].error).toBeDefined()
    expect(await readFile(join(root, "pulled/more/extra.txt"), "utf8")).toBe("extra\n")
    await call(server, "vms_destroy", { sandboxes: [id] })
  })

  test("whoami, images: no token in what comes back, even when the server echoes it", async () => {
    const server = serverFor(cloud.url)
    cloud.me = { login: "ada", kind: "user", token: { name: `laptop ${TOKEN}`, scopes: ["vms"], expiresAt: null } }
    const me = await call(server, "whoami")
    expect(me.value).toMatchObject({ login: "ada", url: cloud.url, source: "$KYORA_TOKEN" })
    expect(me.text).not.toContain(TOKEN)
    expect(me.value.token.name).toBe("laptop [redacted]")
    expect((await call(serverFor(platform.url), "images_list")).value).toHaveProperty("images")
  })

  test("the account tools against kyora cloud's routes", async () => {
    const server = serverFor(cloud.url)
    const id = "sb_eu_abc123_0123456789abcdef"
    expect((await call(server, "vms_rename", { sandbox: "brisk-otter", name: "calm-pine" })).value).toMatchObject({ id, name: "calm-pine" })
    expect((await call(server, "vms_ttl", { sandbox: id, ttl: "4h" })).value.expiresAt).toBe("2026-10-22T04:00:00.000Z")
    expect(cloud.requests).toContain(`PATCH /v1/sandboxes/${id}`)
    expect((await call(server, "regions_list")).value.you.region).toBe("eu")
    expect((await call(server, "usage_top", { wait_seconds: 2 })).value.vms[0]).toMatchObject({ id, name: "brisk-otter" })

    expect((await call(server, "expose", { sandbox: "brisk-otter", port: 3000, name: "my-app", public: true })).value).toMatchObject({ url: "https://my-app.kyora.run", private: false })
    expect((await call(server, "ports_list")).value.ports).toHaveLength(1)
    expect((await call(server, "unexpose", { label: "my-app" })).value).toEqual({ released: true, label: "my-app" })
    expect(cloud.requests).toContain("DELETE /v1/ports/my-app")

    expect((await call(server, "domains_add", { hostname: "shop.example.com", to: "my-app" })).value).toMatchObject({ label: "my-app", status: "unverified" })
    expect((await call(server, "domains_add", { hostname: "docs.example.com", page: "build-report" })).value).toMatchObject({ label: "page:build-report", page: "build-report" })
    expect((await call(server, "domains_add", { hostname: "x.example.com" }).catch((error: Error) => error)).toString()).toContain("give to (a public URL name) or page")
    expect((await call(server, "domains_list")).value.domains).toHaveLength(1)
    expect((await call(server, "domains_status", { hostname: "shop.example.com" })).value.serving).toBe(true)
    expect((await call(server, "domains_remove", { hostname: "shop.example.com" })).value.removed).toBe(true)
    for (const [name, args] of [["domains_remove", { hostname: ".." }], ["domains_status", { hostname: "a/../../v1" }], ["unexpose", { label: ".." }], ["deployments_list", { project: ".." }], ["deployment_logs", { project: "web", deployment: "dpl_x/../.." }], ["pages_login_url", { name: ".." }]] as const) {
      expect((await call(server, name, args).catch((error: Error) => error)).toString()).toContain("-32602")
    }

    expect((await call(server, "projects_list")).value.projects[0].name).toBe("web")
    expect((await call(server, "deploy", { project: "web", ref: "main" })).value).toMatchObject({ id: "dpl_2", state: "queued" })
    expect((await call(server, "deployments_list", { project: "web" })).value.deployments[0].id).toBe("dpl_1")
    const logs = await call(server, "deployment_logs", { project: "web", limit_bytes: 1000 })
    expect(logs.value).toMatchObject({ deployment: { state: "live" }, truncated: true })
    expect(logs.value.logs).toHaveLength(1000)
    expect(logs.value.logs.endsWith("built\n")).toBe(true)
    const unlinked = await call(server, "deployments_list")
    expect(unlinked.isError).toBe(true)
    expect(unlinked.text).toContain("not in a git repository")
    expect((await call(server, "deploy", { project: "web", ref: "main", sha: "a".repeat(40) }).catch((error: Error) => error)).toString()).toContain("give ref or sha")
  })

  test("a call cancelled while it looks something up changes nothing", async () => {
    for (const [name, args] of [["expose", { sandbox: "brisk-otter", port: 3000 }], ["unexpose", { sandbox: "brisk-otter", label: "x" }], ["vms_ttl", { sandbox: "brisk-otter", ttl: "1s" }]] as const) {
      const pending = Promise.withResolvers<null>()
      cloud.respond = (request) => request.method === "GET" ? pending.promise : null
      try {
        const server = serverFor(cloud.url)
        const before = cloud.requests.length
        const id = `cancel-${name}`
        server.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
        await waitFor(() => cloud.requests.length > before, 5_000, "the lookup")
        await server.cancel(id)
        pending.resolve(null)
        expect(await server.close()).toEqual([])
        expect(cloud.requests.slice(before).filter((line) => !line.startsWith("GET "))).toEqual([])
      } finally {
        pending.resolve(null)
        delete cloud.respond
      }
    }
  })

  test("local paths stay within the server directory", async () => {
    const server = serverFor(cloud.url)
    const start = cloud.requests.length
    const attempt = call(server, "storage_get", { bucket: "assets", key: "missing", file: "../elsewhere" })
    await expect(attempt).rejects.toThrow("server directory")
    expect(cloud.requests).toHaveLength(start)
  })

  test("project uploads refuse indexed paths under a directory that became a link", async () => {
    const dir = join(root, "indexed")
    await write(dir, "docs/page.txt", "sample")
    sh(["git", "init", "-q"], dir)
    sh(["git", "add", "docs"], dir)
    await rename(join(dir, "docs"), join(root, "moved"))
    await symlink("../moved", join(dir, "docs"))
    const server = serverFor(platform.url)
    const before = platform.requests.length
    await call(server, "vms_run", { dir, command: "true" }).catch(() => {})
    expect(platform.requests.slice(before)).not.toContain("POST /v1/sandboxes")
  })

  test("downloads reject destinations changed to links during the request", async () => {
    const server = serverFor(platform.url)
    await mkdir(join(root, "elsewhere"))
    cloud.respond = async () => {
      await symlink("elsewhere", join(root, "download"))
      return new Response("example")
    }
    try {
      const saved = await call(serverFor(cloud.url), "storage_get", { bucket: "assets", key: "notes", file: "download/notes" }).catch(() => null)
      expect(await readlink(join(root, "download"))).toBe("elsewhere")
      expect(saved?.isError ?? true).toBe(true)
      expect(await Bun.file(join(root, "elsewhere/notes")).exists()).toBe(false)
    } finally {
      delete cloud.respond
    }
    platform.options.download = () => {
      symlinkSync("elsewhere", join(root, "pull"))
      return new Response(new Uint8Array(1024))
    }
    const id = (await call(server, "vms_create")).value.id
    try {
      const result = await call(server, "vms_pull", { sandbox: id, paths: ["report"], to: "pull" })
      expect(await readlink(join(root, "pull"))).toBe("elsewhere")
      expect(result.value.downloads[0].error).toBeDefined()
    } finally {
      delete platform.options.download
      await call(server, "vms_destroy", { sandboxes: [id] })
    }
  })

  test("storage and pages", async () => {
    const server = serverFor(cloud.url)
    cloud.buckets.set("assets", "eu")
    expect((await call(server, "storage_put", { bucket: "assets", key: "notes/a.txt", content: "hello" })).value).toMatchObject({ key: "notes/a.txt", size: 5 })
    await write(root, "upload/pic.png", "png")
    await call(server, "storage_put", { bucket: "assets", key: "pic.png", file: "upload/pic.png" })
    expect(cloud.objects.get("assets/pic.png")!.type).toBe("image/png")
    expect((await call(server, "storage_buckets")).value.buckets.map((b: { name: string }) => b.name)).toContain("assets")
    expect((await call(server, "storage_ls", { bucket: "assets", prefix: "notes/" })).value.objects.map((o: { key: string }) => o.key)).toEqual(["notes/a.txt"])
    expect((await call(server, "storage_get", { bucket: "assets", key: "notes/a.txt" })).value).toEqual({ key: "notes/a.txt", size: 5, content: "hello" })
    expect((await call(server, "storage_get", { bucket: "assets", key: "notes/a.txt", file: "saved/a.txt" })).value.size).toBe(5)
    expect(await readFile(join(root, "saved/a.txt"), "utf8")).toBe("hello")
    expect((await call(server, "storage_presign", { bucket: "assets", key: "pic.png", ttl_seconds: 60 })).value.url).toContain("X-Signature")
    expect((await call(server, "storage_rm", { bucket: "assets", key: "pic.png" })).value.deleted).toBe(true)
    const before = cloud.requests.length
    expect((await call(server, "storage_rm", { bucket: "../../pages/report#", key: "x" }).catch((error: Error) => error)).toString()).toContain("a bucket's name is")
    expect(await call(server, "storage_rm", { bucket: "assets", key: "../../../pages/report" })).toMatchObject({ isError: true })
    expect(cloud.requests.length).toBe(before)

    await write(root, "report/index.html", "<h1>done</h1>")
    const published = await call(server, "publish", { path: "report", name: "build-report" })
    expect(published.value.page).toMatchObject({ name: "build-report", url: "https://build-report.kyora.page", private: true })
    expect((await call(server, "pages_list")).value.pages.map((p: { name: string }) => p.name)).toContain("build-report")
    expect((await call(server, "pages_login_url", { name: "build-report" })).value).toEqual({ loginUrl: "https://build-report.kyora.page/_kyora/login#signed", expiresInSeconds: 60 })
    expect((await call(server, "pages_delete", { name: "build-report" })).value).toMatchObject({ removed: true, files: { deleted: 1 } })
    const missing = await call(server, "pages_delete", { name: "build-report" })
    expect(missing).toMatchObject({ isError: true })
    expect(missing.text).toContain("no such page")
  })

  test("session_status says when there is no session", async () => {
    const result = await call(serverFor(cloud.url), "session_status", { name: "nope" })
    expect(result.isError).toBe(true)
    expect(result.text).toContain("nope")
  })
})

describe("kyora mcp: the protocol", () => {

  test("initialize agrees on a version, then ping, tools/list and unknown methods", async () => {
    const server = serverFor(platform.url)
    const init = await request(server, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } })
    expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "kyora" } })
    expect(((await request(server, "initialize", { protocolVersion: "1999-01-01" })).result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18")
    expect((await request(server, "ping")).result).toEqual({})
    const listed = (await request(server, "tools/list")).result as { tools: Array<{ name: string; inputSchema: unknown; annotations: unknown }> }
    expect(listed.tools.length).toBe(35)
    expect((await request(server, "nope/nothing")).error?.code).toBe(-32601)
  })

  test("bad JSON, bad requests, notifications and responses", async () => {
    const server = serverFor(platform.url)
    expect(await server.line("{nope")).toEqual([{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }])
    expect(((await server.line("[]"))[0] as Frame).error?.code).toBe(-32600)
    expect(await server.line(JSON.stringify({ id: 1, method: "ping" }))).toEqual([{ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "not JSON-RPC 2.0" } }])
    expect(((await server.line(JSON.stringify({ jsonrpc: "2.0", id: null, method: "tools/call", params: { name: "vms_list" } })))[0] as Frame).error?.code).toBe(-32600)
    expect(((await server.line(JSON.stringify({ jsonrpc: "2.0", id: 1.5, method: "ping" })))[0] as Frame).error?.code).toBe(-32600)
    server.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
    server.send(JSON.stringify({ jsonrpc: "2.0", id: 5, result: {} }))
    server.send("   ")
    const batch = await server.line(JSON.stringify([{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }]))
    expect(batch).toEqual([[{ jsonrpc: "2.0", id: "a", result: {} }]])
  })

  test("arguments are checked against the tool's schema", async () => {
    const server = serverFor(platform.url)
    const error = async (name: string, args: unknown) => (await request(server, "tools/call", { name, arguments: args })).error
    expect(await error("nope", {})).toMatchObject({ code: -32602, message: "no tool nope" })
    expect(await error("vms_list", null)).toMatchObject({ code: -32602 })
    expect(await error("vms_list", { constructor: "bogus" })).toMatchObject({ code: -32602 })
    expect(await error("vms_exec", { sandbox: "x" })).toMatchObject({ code: -32602, message: "vms_exec: command is required" })
    expect((await error("vms_exec", { sandbox: "x", command: "true", bogus: 1 }))?.message).toBe("vms_exec: bogus is not a known argument")
    expect((await error("vms_exec", { sandbox: "x", command: "true", timeout_seconds: 1.5 }))?.message).toBe("vms_exec: timeout_seconds must be a whole number")
    expect((await error("vms_create", { network: "lan" }))?.message).toBe("vms_create: network must be one of none, registries, open")
    expect((await error("vms_exec", { sandbox: "x", command: "true", env: { A: 1 } }))?.message).toBe("vms_exec: env.A must be a string")
    expect((await error("vms_pull", { sandbox: "x", paths: [] }))?.message).toBe("vms_pull: paths needs at least 1 item")
  })

  test("a duplicate active id never starts another tool", async () => {
    const server = serverFor(cloud.url)
    const line = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami" } }
    const before = cloud.requests.length
    const pending = Promise.withResolvers<null>()
    cloud.respond = () => pending.promise
    try {
      server.send(line)
      await waitFor(() => cloud.requests.length > before, 5_000, "the first whoami")
      server.send(line)
      expect(await server.next()).toMatchObject({ error: { code: -32600 } })
      pending.resolve(null)
      expect(await server.next()).toMatchObject({ id: 1, result: { isError: false } })
      expect(cloud.requests.slice(before)).toEqual(["GET /v1/me"])
    } finally {
      pending.resolve(null)
      delete cloud.respond
    }
  })

  test("a call without a login says how to get one", async () => {
    const lonely = serverFor(platform.url, null)
    const frame = await request(lonely, "tools/call", { name: "vms_list", arguments: {} })
    const result = frame.result as { isError: boolean; content: Array<{ text: string }> }
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain("run `kyora login`")
  })

  test("a cancelled call stops and gets no answer, errors are redacted and shutdown waits for cleanup", async () => {
    const server = serverFor(cloud.url)
    cloud.respond = () => Response.json({ error: "bad_request", message: "refused " + TOKEN + " and kysk_0123456789abcdef0123" }, { status: 400 })
    try {
      const leaked = await request(server, "tools/call", { name: "whoami", arguments: {} })
      expect(leaked.result).toEqual({ content: [{ type: "text", text: "whoami: refused [redacted] and kysk_[redacted]" }], isError: true })
    } finally {
      delete cloud.respond
    }
    await write(root, "cancel/file", "test")
    for (const cancel of [true, false]) {
      const pending = Promise.withResolvers<null>()
      const stuck = await startFakePlatform({ part: () => pending.promise })
      try {
        const client = serverFor(stuck.url)
        client.send({ jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "vms_run", arguments: { dir: "cancel", git: false, command: "true" } } })
        await waitFor(() => stuck.partPuts.length > 0)
        if (cancel) await client.cancel(41)
        const frames = await client.close()
        if (cancel) expect(frames).toEqual([])
        else expect(frames).toMatchObject([{ id: 41, result: { isError: true } }])
        expect(stuck.destroyed).toHaveLength(1)
      } finally {
        pending.resolve(null)
        await stuck.stop()
      }
    }
  })
})
