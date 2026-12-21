import { expect, test } from "bun:test"
import { VmsClient } from "./api"
import { McpServer } from "./mcp"
import { kyoraTools, toolContext } from "./mcp-tools"
import { cli, platformEnv } from "./testing/fixtures"

const platformHint = "no capacity is available for that right now; `kyora vms regions` shows the room in each region; ask for less or retry later"
const vmdHint = "the host is out of capacity or restarting; retry in a minute"

for (const [code, hint, key = "kyora_test"] of [
  ["no_capacity", platformHint],
  ["capacity", platformHint],
  ["no_capacity", vmdHint, "kvms_test"],
  ["capacity", vmdHint, "kvms_test"],
  ["unschedulable", "the requested size exceeds available capacity, so waiting would not help; ask for less (--cpus, --memory, --disk)"],
  ["queue_limit", "you already have that many creates waiting for capacity; let them finish or stop some"],
  ["queue_full", "the queue for capacity is full; retry in a minute"],
  ["region_unavailable", "capacity is unavailable in that region; `kyora vms regions` lists the regions; --region global uses capacity in any region"],
]) {
  test(`${code} retains its capacity remedy and error fields with ${key}`, async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: code, message: "capacity unavailable" }, { status: 503 }) })
    try {
      const api = new VmsClient({ url: server.url.toString(), key, keySource: "test", urlSource: "test", credentials: "/dev/null" })
      await expect(api.list()).rejects.toMatchObject({ status: 503, code })
      await expect(api.list()).rejects.toThrow(hint)
    } finally {
      server.stop(true)
    }
  })
}

test("a name binding failure explains the 503 and when to retry on either server", async () => {
  const message = "could not bind the sandbox name"
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: "label_unavailable", message }, { status: 503, headers: { "retry-after": "5" } }) })
  try {
    for (const key of ["kyora_test", "kvms_test"]) {
      const api = new VmsClient({ url: server.url.toString(), key })
      await expect(api.create({})).rejects.toMatchObject({
        status: 503, code: "label_unavailable", retryAfterMs: 5_000,
        message: `create sandbox: ${message} (label_unavailable); retry after 5 s`,
      })
    }
  } finally {
    server.stop(true)
  }
})

test("a retryable 503 keeps the JSON and MCP messages while explaining the refusal on stderr", async () => {
  const body = { error: "label_unavailable", message: "could not bind the sandbox name", retryable: true }
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(body, { status: 503, headers: { "retry-after": "5" } }) })
  try {
    const env = platformEnv(server.url.toString())
    const diagnostic = `${body.message} (label_unavailable); retry after 5 s`
    const refused = await cli(["create", "--json"], { env })
    expect(refused.code).toBe(125)
    expect(refused.stdout).toBe("")
    expect(refused.stderr).toContain(`create sandbox: ${diagnostic}`)
    expect(refused.stderr).not.toContain("capacity")
    expect(refused.stderr).not.toContain("kyora vms regions")
    const report = await cli(["snapshot", "rm", "snap_a", "--json"], { env })
    expect(report.stderr).toContain(`delete snapshot snap_a: ${diagnostic}`)
    expect(report.stderr).not.toContain("capacity")
    expect(JSON.parse(report.stdout).failed).toEqual([{ id: "snap_a", error: `delete snapshot snap_a: ${body.message}; ${platformHint}` }])
    const pull = await cli(["pull", "sb_0123456789abcdef", "out", "--json"], { env: { ...env, KYORA_VMS_REATTACH_WINDOW_MS: "10" } })
    expect(pull.stderr).toContain(`download /work/out: ${diagnostic}; still failing after 10ms of retries`)
    expect(JSON.parse(pull.stdout).downloads).toEqual([{ path: "/work/out", error: `download /work/out: ${body.message}; ${platformHint}; still failing after 10ms of retries` }])
    const mcp = new McpServer({ tools: kyoraTools(), context: (signal) => toolContext(signal, env), secrets: () => [env.KYORA_TOKEN] })
    for (const [name, text] of [["vms_create", `create sandbox: ${body.message}; ${platformHint}`], ["projects_list", `projects: ${body.message}`]]) {
      const [frame] = await mcp.line(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }))
      expect(frame).toMatchObject({ result: { isError: true, content: [{ type: "text", text }] } })
    }
  } finally {
    server.stop(true)
  }
})

test("a final 503 includes the code without a retry delay", async () => {
  const body = { error: "network_unavailable", message: "network setup failed", retryable: false }
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(body, { status: 503, headers: { "retry-after": "5" } }) })
  try {
    const env = platformEnv(server.url.toString())
    const refused = await cli(["create"], { env })
    expect(refused.code).toBe(125)
    expect(refused.stdout).toBe("")
    expect(refused.stderr).toContain("create sandbox: network setup failed (network_unavailable)")
    expect(refused.stderr).not.toContain("retry after")
    const report = await cli(["snapshot", "rm", "snap_a", "--json"], { env })
    expect(JSON.parse(report.stdout).failed).toEqual([{ id: "snap_a", error: "delete snapshot snap_a: network setup failed" }])
    const context = await toolContext(new AbortController().signal, env)
    await expect(context.api.create({})).rejects.toMatchObject({ message: "create sandbox: network setup failed (network_unavailable)" })
  } finally {
    server.stop(true)
  }
})

for (const [body, expected] of [
  [{ error: "storage_capacity", message: "storage full" }, "storage full (storage_capacity)"],
  [{ error: "region_storage", message: "storage unavailable", retryAfterMs: 1_001 }, "storage unavailable (region_storage); retry after 2 s"],
  [{ error: "node_offline", retryAfterMs: 0 }, "node_offline"],
  [{ error: "node_offline", message: "machine disconnected (node_offline)" }, "machine disconnected (node_offline)"],
  [{ message: "service unavailable" }, "service unavailable (HTTP 503)"],
  [{}, "the server request failed (HTTP 503)"],
  [{ error: "vmd_update_required", message: "update needed", retryable: false, retryAfterMs: 1_000 }, "update needed (vmd_update_required); update the machine software, then retry"],
] as const) {
  test(`503 reports ${expected}`, async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(body, { status: 503 }) })
    try {
      const api = new VmsClient({ url: server.url.toString(), key: "kyora_test" })
      await expect(api.create({})).rejects.toMatchObject({ message: `create sandbox: ${expected}` })
    } finally {
      server.stop(true)
    }
  })
}

test("a refusal the server calls final (retryable: false) keeps its own advice, without the capacity hint", async () => {
  const message = "a lifetime of 36000 s is unavailable here (longest: 8h); choose a shorter --ttl"
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: "no_capacity", message, retryable: false }, { status: 503 }) })
  try {
    const api = new VmsClient({ url: server.url.toString(), key: "kyora_test", keySource: "test", urlSource: "test", credentials: "/dev/null" })
    const refused = await api.list().catch((error: Error) => error)
    expect(refused).toMatchObject({ status: 503, code: "no_capacity", retryable: false })
    expect((refused as Error).message).toEndWith(message)
    expect((refused as Error).message).not.toContain("retry later")
  } finally {
    server.stop(true)
  }
})
