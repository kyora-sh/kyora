import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openrouterIds, openrouterPrices } from "./prices"
import { parseTime, usageReport, type UsageReport } from "./usage-report"

const dirs = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "KYORA_SWITCH_DIR", "GROK_HOME", "ANTIGRAVITY_GEMINI_DIR"] as const
const T = Date.parse("2026-12-03T06:00:00Z")
const H = 3_600_000
const SECRET = "SECRET-PROMPT-TEXT"
let root: string
let previous: Record<string, string | undefined>
let server: ReturnType<typeof Bun.serve> | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kyora-usage-test-"))
  previous = Object.fromEntries([...dirs, "KYORA_OPENROUTER_MODELS_URL"].map(key => [key, process.env[key]]))
  for (const key of dirs) process.env[key] = join(root, key.toLowerCase())
})
afterEach(async () => {
  server?.stop(true); server = undefined
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

async function put(path: string, lines: unknown[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, lines.map(line => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + "\n")
}

const claudeDir = () => join(process.env.CLAUDE_CONFIG_DIR!, "projects", "-work-repo")
function reply(session: string, id: string, at: number | null, usage: [number, number, number, number], extra: Record<string, unknown> = {}) {
  return {
    type: "assistant", ...(at === null ? {} : { timestamp: new Date(at).toISOString() }), sessionId: session, cwd: "/work/repo", requestId: `req-${id}`,
    message: { id, model: "claude-opus-5-5", content: [{ type: "text", text: SECRET }], usage: { input_tokens: usage[0], output_tokens: usage[1], cache_read_input_tokens: usage[2], cache_creation_input_tokens: usage[3] } },
    ...extra,
  }
}
const prompt = (session: string) => ({ type: "user", sessionId: session, cwd: "/work/repo", message: { role: "user", content: SECRET } })

async function claudeParentWithTwoSubagents() {
  await put(join(claudeDir(), "parent.jsonl"), [
    prompt("parent"),
    reply("parent", "p1", T - H, [100, 10, 1000, 50]),
    reply("parent", "p2", T + 1000, [200, 20, 2000, 0]),
    // one reply logged once per content block, each line with the whole reply's usage
    reply("parent", "p3", T + H + 5, [300, 30, 0, 70]),
    reply("parent", "p3", T + H + 5, [300, 30, 0, 70]),
  ])
  await put(join(claudeDir(), "parent", "subagents", "agent-a.jsonl"), [
    reply("parent", "a1", T + 2000, [10, 1, 100, 5], { isSidechain: true, agentId: "a" }),
  ])
  await put(join(claudeDir(), "parent", "subagents", "agent-b.jsonl"), [
    reply("parent", "b1", T + H + 10, [20, 2, 200, 0], { isSidechain: true, agentId: "b" }),
    // a copy of a parent reply: the parent's, counted once
    reply("parent", "p2", T + 1000, [200, 20, 2000, 0], { isSidechain: true, agentId: "b" }),
  ])
}

const window = (since = T, until = T + 10 * H) => ({ since, until, providers: ["claude", "codex", "grok", "muse", "agy", "opencode"] as const })
const parts = (report: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }) =>
  [report.input_tokens, report.output_tokens, report.cache_read_tokens, report.cache_write_tokens]

test("a parent with two subagents counts every reply once, the four kinds apart, only inside the window", async () => {
  await claudeParentWithTwoSubagents()
  const report = await usageReport(window())
  // p1 is before the window; p2, p3 (once), a1, b1; p2's copy in agent-b is not counted again
  expect(parts(report.totals)).toEqual([530, 53, 2300, 75])
  expect(report.totals.total_tokens).toBe(530 + 53 + 2300 + 75)
  expect(report.totals.replies).toBe(4)
  expect(report.sessions).toEqual({ main: 1, subagents: 2 })
  const main = report.by_session.find(session => session.kind === "main")!
  const subagents = report.by_session.filter(session => session.kind === "subagent")
  expect(subagents.every(session => session.parent === main.id)).toBe(true)
  expect(parts(main)).toEqual([500, 50, 2000, 70])
  expect(main.first_message_at).toBe(new Date(T + 1000).toISOString())
  expect(report.by_model).toEqual([expect.objectContaining({ model: "claude-opus-5-5", provider: "anthropic", harness: "claude", replies: 4, total_tokens: 2958 })])
  expect(report.by_hour.map(hour => [hour.hour, hour.total_tokens, hour.active_sessions])).toEqual([
    [new Date(T).toISOString(), 200 + 20 + 2000 + 10 + 1 + 100 + 5, 2],
    [new Date(T + H).toISOString(), 300 + 30 + 70 + 20 + 2 + 200, 2],
  ])
})

test("a session straddling the window's start or end counts only its replies inside it", async () => {
  await claudeParentWithTwoSubagents()
  const report = await usageReport(window(T - H, T + H))
  expect(report.totals.replies).toBe(3)
  expect(parts(report.totals)).toEqual([310, 31, 3100, 55])
  expect(report.sessions).toEqual({ main: 1, subagents: 1 })
})

test("a resumed session's copied replies stay with the session that logged them first", async () => {
  await claudeParentWithTwoSubagents()
  await put(join(claudeDir(), "resumed.jsonl"), [
    reply("parent", "p2", T + 1000, [200, 20, 2000, 0]),
    reply("resumed", "r1", T + 2 * H, [1, 1, 1, 1]),
  ])
  const report = await usageReport(window())
  expect(report.totals.replies).toBe(5)
  expect(report.totals.total_tokens).toBe(2958 + 4)
  expect(report.sessions).toEqual({ main: 2, subagents: 2 })
  const resumed = report.by_session.find(session => session.first_message_at === new Date(T + 2 * H).toISOString())!
  expect(resumed.total_tokens).toBe(4)
})

test("replies whose logs give no time are stated apart and in no total", async () => {
  await put(join(claudeDir(), "untimed.jsonl"), [reply("untimed", "u1", null, [5, 5, 5, 5]), reply("untimed", "u2", T + 10, [1, 0, 0, 0])])
  const report = await usageReport(window())
  expect(report.totals.total_tokens).toBe(1)
  expect(report.untimed).toEqual({ input_tokens: 5, output_tokens: 5, cache_read_tokens: 5, cache_write_tokens: 5, total_tokens: 20, replies: 1 })
  expect(report.notes.some(note => note.includes("no time"))).toBe(true)
})

const codexCounter = (at: number, input: number, output: number, cached: number) => ({
  type: "event_msg", timestamp: new Date(at).toISOString(),
  payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cache_write_input_tokens: 0, total_tokens: input + output } } },
})

