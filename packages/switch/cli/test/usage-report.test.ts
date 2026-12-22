import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, symlinkSync } from "node:fs"
import pkg from "../package.json"
import { useMachine, type Env } from "./support/machine"
import { agyConversation, agyGeneration, agyStep, claudeLog, codexLog, grokLog, grokTurn, iso, jsonl, museLog, museReply, openOpencodeDb, record as codexRecord } from "./support/tokens"
import { startVendor, type Answer, type Vendor } from "./support/vendor"

const m = useMachine()

/** the start of the ten-hour window most cases report on */
const T = Date.parse("2026-12-03T06:00:00Z")
const H = 3_600_000
const SECRET = "SECRET-PROMPT-TEXT"
const ALL = ["claude", "codex", "opencode", "muse", "grok", "agy"]

const window = (since = T, until = T + 10 * H) => ["tokens", "--since", iso(since), "--until", iso(until)]

/** what `tokens --since` prints as JSON, spelled as JSON.stringify would, with the time it was made taken out */
async function report(args: string[] = window(), env: Env = {}): Promise<any> {
  const run = await m.runWith(env, ...args, "--json")
  expect(run).toMatchObject({ code: 0, err: "" })
  const { generated_at, ...rest } = JSON.parse(run.out)
  expect(run.out).toBe(`${JSON.stringify(JSON.parse(run.out), null, 2)}\n`)
  expect(new Date(generated_at).toISOString()).toBe(generated_at)
  expect(Math.abs(Date.parse(generated_at) - Date.now())).toBeLessThan(60_000)
  return rest
}

type Usage = readonly [input: number, output: number, cacheRead: number, cacheWrite: number]
const parts = ([input, output, read, write]: Usage) => ({ input_tokens: input, output_tokens: output, cache_read_tokens: read, cache_write_tokens: write, total_tokens: input + output + read + write })
/** a session's id in a report: a hash that says nothing about it */
const opaque = (harness: string, id: string) => createHash("sha256").update(`${harness}\0${id}`).digest("hex").slice(0, 16)
const session = (harness: string, id: string, first: number, last: number, usage: Usage, parent?: string) => ({
  id: opaque(harness, id), harness, kind: parent ? "subagent" : "main", parent: parent ? opaque(harness, parent) : null, first_message_at: iso(first), last_message_at: iso(last), ...parts(usage),
})

function reply(sessionId: string, id: string, at: number | null, usage: Usage, extra: Record<string, unknown> = {}, model = "claude-opus-5-5") {
  return {
    type: "assistant", ...(at === null ? {} : { timestamp: iso(at) }), sessionId, cwd: "/work/repo", requestId: `req-${id}`,
    message: { id, model, content: [{ type: "text", text: SECRET }], usage: { input_tokens: usage[0], output_tokens: usage[1], cache_read_input_tokens: usage[2], cache_creation_input_tokens: usage[3] } },
    ...extra,
  }
}
const claude = (file: string, ...lines: unknown[]) => m.write(claudeLog(m, "-work-repo", file), jsonl(lines))

function claudeParentWithTwoSubagents(): void {
  claude("parent.jsonl",
    { type: "user", sessionId: "parent", cwd: "/work/repo", message: { role: "user", content: SECRET } },
    reply("parent", "p1", T - H, [100, 10, 1000, 50]),
    reply("parent", "p2", T + 1000, [200, 20, 2000, 0]),
    // one reply logged once per content block, each line with the whole reply's usage
    reply("parent", "p3", T + H + 5, [300, 30, 0, 70]),
    reply("parent", "p3", T + H + 5, [300, 30, 0, 70]))
  claude("parent/subagents/agent-a.jsonl", reply("parent", "a1", T + 2000, [10, 1, 100, 5], { isSidechain: true, agentId: "a" }))
  claude("parent/subagents/agent-b.jsonl",
    reply("parent", "b1", T + H + 10, [20, 2, 200, 0], { isSidechain: true, agentId: "b" }),
    // a copy of a parent reply: the parent's, counted once
    reply("parent", "p2", T + 1000, [200, 20, 2000, 0], { isSidechain: true, agentId: "b" }))
}

// what counts, and for which session

