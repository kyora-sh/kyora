import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { startFakeCloud, type FakeCloud } from "./support/fake-cloud"
import { TOKEN } from "./support/fake-vmd"
import { cliCommand, KYORA_ENTRY, platformEnv, tempDir, waitFor } from "./support/fixtures"

interface Frame { jsonrpc: string; id: number | string | null; result?: unknown }

let cloud: FakeCloud
let root: string

beforeAll(async () => {
  cloud = startFakeCloud()
  root = await tempDir("mcp")
})
afterAll(async () => {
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
