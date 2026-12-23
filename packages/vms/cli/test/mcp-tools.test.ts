import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { readdir, readFile, realpath, rm, truncate } from "node:fs/promises"
import { join } from "node:path"
import { startFakeCloud, type FakeCloud } from "./support/fake-cloud"
import { startFakePlatform, TOKEN, type FakeVmd } from "./support/fake-vmd"
import { cliCommand, KYORA_ENTRY, platformEnv, tempDir, waitFor, write } from "./support/fixtures"

setDefaultTimeout(60_000)
let cloud: FakeCloud
let platform: FakeVmd
let root: string

beforeAll(async () => {
  cloud = startFakeCloud()
  cloud.buckets.set("assets", "eu")
  platform = await startFakePlatform()
  root = await realpath(await tempDir("mcp-tools"))
  await write(root, "site/index.html", "<h1>hello</h1>")
})
afterAll(async () => {
  cloud.stop()
  await platform.stop()
  await rm(root, { recursive: true, force: true })
})

function serve(url: string) {
  const env = Object.entries(platformEnv(url)).filter(([, value]) => value !== undefined)
  return Bun.spawn([...cliCommand(KYORA_ENTRY), "mcp"], { cwd: root, env: Object.fromEntries(env) as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
}

const call = (name: string, args: object) => `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`
const CANCEL = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })}\n`

/** sends one request at a time, and returns all of stdout and stderr once the server has ended */
async function talk(url: string, requests: object[]) {
  const proc = serve(url)
  const errors = new Response(proc.stderr).text()
  let stdout = ""
  let next = 0
  const send = () => {
    if (next === requests.length) return void proc.stdin.end()
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: next, ...requests[next++] })}\n`)
    void proc.stdin.flush()
  }
  send()
  const decoder = new TextDecoder()
  for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
    const text = decoder.decode(chunk, { stream: true })
    stdout += text
    if (text.endsWith("\n")) send()
  }
  return { code: await proc.exited, stdout, errors: await errors }
}

test("a call and its cancel sent together: nothing is asked, and nothing is answered", async () => {
  const requests: string[] = []
  const server = Bun.serve({ port: 0, fetch: (request) => (requests.push(new URL(request.url).pathname), Response.json({ login: "ada" })) })
  try {
    const proc = serve(`http://127.0.0.1:${server.port}`)
    const lines = [1, 2, 3].flatMap((id) => [
      { jsonrpc: "2.0", id, method: "tools/call", params: { name: "whoami" } },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } },
    ])
    proc.stdin.write([...lines, { jsonrpc: "2.0", id: 4, method: "ping" }].map((line) => `${JSON.stringify(line)}\n`).join(""))
    proc.stdin.end()
    expect(await new Response(proc.stdout).text()).toBe('{"jsonrpc":"2.0","id":4,"result":{}}\n')
    expect(await proc.exited).toBe(0)
    expect(requests).toEqual([])
  } finally {
    await server.stop(true)
  }
})

test("a publish cancelled during its upload deletes what it uploaded and does not switch the page", async () => {
  const held = Promise.withResolvers<null>()
  const own = startFakeCloud()
  try {
    own.respond = (request, url) => request.method === "PUT" && url.pathname.endsWith("index.html") ? held.promise : null
    await write(root, "two/a.txt", "a")
    await write(root, "two/index.html", "<h1>two</h1>")
    const proc = serve(own.url)
    proc.stdin.write(call("publish", { path: "two", name: "two-files" }))
    await proc.stdin.flush()
    await waitFor(() => own.objects.size === 1 && own.requests.filter((line) => line.startsWith("PUT ")).length === 2, 10_000, "both uploads")
    proc.stdin.write(CANCEL)
    await proc.stdin.flush()
    await waitFor(() => own.objects.size === 0, 10_000, "the deletion")
    proc.stdin.end()
    expect(await new Response(proc.stdout).text()).toBe("")
    expect(await proc.exited).toBe(0)
    expect(own.pages.size).toBe(0)
    expect(own.requests).not.toContain("POST /v1/pages")
  } finally {
    held.resolve(null)
    own.stop()
  }
})