test("a parent with two subagents: every reply once, the four kinds apart, only inside the window", async () => {
  claudeParentWithTwoSubagents()
  const whole = await report()
  // p1 is before the window; p2, p3 (once), a1, b1; p2's copy in agent-b is not counted again
  expect(JSON.stringify(whole, null, 2)).toBe(JSON.stringify({
    tool: { name: "kyora-switch", version: pkg.version },
    window: { since: "2026-12-03T06:00:00.000Z", until: "2026-12-03T16:00:00.000Z" },
    harnesses: ALL,
    scope: "machine",
    sessions: { main: 1, subagents: 2 },
    totals: { ...parts([530, 53, 2300, 75]), replies: 4 },
    untimed: { ...parts([0, 0, 0, 0]), replies: 0 },
    by_model: [{ model: "claude-opus-5-5", provider: "anthropic", harness: "claude", replies: 4, ...parts([530, 53, 2300, 75]) }],
    by_hour: [
      { hour: "2026-12-03T06:00:00.000Z", ...parts([210, 21, 2100, 5]), active_sessions: 2 },
      { hour: "2026-12-03T07:00:00.000Z", ...parts([320, 32, 200, 70]), active_sessions: 2 },
    ],
    by_session: [
      session("claude", "parent", T + 1000, T + H + 5, [500, 50, 2000, 70]),
      session("claude", "parent:a", T + 2000, T + 2000, [10, 1, 100, 5], "parent"),
      session("claude", "parent:b", T + H + 10, T + H + 10, [20, 2, 200, 0], "parent"),
    ],
    files: { read: 3, cached: 0, unreadable: 0 },
    notes: [],
  }, null, 2))
  // one tool, and the logs from the cache the next time
  expect(await report(["claude", ...window()])).toEqual({ ...whole, harnesses: ["claude"], files: { read: 0, cached: 3, unreadable: 0 } })
})

test("the window starts at --since and ends before --until, and a session across an edge counts only its replies inside", async () => {
  claudeParentWithTwoSubagents()
  const wide = await report(window(T - H, T + H))
  expect(wide.totals).toEqual({ ...parts([310, 31, 3100, 55]), replies: 3 })
  expect(wide.sessions).toEqual({ main: 1, subagents: 1 })
  expect((await report(window(T - H, T - H + 1))).totals.replies).toBe(1)
  expect((await report(window(T - H + 1, T + 1000))).totals.replies).toBe(0)
  expect((await report(window(T - H + 1, T + 1001))).totals.replies).toBe(1)
})

test("a resumed session's copied replies stay with the session that logged them first", async () => {
  claudeParentWithTwoSubagents()
  claude("resumed.jsonl", reply("resumed", "p2", T + 1000, [200, 20, 2000, 0]), reply("resumed", "r1", T + 2 * H, [1, 1, 1, 1]))
  const { totals, sessions, by_session } = await report()
  expect(totals).toEqual({ ...parts([531, 54, 2301, 76]), replies: 5 })
  expect(sessions).toEqual({ main: 2, subagents: 2 })
  expect(by_session[0]).toEqual(session("claude", "parent", T + 1000, T + H + 5, [500, 50, 2000, 70]))
  expect(by_session[3]).toEqual(session("claude", "resumed", T + 2 * H, T + 2 * H, [1, 1, 1, 1]))
})

test("a reply no log gives a time is stated apart and in no total, and one a copy times is not", async () => {
  claude("untimed.jsonl", reply("untimed", "u1", null, [5, 5, 5, 5]), reply("untimed", "u2", T + 10, [1, 0, 0, 0]), reply("untimed", "u3", null, [2, 0, 0, 0]))
  claude("copy.jsonl", reply("copy", "u3", T + 20, [2, 0, 0, 0]))
  const { totals, untimed, by_session, files, notes } = await report()
  expect(totals).toEqual({ ...parts([3, 0, 0, 0]), replies: 2 })
  expect(untimed).toEqual({ ...parts([5, 5, 5, 5]), replies: 1 })
  expect(by_session).toEqual([session("claude", "untimed", T + 10, T + 10, [1, 0, 0, 0]), session("claude", "copy", T + 20, T + 20, [2, 0, 0, 0])])
  expect(files).toEqual({ read: 2, cached: 0, unreadable: 2 })
  expect(notes).toEqual([
    "1 replies (20 tokens) have no time in their logs: stated under untimed, in no total",
    "2 log lines or files could not be read whole (damaged, being written, or of an unknown layout): the totals may be short by them",
  ])
})

