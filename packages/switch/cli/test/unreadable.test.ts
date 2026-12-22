import { beforeEach, expect, test } from "bun:test"
import { useMachine } from "./support/machine"

const m = useMachine()

beforeEach(() => {
  m.write(`${m.env.XDG_CONFIG_HOME}/muse/auth.json`, "{not json")
})

test("status prints other providers and a muse unreadable line, exit 1", async () => {
  const result = await m.run("status")
  expect(result.code).toBe(1)
  expect(result.out).toContain("muse     unreadable:")
  expect(result.out).toContain("is not valid JSON")
  expect(result.out).toContain("claude")
  expect(result.out).toContain("codex")
  expect(result.out).toContain("opencode")
})

test("status --json carries an error entry for muse and entries for others, exit 1", async () => {
  const result = await m.run("status", "--json")
  expect(result.code).toBe(1)
  const rows = JSON.parse(result.out) as { provider: string; error?: string }[]
  expect(rows.find((row) => row.provider === "muse")?.error).toContain("is not valid JSON")
  expect(rows.some((row) => row.provider === "claude")).toBe(true)
  expect(rows.some((row) => row.provider === "codex")).toBe(true)
})

test("usage prints other providers and a muse unreadable line, exit 1", async () => {
  const result = await m.run("usage")
  expect(result.code).toBe(1)
  expect(result.out).toContain("muse: unreadable:")
  expect(result.out).toContain("claude")
  expect(result.out).toContain("codex")
})

test("usage --json carries an error in place of muse rows, exit 1", async () => {
  const result = await m.run("usage", "--json")
  expect(result.code).toBe(1)
  const data = JSON.parse(result.out) as Record<string, unknown>
  expect((data.muse as { error: string }).error).toContain("is not valid JSON")
  expect(Array.isArray(data.claude)).toBe(true)
})

test("refresh prints other providers and a muse unreadable line, exit 1", async () => {
  const result = await m.run("refresh")
  expect(result.code).toBe(1)
  expect(result.out).toContain("muse: unreadable:")
})

test("sync prints other providers and a muse unreadable line, exit 1", async () => {
  const result = await m.run("sync")
  expect(result.code).toBe(1)
  expect(result.out).toContain("muse     unreadable:")
  expect(result.out).toContain("claude")
  expect(result.out).toContain("codex")
})

test("muse clear prints the META_API_KEY note", async () => {
  m.write(`${m.env.XDG_CONFIG_HOME}/muse/auth.json`, { providers: { meta: { mechanism: "oauth", access_token: "fake-token", refresh_token: "fake-refresh", user_email: "a@acme.dev" } } })
  const result = await m.runWith({ META_API_KEY: "fake-env-key" }, "muse", "clear")
  expect(result.code).toBe(0)
  expect(result.all).toContain("META_API_KEY is set")
  expect(result.all).not.toContain("fake-env-key")
})

test("single-provider muse usage still fails loudly", async () => {
  const result = await m.run("muse", "usage")
  expect(result.code).toBe(2)
  expect(result.all).toContain("is not valid JSON")
})

test("a corrupt grok auth.json is an unreadable line beside the other providers, never a crash", async () => {
  m.write(`${m.env.GROK_HOME}/auth.json`, "{not json")
  const status = await m.run("status")
  expect(status.code).toBe(1)
  expect(status.out).toContain("grok     unreadable:")
  expect(status.out).toContain("claude")
  const usage = await m.run("usage", "--json")
  expect(usage.code).toBe(1)
  expect((JSON.parse(usage.out).grok as { error: string }).error).toContain("is not valid JSON")
})