test("a large upload cancelled between its parts is aborted", async () => {
  const held = Promise.withResolvers<null>()
  const own = startFakeCloud()
  const seen: string[] = []
  try {
    own.respond = async (request, url) => {
      const part = url.searchParams.get("partNumber")
      if (!url.searchParams.has("uploads") && !url.searchParams.has("uploadId")) return null
      seen.push(`${request.method} ${part ?? ""}`.trim())
      if (request.method === "POST") return Response.json({ uploadId: "up-1", maxPartBytes: 1_000_000, maxParts: 100 })
      if (request.method === "DELETE") return new Response(null, { status: 204 })
      await request.arrayBuffer()
      return part === "2" ? held.promise : Response.json({ partNumber: Number(part), etag: `etag-${part}` })
    }
    await write(root, "large.bin", "")
    await truncate(join(root, "large.bin"), 90_000_001)
    const proc = serve(own.url)
    proc.stdin.write(call("storage_put", { bucket: "assets", key: "large", file: "large.bin" }))
    await proc.stdin.flush()
    await waitFor(() => seen.includes("PUT 2"), 10_000, "the second part")
    proc.stdin.write(CANCEL)
    await proc.stdin.flush()
    await waitFor(() => seen.includes("DELETE"), 10_000, "the abort")
    proc.stdin.end()
    expect(await new Response(proc.stdout).text()).toBe("")
    expect(await proc.exited).toBe(0)
    expect(seen).toEqual(["POST", "PUT 1", "PUT 2", "DELETE"])
  } finally {
    held.resolve(null)
    own.stop()
  }
})

test("a large upload cancelled before its start is answered is aborted", async () => {
  const reached = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const own = startFakeCloud()
  const seen: string[] = []
  try {
    own.respond = async (request, url) => {
      if (!url.searchParams.has("uploads") && !url.searchParams.has("uploadId")) return null
      seen.push(request.method)
      if (request.method !== "POST") return new Response(null, { status: 204 })
      reached.resolve()
      await held.promise
      return Response.json({ uploadId: "up-1", maxPartBytes: 1_000_000, maxParts: 100 })
    }
    await write(root, "large.bin", "")
    await truncate(join(root, "large.bin"), 90_000_001)
    const proc = serve(own.url)
    proc.stdin.write(call("storage_put", { bucket: "assets", key: "large", file: "large.bin" }))
    await proc.stdin.flush()
    await reached.promise
    // the answer to the ping says that the cancel before it was read
    proc.stdin.write(CANCEL + `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`)
    await proc.stdin.flush()
    const stdout = proc.stdout.getReader()
    expect(new TextDecoder().decode((await stdout.read()).value)).toBe('{"jsonrpc":"2.0","id":2,"result":{}}\n')
    held.resolve()
    await waitFor(() => seen.includes("DELETE"), 10_000, "the abort")
    proc.stdin.end()
    expect((await stdout.read()).done).toBe(true)
    expect(await proc.exited).toBe(0)
    expect(seen).toEqual(["POST", "DELETE"])
  } finally {
    held.resolve()
    own.stop()
  }
})

test("a download cancelled halfway leaves the file that was there, and nothing beside it", async () => {
  const own = startFakeCloud()
  try {
    own.respond = (_, url) => url.pathname.endsWith("/a.txt") ? new Response(new ReadableStream({ start: (out) => out.enqueue(new Uint8Array(100_000).fill(97)) })) : null
    await write(root, "got/a.txt", "before")
    const proc = serve(own.url)
    proc.stdin.write(call("storage_get", { bucket: "assets", key: "a.txt", file: "got/a.txt" }))
    await proc.stdin.flush()
    const files = () => readdir(join(root, "got"))
    for (const end = Date.now() + 10_000; (await files()).length < 2 && Date.now() < end; ) await Bun.sleep(2)
    expect(await files()).toHaveLength(2)
    proc.stdin.write(CANCEL)
    proc.stdin.end()
    expect(await new Response(proc.stdout).text()).toBe("")
    expect(await proc.exited).toBe(0)
    expect(await files()).toEqual(["a.txt"])
    expect(await readFile(join(root, "got/a.txt"), "utf8")).toBe("before")
  } finally {
    own.stop()
  }
})

test("a create still unanswered when stdin ends: its VM is destroyed before the server ends", async () => {
  const held = Promise.withResolvers<null>()
  const slow = await startFakePlatform({ intercept: (route) => route === "POST /v1/sandboxes" ? held.promise : null })
  try {
    const proc = serve(slow.url)
    proc.stdin.write(call("vms_create", { name: "late-box" }))
    await proc.stdin.flush()
    await waitFor(() => slow.requests.includes("POST /v1/sandboxes"), 10_000, "the create")
    proc.stdin.end()
    await Bun.sleep(300)
    expect(slow.destroyed).toEqual([])
    held.resolve(null)
    expect(JSON.parse(await new Response(proc.stdout).text())).toMatchObject({ id: 1, result: { content: [{ text: "the MCP client went away" }], isError: true } })
    expect(await proc.exited).toBe(0)
    expect(slow.destroyed).toHaveLength(1)
    expect(slow.sandboxes.size).toBe(0)
  } finally {
    held.resolve(null)
    await slow.stop()
  }
})