const PARENT = "0199a000-0000-7000-8000-0000000000d1"
const CHILD = "0199a000-0000-7000-8000-0000000000d2"
const rollout = (id: string, ...lines: unknown[]) => m.write(codexLog(m, "2026", "12", "03", `rollout-2026-12-03T05-00-00-${id}.jsonl`), jsonl(lines))
const codexCounter = (at: number, input: number, output: number, cached: number) => ({
  type: "event_msg", timestamp: iso(at),
  payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cache_write_input_tokens: 0, total_tokens: input + output } } },
})

test("a Codex cumulative counter counts as the deltas between its readings, each at its own time, with the turn's model", async () => {
  rollout(PARENT,
    { type: "session_meta", timestamp: iso(T - H), payload: { id: PARENT, cwd: "/work/repo", source: "exec", model_provider: "openai" } },
    { type: "turn_context", timestamp: iso(T - H), payload: { model: "gpt-6.2-sol", cwd: "/work/repo" } },
    codexCounter(T - H, 1000, 100, 400),
    { type: "response_item", timestamp: iso(T), payload: { type: "message", content: [{ type: "output_text", text: SECRET }] } },
    codexCounter(T + 60_000, 3000, 150, 1400),
    codexCounter(T + 120_000, 3500, 170, 1900))
  const { totals, by_model, by_session, sessions } = await report()
  // input is net of the cached reads: 3500 - 1900 - (1000 - 400)
  expect(totals).toEqual({ ...parts([1000, 70, 1500, 0]), replies: 2 })
  expect(by_model).toEqual([{ model: "gpt-6.2-sol", provider: "openai", harness: "codex", replies: 2, ...parts([1000, 70, 1500, 0]) }])
  expect(by_session).toEqual([session("codex", PARENT, T + 60_000, T + 120_000, [1000, 70, 1500, 0])])
  expect(sessions).toEqual({ main: 1, subagents: 0 })
})

test("a Codex subagent's rollout belongs to the thread that spawned it, and its records mirrored there are its own", async () => {
  rollout(PARENT,
    { type: "session_meta", payload: { id: PARENT, source: "exec" } }, { type: "turn_context", payload: { model: "gpt-6.2-sol" } },
    codexRecord(iso(T + 10), "r1", 10, 1, 0, PARENT), codexRecord(iso(T + 20), "r2", 20, 1, 0, CHILD))
  rollout(CHILD,
    { type: "session_meta", payload: { id: CHILD, source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } } } }, { type: "turn_context", payload: { model: "codex-auto-review" } },
    codexRecord(iso(T + 20), "r2", 20, 1, 0, CHILD))
  const { totals, sessions, by_model, by_session } = await report()
  expect(totals).toEqual({ ...parts([30, 2, 0, 0]), replies: 2 })
  expect(sessions).toEqual({ main: 1, subagents: 1 })
  expect(by_model.map((model: any) => [model.model, model.provider, model.total_tokens])).toEqual([["codex-auto-review", "openai", 21], ["gpt-6.2-sol", "openai", 11]])
  expect(by_session).toEqual([session("codex", PARENT, T + 10, T + 10, [10, 1, 0, 0]), session("codex", CHILD, T + 20, T + 20, [20, 1, 0, 0], PARENT)])
})

