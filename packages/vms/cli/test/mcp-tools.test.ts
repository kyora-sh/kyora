import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { realpath, rm } from "node:fs/promises"
import { kyoraTools } from "../src/mcp-tools"
import { startFakeCloud, type FakeCloud } from "./support/fake-cloud"
import { startFakePlatform, TOKEN, type FakeVmd } from "./support/fake-vmd"
import { cliCommand, KYORA_ENTRY, platformEnv, tempDir, write } from "./support/fixtures"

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

test("the native kyora has the same tools, written the same", async () => {
  const tools = kyoraTools().map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }))
  const native = await Bun.file(new URL("../../native/src/commands/mcp/tools.json", import.meta.url)).text()
  expect(native).toBe(`${JSON.stringify(tools, null, 2)}\n`)
})

/** sends one request at a time, and returns all of stdout and stderr once the server has ended */
async function talk(url: string, requests: object[]) {
  const env = Object.entries(platformEnv(url)).filter(([, value]) => value !== undefined)
  const proc = Bun.spawn([...cliCommand(KYORA_ENTRY), "mcp"], { cwd: root, env: Object.fromEntries(env) as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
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
    const env = Object.entries(platformEnv(`http://127.0.0.1:${server.port}`)).filter(([, value]) => value !== undefined)
    const proc = Bun.spawn([...cliCommand(KYORA_ENTRY), "mcp"], { cwd: root, env: Object.fromEntries(env) as Record<string, string>, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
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
  expect([...Object.keys(machine), ...Object.keys(account)].sort()).toEqual(kyoraTools().map((tool) => tool.name).sort())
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