test("a Codex cumulative counter counts as the deltas between its readings, each at its own time, with the turn's model", async () => {
  const id = "0199a000-0000-7000-8000-0000000000c1"
  await put(join(process.env.CODEX_HOME!, "sessions", "2026", "12", "03", `rollout-2026-12-03T05-00-00-${id}.jsonl`), [
    { type: "session_meta", timestamp: new Date(T - H).toISOString(), payload: { id, cwd: "/work/repo", source: "exec", model_provider: "openai" } },
    { type: "turn_context", timestamp: new Date(T - H).toISOString(), payload: { model: "gpt-6.2-sol", cwd: "/work/repo" } },
    codexCounter(T - H, 1000, 100, 400),
    { type: "response_item", timestamp: new Date(T).toISOString(), payload: { type: "message", content: [{ type: "output_text", text: SECRET }] } },
    codexCounter(T + 60_000, 3000, 150, 1400),
    codexCounter(T + 120_000, 3500, 170, 1900),
  ])
  const report = await usageReport(window())
  // input is net of the cached reads: 3500 - 1900 - (1000 - 400)
  expect(parts(report.totals)).toEqual([(3500 - 1900) - (1000 - 400), 70, 1500, 0])
  expect(report.by_model).toEqual([expect.objectContaining({ model: "gpt-6.2-sol", provider: "openai", harness: "codex", replies: 2 })])
  expect(report.sessions).toEqual({ main: 1, subagents: 0 })
})