test("a queued create that cannot be cancelled when stdin ends: the server's stderr has the warning", async () => {
  const slow = await startFakePlatform({ queueAhead: 1000, queuePollMs: 200, intercept: (route) => route.startsWith("DELETE /v1/queue/") ? Response.json({ error: "unavailable" }, { status: 503 }) : null })
  try {
    const proc = serve(slow.url)
    const errors = new Response(proc.stderr).text()
    proc.stdin.write(call("vms_create", { name: "late-box" }))
    await proc.stdin.flush()
    await waitFor(() => slow.requests.some((request) => request.startsWith("GET /v1/queue/")), 10_000, "the wait in line")
    proc.stdin.end()
    expect(JSON.parse(await new Response(proc.stdout).text())).toMatchObject({ id: 1, result: { isError: true } })
    expect(await proc.exited).toBe(0)
    expect((await errors).match(/WARNING: .*/g)).toEqual([expect.stringMatching(/taking the create out of the queue failed \(.*unavailable.*\).*`kyora vm ls`/)])
    expect(await errors).not.toContain("no capacity")
  } finally {
    await slow.stop()
  }
})

test("every tool answers with one frame, and nothing else is written to stdout", async () => {
  const machine: Record<string, object> = {
    vms_create: { name: "tools-box" },
    vms_exec: { sandbox: "tools-box", command: "echo out; echo err >&2" },
    vms_run: { dir: "site", git: false, command: "cat index.html; echo err >&2", out: ["index.html"], to: "back" },
    vms_push: { sandbox: "tools-box", dir: "site", git: false },
    vms_pull: { sandbox: "tools-box", paths: ["index.html"], to: "back" },
    vms_destroy: { sandboxes: ["tools-box"] },
  }
  const account: Record<string, object> = {
    whoami: {},
    vms_list: {},
    vms_rename: { sandbox: "brisk-otter", name: "calm-pine" },
    vms_ttl: { sandbox: "brisk-otter", ttl: "4h" },
    images_list: {},
    regions_list: {},
    usage_top: { wait_seconds: 2 },
    session_status: {},
    projects_list: {},
    deploy: { project: "web" },
    deployments_list: { project: "web" },
    deployment_logs: { project: "web" },
    domains_add: { hostname: "shop.example.com", to: "my-app" },
    domains_list: {},
    domains_status: { hostname: "shop.example.com" },
    domains_remove: { hostname: "shop.example.com" },
    expose: { sandbox: "brisk-otter", port: 3000 },
    ports_list: {},
    unexpose: { label: "my-app" },
    storage_buckets: {},
    storage_put: { bucket: "assets", key: "a.txt", content: "hello" },
    storage_ls: { bucket: "assets" },
    storage_get: { bucket: "assets", key: "a.txt" },
    storage_presign: { bucket: "assets", key: "a.txt" },
    storage_rm: { bucket: "assets", key: "a.txt" },
    publish: { path: "site", name: "tools-page" },
    pages_list: {},
    pages_login_url: { name: "tools-page" },
    pages_delete: { name: "tools-page" },
  }
  const named: Array<{ name: string }> = await Bun.file(join(import.meta.dir, "../../native/src/commands/mcp/tools.json")).json()
  expect([...Object.keys(machine), ...Object.keys(account)].sort()).toEqual(named.map((tool) => tool.name).sort())
  for (const [url, tools] of [[platform.url, machine], [cloud.url, account]] as const) {
    const requests = Object.entries(tools).map(([name, args]) => ({ method: "tools/call", params: { name, arguments: args } }))
    const { code, stdout, errors } = await talk(url, requests)
    expect(code).toBe(0)
    expect(stdout.endsWith("\n")).toBe(true)
    const frames = stdout.slice(0, -1).split("\n").map((line) => JSON.parse(line))
    expect(frames.map((frame) => frame.id)).toEqual(requests.map((_, id) => id))
    for (const frame of frames) expect(Object.keys(frame)).toEqual(["jsonrpc", "id", "result"])
    expect(stdout + errors).not.toContain(TOKEN)
  }
})