/** OpenCode's database with one reply per model, all in a subagent of ses-parent */
function opencode(at: number, ...models: [provider: string, model: string][]): void {
  const db = openOpencodeDb(m)
  try {
    db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, time_created INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session_v2(id), type TEXT, time_created INTEGER, data TEXT)`)
    db.run("INSERT INTO session_v2 VALUES ('ses-parent', NULL, ?), ('ses-child', 'ses-parent', ?)", [at, at])
    models.forEach(([providerID, modelID], index) => {
      const data = JSON.stringify({ role: "assistant", providerID, modelID, path: { cwd: "/work/repo" }, tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 1 } } })
      db.run("INSERT INTO session_message VALUES (?, 'ses-child', 'assistant', ?, ?)", [`msg-${index}`, at, data])
    })
  } finally {
    db.close()
  }
}

test("Grok, Muse, agy and OpenCode replies carry their model and session, every OpenCode provider counted", async () => {
  m.write(grokLog(m, "g1"), { sessionId: "g1", turns: [{ ...grokTurn(1, T + 10, { inputTokens: 50, outputTokens: 5, cachedReadTokens: 20, cacheCreationTokens: 10 }), primaryModelId: "grok-5" }] })
  m.write(museLog(m, "muse-one"), jsonl([museReply("m1", (T + 20) * 1000, { input_tokens: 40, output_tokens: 4, cache_read_tokens: 10 })]))
  const usage = { input: 20, output: 3, read: 10, id: "msg-1" }
  agyConversation(m, "0b6f8f4e-1111-4c2a-9d3e-0000000000a1.db", [agyStep(T + 30, usage)], { generations: [agyGeneration(usage, "gemini-4-neon")] })
  opencode(T + 40, ["anthropic", "claude-sonnet-5-5"])
  const { by_model, by_session, sessions } = await report()
  const row = (harness: string, model: string, provider: string, usage: Usage) => ({ model, provider, harness, replies: 1, ...parts(usage) })
  expect(by_model).toEqual([
    row("grok", "grok-5", "xai", [20, 5, 20, 10]), row("muse", "muse-wonder-1.0", "meta", [30, 4, 10, 0]), row("agy", "gemini-4-neon", "google", [20, 3, 10, 0]), row("opencode", "claude-sonnet-5-5", "anthropic", [10, 3, 3, 1]),
  ])
  expect(by_session).toEqual([
    session("grok", "g1", T + 10, T + 10, [20, 5, 20, 10]), session("muse", "muse-one", T + 20, T + 20, [30, 4, 10, 0]),
    session("agy", "0b6f8f4e-1111-4c2a-9d3e-0000000000a1", T + 30, T + 30, [20, 3, 10, 0]), session("opencode", "ses-child", T + 40, T + 40, [10, 3, 3, 1], "ses-parent"),
  ])
  expect(sessions).toEqual({ main: 3, subagents: 1 })
})

test("a model's provider is its family's, else the one its name or OpenCode says, else the harness's; a reply with neither model nor session is unknown", async () => {
  opencode(T, ["opencode-go", "glm-5"], ["opencode", "x-ai/Grok-5"], ["openrouter", "o4-mini"], ["openrouter", "chatgpt-5"], ["openrouter", "gemma-3"], ["openrouter", "Grok-5"], ["openrouter", "llama-5"], ["openrouter", "muse-2"])
  claude("bare.jsonl", { type: "assistant", timestamp: iso(T), message: { id: "bare", usage: { input_tokens: 1 } } })
  const { by_model, by_session } = await report()
  expect(Object.fromEntries(by_model.map((model: any) => [`${model.harness} ${model.model}`, model.provider]))).toEqual({
    "opencode glm-5": "opencode-go", "opencode x-ai/Grok-5": "x-ai", "opencode o4-mini": "openai", "opencode chatgpt-5": "openai", "opencode gemma-3": "google", "opencode Grok-5": "xai", "opencode llama-5": "meta", "opencode muse-2": "meta",
    "claude unknown": "anthropic",
  })
  expect(by_session.find((row: any) => row.harness === "claude")).toEqual(session("claude", "unknown", T, T, [1, 0, 0, 0]))
})

test("--project keeps the sessions run in that directory or below it, whatever links lead there, and says what it leaves out", async () => {
  mkdirSync(m.at("code", "app"), { recursive: true })
  symlinkSync(m.at("code"), m.at("link"))
  claude("app.jsonl", reply("app", "a", T, [1, 0, 0, 0], { cwd: m.at("link", "app") }))
  claude("sub.jsonl", reply("sub", "b", T, [10, 0, 0, 0], { cwd: m.at("code", "app", "gone") }))
  claude("beside.jsonl", reply("beside", "c", T, [100, 0, 0, 0], { cwd: m.at("code", "app2") }))
  claude("elsewhere.jsonl", reply("elsewhere", "d", T, [1000, 0, 0, 0]))
  claude("nowhere.jsonl", reply("nowhere", "e", T, [10_000, 0, 0, 0], { cwd: undefined }), reply("nowhere", "f", null, [1, 0, 0, 0], { cwd: undefined }))
  const used = async (project: string, cwd?: string) => {
    const run = await m.spawn([...window(), "--json", "--project", project], { cwd }).done
    const { scope, totals, untimed, notes } = JSON.parse(run.out)
    expect([scope, untimed.replies, notes.at(-1)]).toEqual(["project", 0, "scoped to one project directory: sessions whose logs record no working directory (agy, Muse, some OpenCode and Grok logs) are left out"])
    return totals.input_tokens
  }
  expect((await report()).totals.input_tokens).toBe(11_111)
  expect(await used(m.at("code", "app"))).toBe(11)
  expect(await used(m.at("link", "app"))).toBe(11)
  expect(await used("app/", m.at("code"))).toBe(11)
  expect(await used(".", m.at("code"))).toBe(111)
  expect(await used("/work")).toBe(1000)
  expect(await used("/work/re")).toBe(0)
  expect(await used("/")).toBe(1111)
})

// prices

const LIST = { data: [
  { id: "anthropic/claude-opus-5.5", canonical_slug: "anthropic/claude-opus-5.5-20261101", pricing: { prompt: "0.000005", completion: "0.000025", input_cache_read: "0.0000005", input_cache_write: "0.00000625" } },
  { id: "openai/gpt-6.2-sol", pricing: { prompt: "0.000002", completion: "0.00001" } },
] }

async function withPrices(answer: Answer, use: (vendor: Vendor) => Promise<void>): Promise<void> {
  const vendor = startVendor(answer)
  m.env.KYORA_OPENROUTER_MODELS_URL = `${vendor.url}/api/v1/models`
  try {
    await use(vendor)
  } finally {
    vendor.stop()
  }
}
const PRICED = [...window(), "--prices", "openrouter"]
const billion = (value: number) => Math.round(value * 1e9) / 1e9
const about = (checked: string) => [
  `prices: OpenRouter's public list at ${checked}, per million tokens; a model maps to an OpenRouter id by its name without a release date or effort suffix, under its provider's prefix, exact ids only`,
  "cache writes are priced at OpenRouter's input_cache_write; for Anthropic that is the 5-minute write, and Claude Code's 1-hour writes cost more",
]

test("prices come from OpenRouter's public list, asked for with nothing of this machine, and a model without one has a null cost and a note", async () => {
  claudeParentWithTwoSubagents()
  claude("other.jsonl", reply("other", "o1", T + 10, [1000, 0, 0, 0], {}, "claude-mystery-9"))
  await withPrices(() => Response.json(LIST), async (vendor) => {
    const { totals, prices, by_model, by_hour, by_session, notes } = await report(PRICED)
    const checked_at = prices.checked_at
    expect(new Date(checked_at).toISOString()).toBe(checked_at)
    expect(Math.abs(Date.parse(checked_at) - Date.now())).toBeLessThan(60_000)
    expect(prices).toEqual({ source: "openrouter", url: `${vendor.url}/api/v1/models`, checked_at })
    const cost = ([input, output, read, write]: Usage) => billion((input * 5 + output * 25 + read * 0.5 + write * 6.25) / 1e6)
    const spent = cost([530, 53, 2300, 75])
    expect(by_model).toEqual([
      { model: "claude-opus-5-5", provider: "anthropic", harness: "claude", replies: 4, ...parts([530, 53, 2300, 75]), price_usd_per_mtok: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25, openrouter_id: "anthropic/claude-opus-5.5", source: "openrouter", checked_at }, api_cost_usd: spent },
      { model: "claude-mystery-9", provider: "anthropic", harness: "claude", replies: 1, ...parts([1000, 0, 0, 0]), price_usd_per_mtok: null, api_cost_usd: null },
    ])
    expect(totals).toEqual({ ...parts([1530, 53, 2300, 75]), replies: 5, api_cost_usd: spent, api_cost_complete: false })
    expect(by_hour.map((hour: any) => hour.api_cost_usd)).toEqual([cost([210, 21, 2100, 5]), cost([320, 32, 200, 70])])
    expect(by_session.some((row: any) => "api_cost_usd" in row)).toBe(false)
    expect(notes).toEqual([...about(checked_at), "no public price for claude-mystery-9 (anthropic, claude): 1000 tokens have a null cost and are left out of every api_cost_usd"])

    expect(vendor.seen).toHaveLength(1)
    const { headers, ...request } = vendor.seen[0]!
    expect(request).toEqual({ method: "GET", path: "/api/v1/models", body: "" })
    expect(headers.accept).toBe("application/json")
    expect(Object.keys(headers).filter((name) => !["accept", "accept-encoding", "connection", "host", "user-agent"].includes(name))).toEqual([])
  })
})

test("a price missing for a kind the model used is no price, not zero, and an unused kind needs none", async () => {
  rollout(PARENT, { type: "session_meta", payload: { id: PARENT } }, { type: "turn_context", payload: { model: "gpt-6.2-sol" } }, codexCounter(T + 10, 1000, 100, 400))
  await withPrices(() => Response.json(LIST), async () => {
    const cached = await report(PRICED)
    expect(cached.by_model[0]).toMatchObject({ price_usd_per_mtok: { input: 2, output: 10, cache_read: null, cache_write: null }, api_cost_usd: null })
    expect(cached.totals).toMatchObject({ api_cost_usd: 0, api_cost_complete: false })
    rollout(PARENT, { type: "session_meta", payload: { id: PARENT } }, { type: "turn_context", payload: { model: "gpt-6.2-sol" } }, codexCounter(T + 10, 1000, 100, 0))
    expect((await report(PRICED)).totals).toMatchObject({ api_cost_usd: 0.003, api_cost_complete: true })
  })
})

test("a model's OpenRouter id is its name, then without its date, then without its effort, Claude's version dotted, under its provider's prefix", async () => {
  const names: [model: string, id: string | null][] = [
    ["claude-opus-5-5", "anthropic/claude-opus-5.5"],
    ["Claude-Sonnet-4-5-20250929", "anthropic/claude-sonnet-4.5"],
    ["claude-haiku-4-5-20251001", "anthropic/claude-haiku-4-5-20251001"],
    ["gemini-4-hydrogen-tiered-xhigh", "google/gemini-4-hydrogen"],
    ["gemini-4-neon-high", "google/gemini-4-neon-high"],
    ["gpt-6.2-sol", "openai/gpt-6.2-sol"],
    ["gpt-6-1", null],
    ["grok-5", "x-ai/grok-5"],
    ["llama-5", "meta-llama/llama-5"],
    ["mistral/Large-3", "mistral/large-3"],
    ["slugged/model-20261101", "slugged/model"],
    ["some-model", null],
  ]
  opencode(T, ...names.map(([model]) => ["opencode-go", model] as [string, string]))
  const listed = [...new Set(names.flatMap(([, id]) => id ?? []).filter((id) => id !== "slugged/model")), "anthropic/claude-haiku-4.5", "google/gemini-4-neon", "openai/gpt-6.1", "some-model"]
  const pricing = { prompt: "0.000001", completion: 0.000001, input_cache_read: "0.0000001", input_cache_write: "0" }
  await withPrices(() => Response.json({ data: [...listed.map((id) => ({ id, pricing })), { id: "slugged/model", canonical_slug: "Slugged/Model-20261101", pricing }, { id: "openai/no-pricing" }, { id: 5, pricing }] }), async () => {
    const { by_model } = await report(PRICED)
    expect(Object.fromEntries(by_model.map((model: any) => [model.model, model.price_usd_per_mtok?.openrouter_id ?? null]))).toEqual(Object.fromEntries(names))
    expect(by_model[0]).toMatchObject({ price_usd_per_mtok: { input: 1, output: 1, cache_read: 0.1, cache_write: 0 }, api_cost_usd: 0.0000133 })
  })
})

test("a price that is not a number of zero or more is none, and one far below a cent is still exact", async () => {
  opencode(T, ["x", "a/tiny"], ["x", "a/free"], ["x", "a/negative"], ["x", "a/text"])
  const price = (prompt: unknown) => ({ prompt, completion: "0", input_cache_read: "0", input_cache_write: "0" })
  await withPrices(() => Response.json({ data: [{ id: "a/tiny", pricing: price("0.00000001") }, { id: "a/free", pricing: price("0") }, { id: "a/negative", pricing: price("-1") }, { id: "a/text", pricing: price("free") }] }), async () => {
    const run = await m.run(...PRICED, "--json")
    const { by_model, totals } = JSON.parse(run.out)
    expect(Object.fromEntries(by_model.map((model: any) => [model.model, [model.price_usd_per_mtok.input, model.api_cost_usd]]))).toEqual({ "a/tiny": [0.01, 1e-7], "a/free": [0, 0], "a/negative": [null, null], "a/text": [null, null] })
    expect(run.out).toContain('"api_cost_usd": 1e-7')
    expect(totals).toMatchObject({ api_cost_usd: 1e-7, api_cost_complete: false })
  })
})

test("a price list that cannot be read fails the report", async () => {
  await withPrices(() => new Response("down", { status: 503 }), async (vendor) => {
    const failed = async () => {
      const run = await m.run(...PRICED)
      expect([run.code, run.out]).toEqual([2, ""])
      return run.err
    }
    expect(await failed()).toBe("[kyora-switch] could not read OpenRouter's model list: OpenRouter's model list answered 503\n")
    vendor.answer = () => Response.json({ models: [] })
    expect(await failed()).toBe("[kyora-switch] could not read OpenRouter's model list: OpenRouter's model list has no data array\n")
    vendor.answer = () => new Response("{not json")
    expect(await failed()).toStartWith("[kyora-switch] could not read OpenRouter's model list: ")
    m.env.KYORA_OPENROUTER_MODELS_URL = "http://127.0.0.1:1/nothing"
    expect(await failed()).toStartWith("[kyora-switch] could not read OpenRouter's model list: ")
  })
})

// times and arguments

test("--since and --until take ISO 8601 with an offset, Z, local time, a date, or now", async () => {
  const since = async (value: string, TZ = "UTC") => (await report(["claude", "tokens", "--since", value, "--until", "2027-01-01"], { TZ })).window.since
  const times: [value: string, at: string][] = [
    ["2026-12-03T08:00:00+02:00", "2026-12-03T06:00:00.000Z"],
    ["2026-12-03T08:00+0200", "2026-12-03T06:00:00.000Z"],
    ["2026-12-03T00:15:00-05:30", "2026-12-03T05:45:00.000Z"],
    ["2026-12-03T06:00:00.5Z", "2026-12-03T06:00:00.500Z"],
    ["2026-12-03t06:00:00.123987654z", "2026-12-03T06:00:00.123Z"],
    [" 2026-12-03 06:00Z ", "2026-12-03T06:00:00.000Z"],
    ["2024-02-29", "2024-02-29T00:00:00.000Z"],
  ]
  expect(await Promise.all(times.map(([value]) => since(value)))).toEqual(times.map(([, at]) => at))
  const local: [value: string, at: string][] = [
    ["2026-12-03T08:00:00", "2026-12-03T13:00:00.000Z"],
    ["2026-12-03", "2026-12-03T05:00:00.000Z"],
    ["2026-07-03", "2026-07-03T04:00:00.000Z"],
    // skipped when the clocks go forward, and there twice when they go back
    ["2026-03-08T02:30:00", "2026-03-08T07:30:00.000Z"],
    ["2026-11-01T01:30:00", "2026-11-01T05:30:00.000Z"],
  ]
  expect(await Promise.all(local.map(([value]) => since(value, "America/New_York")))).toEqual(local.map(([, at]) => at))

  const before = Date.now()
  for (const args of [[], ["--until", "now"], ["--until", "NOW"]]) {
    const until = Date.parse((await report(["claude", "tokens", "--since", "2026-12-03", ...args])).window.until)
    expect(until).toBeGreaterThanOrEqual(before)
    expect(until).toBeLessThanOrEqual(Date.now())
  }
})

test("a time it cannot read, and flags that do not fit together, are refused with exit 2", async () => {
  const unreadable = (value: string) => `"${value}" is not an ISO 8601 time (like 2026-12-03T08:00:00+02:00) or now`
  const cases: [args: string[], message: string][] = [
    ...["yesterday", "1733212800", "2026-12-3", "2026-12-03T08", "2026-12-03T08:00:00+2", "2026-12-03Z08:00", " "].map((value): [string[], string] => [["--since", value], unreadable(value)]),
    ...["2026-02-30T00:00:00Z", "2026-13-01", "2026-12-03T24:00:00Z", "2026-12-03T08:60", "2026-12-03T08:00:60Z", "0050-01-01"].map((value): [string[], string] => [["--since", value], `"${value}" names a time that does not exist`]),
    [["--since", "2026-12-03T08:00:00+25:00"], '"2026-12-03T08:00:00+25:00" has an offset that does not exist'],
    [["--since", "2026-12-03", "--until", "later"], unreadable("later")],
    [["--since", "2026-12-03T08:00:00+02:00", "--until", "2026-12-03T07:00:00+02:00"], "--until must be later than --since"],
    [["--since", "now"], "--until must be later than --since"],
    [["--until", "now"], "--until, --prices and --project need --since"],
    [["--prices", "openrouter"], "--until, --prices and --project need --since"],
    [["--project", "."], "--until, --prices and --project need --since"],
    [["--since", ""], "--until, --prices and --project need --since"],
    [["--since", "2026-12-03", "--prices", "list"], '--prices takes openrouter, not "list"'],
    [["--since", "2026-12-03", "--detailed"], "--detailed splits by stored account; a window (--since) reports per model, hour and session instead"],
  ]
  const runs = await Promise.all(cases.map(([args]) => m.run("tokens", ...args)))
  expect(runs.map((run, index) => [cases[index]![0], run.code, run.out, run.err])).toEqual(cases.map(([args, message]) => [args, 2, "", `[kyora-switch] ${message}\n`]))
  // flags of the account totals change nothing here
  expect((await report([...window(), "--local"])).totals.replies).toBe(0)
}, 30_000)

test("the window's flags are for tokens alone", async () => {
  for (const [args, option] of [[["status", "--since", "2026-12-03"], "--since"], [["claude", "list", "--until", "now"], "--until"], [["usage", "--prices", "openrouter"], "--prices"], [["codex", "clear", "--project", "."], "--project"]] as const) {
    expect(await m.run(...args)).toMatchObject({ code: 2, out: "", err: expect.stringContaining(`Unknown option '${option}'`) })
  }
})

// what is printed

test("the text form: the window, the totals, one line per model, then the notes", async () => {
  expect(await m.run(...window())).toMatchObject({ code: 0, out: "2026-12-03T06:00:00.000Z to 2026-12-03T16:00:00.000Z (this machine)\ntotal 0: input 0, output 0, cache read 0, cache write 0\nsessions: 0 main, 0 subagents\n\n", err: "" })
  claudeParentWithTwoSubagents()
  claude("long.jsonl", reply("long", "l1", T, [1_234_567, 0, 0, 0], {}, "a-model-whose-name-is-longer-than-its-column"))
  const head = ["2026-12-03T06:00:00.000Z to 2026-12-03T16:00:00.000Z (this machine)", "total 1,237,525: input 1,235,097, output 53, cache read 2,300, cache write 75", "sessions: 2 main, 2 subagents"]
  const models = ["claude   a-model-whose-name-is-longer-than-its-column         1,234,567", "claude   claude-opus-5-5                              2,958"]
  expect((await m.run(...window())).out).toBe([...head, "", ...models, ""].join("\n"))
  const project = await m.run(...window(), "--project", "/work")
  expect(project.out).toBe([head[0]!.replace("this machine", "one project"), ...head.slice(1), "", ...models, "", "scoped to one project directory: sessions whose logs record no working directory (agy, Muse, some OpenCode and Grok logs) are left out", ""].join("\n"))

  await withPrices(() => Response.json(LIST), async () => {
    const priced = (await m.run(...PRICED)).out.split("\n")
    expect(priced.slice(0, 7)).toEqual([...head, "API cost at OpenRouter prices: $0.01 (some models unpriced, see notes)", "", ...models])
    const checked = /list at (\S+),/.exec(priced[8]!)![1]!
    expect(priced.slice(7)).toEqual(["", ...about(checked), "no public price for a-model-whose-name-is-longer-than-its-column (anthropic, claude): 1234567 tokens have a null cost and are left out of every api_cost_usd", ""])
    // half a cent goes up
    claude("long.jsonl", reply("long", "l1", T + 20 * H, [25_000, 0, 0, 0]))
    expect((await m.run(...window(T + 20 * H, T + 21 * H), "--prices", "openrouter")).out).toContain("\nAPI cost at OpenRouter prices: $0.13\n")
  })
})

test("the JSON carries counts and opaque ids, never transcript text, paths or project names", async () => {
  claudeParentWithTwoSubagents()
  appendFileSync(claudeLog(m, "-work-repo", "parent.jsonl"), "{broken\n")
  const { out, code } = await m.run("tokens", "--since", iso(T), "--until", "now", "--json", "--project", "/work/repo")
  expect(code).toBe(0)
  const { totals, by_session } = JSON.parse(out)
  expect(totals.total_tokens).toBe(2958)
  expect(by_session.every((row: any) => /^[0-9a-f]{16}$/.test(row.id))).toBe(true)
  for (const leak of [SECRET, "/work", "work-repo", ': "parent', "agent-a", m.root, "req-", '"p2"']) expect(out).not.toContain(leak)
})