test("a Codex subagent rollout is a subagent of the thread that spawned it", async () => {
  const parent = "0199a000-0000-7000-8000-0000000000d1"
  const child = "0199a000-0000-7000-8000-0000000000d2"
  const record = (thread: string, response: string, at: number, input: number) => ({
    type: "token_usage_record", timestamp: new Date(at).toISOString(),
    payload: { thread_id: thread, response_id: response, usage: { input_tokens: input, output_tokens: 1, cached_input_tokens: 0 } },
  })
  const dir = join(process.env.CODEX_HOME!, "sessions", "2026", "12", "03")
  await put(join(dir, `rollout-2026-12-03T06-00-00-${parent}.jsonl`), [
    { type: "session_meta", payload: { id: parent, source: "exec" } },
    { type: "turn_context", payload: { model: "gpt-6.2-sol" } },
    record(parent, "r1", T + 10, 10),
    // the child's record mirrored into the parent's log: the child's
    record(child, "r2", T + 20, 20),
  ])
  await put(join(dir, `rollout-2026-12-03T06-00-01-${child}.jsonl`), [
    { type: "session_meta", payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } } } },
    { type: "turn_context", payload: { model: "codex-auto-review" } },
    record(child, "r2", T + 20, 20),
  ])
  const report = await usageReport(window())
  expect(report.totals.total_tokens).toBe(11 + 21)
  expect(report.sessions).toEqual({ main: 1, subagents: 1 })
  const main = report.by_session.find(session => session.kind === "main")!
  expect(report.by_session.find(session => session.kind === "subagent")!.parent).toBe(main.id)
})

test("Grok, Muse, agy and OpenCode replies carry their model and session", async () => {
  await put(join(process.env.GROK_HOME!, "sessions", "%2Fwork%2Frepo", "g1", "usage.json"), [{
    sessionId: "g1", turns: [{ turnNumber: 1, endedAt: new Date(T + 10).toISOString(), inputTokens: 50, outputTokens: 5, cachedReadTokens: 20, cacheCreationTokens: 10, primaryModelId: "grok-5" }],
  }])
  const museLine = { id: "m1", record_type: "event", recorded_at: (T + 20) * 1000, payload_type: "runtime.session", payload: { kind: "run", event: { kind: "model_completed", model: "muse-wonder-1.0", usage: { input_tokens: 40, output_tokens: 4, cache_read_tokens: 10 } } } }
  await put(join(process.env.XDG_DATA_HOME!, "muse", "sessions", "2026", "12", "03", "muse-one", "session.jsonl"), [museLine])
  agyConversation("0b6f8f4e-1111-4c2a-9d3e-0000000000a1.db", T + 30, "gemini-4-neon")
  opencodeDatabase(T + 40)
  const report = await usageReport(window())
  const models = Object.fromEntries(report.by_model.map(model => [model.harness, [model.model, model.provider, model.total_tokens]]))
  expect(models).toEqual({
    grok: ["grok-5", "xai", 55],
    muse: ["muse-wonder-1.0", "meta", 44],
    agy: ["gemini-4-neon", "google", 33],
    opencode: ["claude-sonnet-5-5", "anthropic", 17],
  })
  expect(report.sessions).toEqual({ main: 3, subagents: 1 })
})

/** protobuf: a varint, or a length-delimited message or string */
function proto(field: number, value: number | Uint8Array | string): Uint8Array {
  const varint = (n: number) => { const out: number[] = []; do { out.push((n % 128) + (n >= 128 ? 128 : 0)); n = Math.floor(n / 128) } while (n > 0); return out }
  if (typeof value === "number") return new Uint8Array([...varint(field * 8), ...varint(value)])
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value
  return new Uint8Array([...varint(field * 8 + 2), ...varint(bytes.length), ...bytes])
}
const concat = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap(part => [...part]))

function agyConversation(name: string, at: number, model: string): void {
  const dir = join(process.env.ANTIGRAVITY_GEMINI_DIR!, "antigravity-cli", "conversations")
  mkdirSync(dir, { recursive: true })
  const usage = concat(proto(1, 7), proto(2, 20), proto(3, 3), proto(4, 0), proto(5, 10), proto(7, "msg-1"), proto(11, "resp-1"))
  const step = concat(proto(1, concat(proto(1, Math.floor(at / 1000)), proto(2, (at % 1000) * 1e6))), proto(9, usage))
  const generation = proto(1, concat(proto(4, usage), proto(19, model)))
  const db = new Database(join(dir, name), { create: true })
  try {
    db.exec("CREATE TABLE `steps` (`idx` integer, `metadata` blob, PRIMARY KEY (`idx`)); CREATE TABLE `gen_metadata` (`idx` integer, `data` blob, PRIMARY KEY (`idx`))")
    db.run("INSERT INTO steps VALUES (0, ?)", [step])
    db.run("INSERT INTO gen_metadata VALUES (0, ?)", [generation])
  } finally { db.close() }
}

function opencodeDatabase(at: number): void {
  const dir = join(process.env.XDG_DATA_HOME!, "opencode")
  mkdirSync(dir, { recursive: true })
  const db = new Database(join(dir, "opencode.db"), { create: true })
  try {
    db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, time_created INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session_v2(id), type TEXT, time_created INTEGER, data TEXT)`)
    db.run("INSERT INTO session_v2 VALUES ('ses-parent', NULL, ?), ('ses-child', 'ses-parent', ?)", [at, at])
    const data = JSON.stringify({ role: "assistant", providerID: "anthropic", modelID: "claude-sonnet-5-5", path: { cwd: "/work/repo" }, tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 1 } } })
    db.run("INSERT INTO session_message VALUES ('msg-o1', 'ses-child', 'assistant', ?, ?)", [at, data])
  } finally { db.close() }
}

function priceServer(): void {
  server = Bun.serve({
    port: 0,
    fetch: () => Response.json({
      data: [
        { id: "anthropic/claude-opus-5.5", canonical_slug: "anthropic/claude-opus-5.5-20261101", pricing: { prompt: "0.000005", completion: "0.000025", input_cache_read: "0.0000005", input_cache_write: "0.00000625" } },
        { id: "openai/gpt-6.2-sol", pricing: { prompt: "0.000002", completion: "0.00001" } },
      ],
    }),
  })
  process.env.KYORA_OPENROUTER_MODELS_URL = `http://127.0.0.1:${server.port}/api/v1/models`
}

test("prices come from OpenRouter's public list by exact id, and a model without one has a null cost and a note", async () => {
  priceServer()
  await claudeParentWithTwoSubagents()
  await put(join(claudeDir(), "other.jsonl"), [{ ...reply("other", "o1", T + 10, [1000, 0, 0, 0]), message: { id: "o1", model: "claude-mystery-9", usage: { input_tokens: 1000, output_tokens: 0 } } }])
  const prices = await openrouterPrices()
  const report = await usageReport({ ...window(), prices })
  const opus = report.by_model.find(model => model.model === "claude-opus-5-5")!
  expect(opus.price_usd_per_mtok).toEqual({ input: 5, output: 25, cache_read: 0.5, cache_write: 6.25, openrouter_id: "anthropic/claude-opus-5.5", source: "openrouter", checked_at: prices.checked_at })
  expect(opus.api_cost_usd).toBeCloseTo((530 * 5 + 53 * 25 + 2300 * 0.5 + 75 * 6.25) / 1e6, 9)
  const mystery = report.by_model.find(model => model.model === "claude-mystery-9")!
  expect(mystery.api_cost_usd).toBeNull()
  expect(mystery.price_usd_per_mtok).toBeNull()
  expect(report.totals.api_cost_usd).toBeCloseTo(opus.api_cost_usd!, 9)
  expect(report.totals.api_cost_complete).toBe(false)
  expect(report.notes.some(note => note.includes("claude-mystery-9"))).toBe(true)
  expect(report.by_hour.reduce((sum, hour) => sum + hour.api_cost_usd!, 0)).toBeCloseTo(opus.api_cost_usd!, 9)
})

test("a price missing for a kind the model used is no price, not zero", async () => {
  priceServer()
  const id = "0199a000-0000-7000-8000-0000000000e1"
  await put(join(process.env.CODEX_HOME!, "sessions", "2026", "12", "03", `rollout-2026-12-03T06-00-00-${id}.jsonl`), [
    { type: "session_meta", payload: { id } },
    { type: "turn_context", payload: { model: "gpt-6.2-sol" } },
    codexCounter(T + 10, 1000, 100, 400),
  ])
  const report = await usageReport({ ...window(), prices: await openrouterPrices() })
  expect(report.by_model[0]!.api_cost_usd).toBeNull()
  expect(report.totals.api_cost_usd).toBe(0)
})

test("OpenRouter ids: exact names, release dates and effort suffixes dropped, Claude's version dotted", () => {
  expect(openrouterIds("claude-opus-5-5", "anthropic")).toContain("anthropic/claude-opus-5.5")
  expect(openrouterIds("claude-sonnet-4-5-20250929", "anthropic")).toContain("anthropic/claude-sonnet-4.5")
  expect(openrouterIds("gemini-4-hydrogen-tiered-xhigh", "google")).toContain("google/gemini-4-hydrogen")
  expect(openrouterIds("gpt-6.2-sol", "openai")).toEqual(["openai/gpt-6.2-sol"])
  expect(openrouterIds("openai/gpt-6", "opencode")).toEqual(["openai/gpt-6"])
  expect(openrouterIds("some-model", "opencode-go")).toEqual([])
})

test("--project keeps only sessions run in that directory or below it", async () => {
  await claudeParentWithTwoSubagents()
  await put(join(process.env.CLAUDE_CONFIG_DIR!, "projects", "-elsewhere", "x.jsonl"), [{ ...reply("x", "x1", T + 10, [7, 0, 0, 0]), cwd: "/elsewhere" }])
  expect((await usageReport(window())).totals.total_tokens).toBe(2958 + 7)
  expect((await usageReport({ ...window(), project: "/work" })).totals.total_tokens).toBe(2958)
  expect((await usageReport({ ...window(), project: "/elsewhere" })).totals.total_tokens).toBe(7)
  expect((await usageReport({ ...window(), project: "/work/re" })).totals.total_tokens).toBe(0)
})

test("parseTime takes ISO 8601 with an offset, Z, local time, a date, or now, and refuses the rest", () => {
  expect(parseTime("2026-12-03T08:00:00+02:00")).toBe(Date.parse("2026-12-03T06:00:00Z"))
  expect(parseTime("2026-12-03T08:00+0200")).toBe(Date.parse("2026-12-03T06:00:00Z"))
  expect(parseTime("2026-12-03T06:00:00.5Z")).toBe(Date.parse("2026-12-03T06:00:00.500Z"))
  expect(parseTime("2026-12-03T08:00:00")).toBe(new Date(2026, 11, 3, 8).getTime())
  expect(parseTime("2026-12-03")).toBe(new Date(2026, 11, 3).getTime())
  expect(parseTime("now", 42)).toBe(42)
  for (const bad of ["yesterday", "2026-02-30T00:00:00Z", "2026-12-03T24:00:00Z", "2026-12-03T08:00:00+25:00", "1733212800", ""]) expect(() => parseTime(bad)).toThrow()
})

async function cli(...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "index.ts"), ...args], {
    env: { ...process.env, NODE_ENV: "test", KYORA_SWITCH_NO_KEYCHAIN: "1" }, stdout: "pipe", stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { out, err, code }
}

test("the JSON carries counts and opaque ids, never transcript text, paths or project names", async () => {
  await claudeParentWithTwoSubagents()
  const { out, code } = await cli("tokens", "--since", new Date(T).toISOString(), "--until", "now", "--json")
  expect(code).toBe(0)
  const report = JSON.parse(out) as UsageReport
  expect(report.totals.total_tokens).toBe(2958)
  for (const leak of [SECRET, "/work", "work-repo", ": \"parent", "agent-a", root, "req-", "\"p2\""]) expect(out).not.toContain(leak)
  expect(report.by_session.every(session => /^[0-9a-f]{16}$/.test(session.id))).toBe(true)
  expect(report.tool.name).toBe("kyora-switch")
})

test("the command refuses a time it cannot read, --until without --since, and window flags on other commands", async () => {
  expect((await cli("tokens", "--since", "yesterday")).code).not.toBe(0)
  expect((await cli("tokens", "--since", "2026-12-03T08:00:00+02:00", "--until", "2026-12-03T07:00:00+02:00")).err).toContain("later than")
  expect((await cli("tokens", "--until", "now")).err).toContain("need --since")
  expect((await cli("tokens", "--since", "2026-12-03", "--prices", "list")).err).toContain("openrouter")
  expect((await cli("status", "--since", "2026-12-03")).code).not.toBe(0)
  const claude = await cli("claude", "tokens", "--since", new Date(T).toISOString(), "--json")
  expect(claude.code).toBe(0)
  expect(JSON.parse(claude.out).harnesses).toEqual(["claude"])
})
