import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { claudeConfig, liveCredentials, logIntoClaude } from "./support/claude"
import { ACCOUNT, authFile as grokAuth, logIntoGrok, session } from "./support/grok"
import { codexLive, logIntoCodex, putCodexSlot } from "./support/login"
import { useMachine, type ProviderId } from "./support/machine"
import { authFile as museAuth, logIntoMuse, meta as museLogin } from "./support/muse"
import {
  agyConversation, agyConversations, agyStep, cachePath, changeCache, claudeFixture, claudeLog, fixture, grokLog, grokTurn, historyPath, iso, jsonl, localTokens, museLog, museReply,
  opencodeData, openOpencodeDb, opencodeMessage, saved, switched, T, tokensJson, type Local,
} from "./support/tokens"

const m = useMachine()

const PROVIDERS: ProviderId[] = ["claude", "codex", "opencode", "muse", "grok", "agy"]
const NOTHING: Local = { since: null }
const tokens = async (provider: ProviderId) => JSON.parse((await m.run(provider, "tokens", "--local", "--json")).out).providers[provider] as ReturnType<typeof localTokens>

/** `<provider> tokens --local --json` prints exactly this */
async function counted(provider: ProviderId, expected: Local): Promise<void> {
  expect(await m.run(provider, "tokens", "--local", "--json")).toEqual({ code: 0, out: tokensJson({ [provider]: localTokens(provider, expected) }), err: "", all: expect.any(String) })
}

// Claude Code

test("Claude: a reply logged twice or in two files counts once, by the slot live at its time, and before the first switch by none", async () => {
  claudeFixture(m)
  m.write(claudeLog(m, "project", "subagents", "copied.jsonl"), fixture("claude.jsonl"))
  await counted("claude", { slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] })
})

const claudeReply = (id: string, at: number | undefined, usage: unknown, extra: object = {}) => ({
  type: "assistant", ...(at === undefined ? {} : { timestamp: iso(at) }), requestId: `req-${id}`, message: { id, model: "claude-sonnet", usage }, ...extra,
})

test("Claude: which lines are replies, and what of a line that is damaged, untimed or too long", async () => {
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 }
  m.write(claudeLog(m, "a", "deep", "er", "lines.jsonl"), jsonl([
    claudeReply("a", T + 1000, { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 30, cache_creation_input_tokens: 4 }),
    // a kind missing, or not a whole number that is zero or more, is zero
    claudeReply("b", T + 2000, { input_tokens: "7", output_tokens: 5, cache_read_input_tokens: -1, cache_creation_input_tokens: 1.5 }),
    // none of these is a reply with usage
    claudeReply("c", T, usage, { type: "user" }),
    claudeReply("d", T, undefined),
    { ...claudeReply("e", T, usage), message: { id: "e", model: "<synthetic>", usage } },
    '["not", "an", "object"]', '"text"', "null", "",
    // the same ids with no request, a line known by its uuid, and two lines known by nothing but their place
    { ...claudeReply("a", T + 3000, usage), requestId: undefined },
    { type: "assistant", timestamp: iso(T + 4000), uuid: "u1", message: { usage } },
    { type: "assistant", timestamp: iso(T + 4000), uuid: "u1", message: { usage } },
    { type: "assistant", timestamp: iso(T + 5000), message: { usage } },
    { type: "assistant", timestamp: iso(T + 5000), message: { usage } },
    // skipped: no time, cut off, and longer than 16 MiB
    claudeReply("f", undefined, usage),
    '{"type": "assist',
    claudeReply("g", T, usage, { pad: "x".repeat(16 * 1024 * 1024) }),
  ]) + JSON.stringify(claudeReply("last", T + 6000, usage)))
  m.write(claudeLog(m, "a", "notes.json"), jsonl([claudeReply("h", T, usage)]))
  symlinkSync(m.write("elsewhere.jsonl", jsonl([claudeReply("i", T, usage)])), claudeLog(m, "a", "link.jsonl"))
  await counted("claude", { unattributed: [1005, 210, 35, 9], skipped: 3, since: T + 1000 })
})

test("Claude: a log still being written counts what is complete, and the next run reads the rest", async () => {
  const path = claudeFixture(m)
  const text = fixture("claude.jsonl")
  const cut = text.trimEnd().lastIndexOf("\n") + 41
  writeFileSync(path, text.slice(0, cut))
  await counted("claude", { slots: { home: [0, 0, 0, 0], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] })
  appendFileSync(path, text.slice(cut))
  await counted("claude", { slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] })
})

test("Claude: a log appended while it is read is counted as it stood, not as partial, and in full by the next run", async () => {
  const line = (n: number) => jsonl([claudeReply(`${n}`, T + n, { input_tokens: 1, output_tokens: 1 }, { pad: "x".repeat(2000) })])
  let lines = 5000
  const path = m.write(claudeLog(m, "busy", "session.jsonl"), Array.from({ length: lines }, (_, n) => line(n)).join(""))
  const run = m.spawn(["claude", "tokens", "--json"])
  while (run.proc.exitCode === null) {
    appendFileSync(path, line(lines++))
    await Bun.sleep(0)
  }
  const during = JSON.parse((await run.done).out)
  expect(during.complete).toBe(true)
  expect(during.overall.total).toBeGreaterThanOrEqual(10_000)
  expect(during.overall.total).toBeLessThanOrEqual(lines * 2)
  await counted("claude", { unattributed: [lines, lines, 0, 0] })
})

const stats = (through: string, extra: object = {}) => JSON.stringify({
  version: 5, lastComputedDate: through, firstSessionDate: "2025-11-03T09:00:00.000Z", totalSessions: 3,
  modelUsage: {
    "claude-old": { inputTokens: 1000, outputTokens: 2000, cacheReadInputTokens: 3000, cacheCreationInputTokens: 4000, costUSD: 1, contextWindow: 0 },
    "claude-sonnet": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 1, cacheCreationInputTokens: 1 },
  },
  ...extra,
})

test("Claude Code's /stats: its cache, then every log line after the day it covers, beside kyora's one count per reply", async () => {
  claudeFixture(m)
  m.write(claudeLog(m, "project", "subagents", "agent-a.jsonl"), fixture("claude.jsonl"))
  const path = `${m.env.CLAUDE_CONFIG_DIR}/stats-cache.json`
  const usage: Local = { slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] }
  const firstUse = Date.parse("2025-11-03T09:00:00.000Z")
  m.write(path, stats("2025-12-31"))
  // each of the 2 files: 4 lines, one reply logged twice, every line counted
  await counted("claude", { ...usage, claudeCode: { counts: [1001 + 820, 2001 + 94, 3001 + 166, 4001 + 248], through: "2025-12-31", firstUse } })
  const notes = [
    "claude counts the logs Claude Code still keeps, from 2026-01-01. Claude Code deletes logs older than cleanupPeriodDays, so usage from 2025-11-03 until then is missing here.",
    "Claude Code's /stats says 11.3k (input 1.8k, output 2.1k, cache read 3.2k, cache write 4.2k): it counts a reply once per content block it logged, and keeps deleted days.",
  ]
  expect((await m.run("claude", "tokens")).out).toBe(["claude   504   input 310   output 37   cache read 63   cache write 94", "", ...notes, ""].join("\n"))
  expect((await m.run("claude", "tokens", "--detailed")).out).toEndWith(`\n\n  ${notes[0]}\n  ${notes[1]}\n`)
  // a day the cache already covers is not counted again
  m.write(path, stats("2026-01-01"))
  await counted("claude", { ...usage, claudeCode: { counts: [1001, 2001, 3001, 4001], through: "2026-01-01", firstUse } })
  m.write(path, stats("2026-01-01", { firstSessionDate: undefined }))
  await counted("claude", { ...usage, claudeCode: { counts: [1001, 2001, 3001, 4001], through: "2026-01-01", firstUse: null } })
})

test("Claude Code's stats cache is left out when it is not a regular file, does not parse, or holds what Claude Code never writes", async () => {
  claudeFixture(m)
  const path = `${m.env.CLAUDE_CONFIG_DIR}/stats-cache.json`
  const usage = (inputTokens: unknown) => stats("2025-12-31", { modelUsage: { claude: { inputTokens } } })
  const whole = m.write("elsewhere.json", stats("2025-12-31"))
  const cases: Record<string, () => unknown> = {
    link: () => symlinkSync(whole, path),
    directory: () => mkdirSync(path),
    ...(process.platform !== "win32" && { fifo: () => Bun.spawnSync(["mkfifo", path]) }),
    junk: () => m.write(path, "{"),
    "over 16 MiB": () => m.write(path, stats("2025-12-31").replace("{", `{"pad":"${"x".repeat(16 * 1024 * 1024)}",`)),
    "a fraction": () => m.write(path, usage(1.5)),
    "a negative": () => m.write(path, usage(-1)),
    "a string": () => m.write(path, usage("1")),
    "no such day": () => m.write(path, stats("2026-99-99")),
    "no day": () => m.write(path, stats("2025-12-31T00:00:00Z")),
    "no models": () => m.write(path, stats("2025-12-31", { modelUsage: {} })),
  }
  const expected = tokensJson({ claude: localTokens("claude", { slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] }) })
  for (const [name, make] of Object.entries(cases)) {
    rmSync(path, { recursive: true, force: true })
    make()
    expect([name, existsSync(path), await m.run("claude", "tokens", "--json")]).toEqual([name, true, { code: 0, out: expected, err: "", all: expected }])
  }
}, 15_000)

// OpenCode

test("OpenCode's storage counts Go and Zen only, reasoning as output", async () => {
  const message = JSON.parse(fixture("opencode.json"))
  m.write(opencodeMessage(m, "go.json"), message)
  m.write(opencodeMessage(m, "zen.json"), { ...message, id: "zen", providerID: "opencode", time: { created: T + 9000 } })
  m.write(opencodeMessage(m, "other.json"), { ...message, id: "other", providerID: "openai" })
  m.write(opencodeMessage(m, "user.json"), { ...message, id: "user", role: "user" })
  m.write(opencodeMessage(m, "empty.json"), { ...message, id: "empty", tokens: {} })
  await counted("opencode", { unattributed: [200, 24, 40, 60], since: T + 2000 })
  m.write(opencodeMessage(m, "broken.json"), "{broken")
  m.write(opencodeMessage(m, "untimed.json"), { ...message, id: "untimed", time: undefined })
  await counted("opencode", { unattributed: [200, 24, 40, 60], since: T + 2000, skipped: 2 })
})

test("OpenCode's database replaces the storage it was migrated from, is read with its WAL, and is never written", async () => {
  const message = fixture("opencode.json")
  m.write(opencodeMessage(m, "go.json"), message)
  const db = openOpencodeDb(m)
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT)")
    const insert = db.query("INSERT INTO message VALUES (?, ?, ?)")
    insert.run("msg-go", T + 2000, message)
    await counted("opencode", { unattributed: [100, 12, 20, 30], since: T + 2000 })
    changeCache(m, "UPDATE events SET input = 101")
    await counted("opencode", { unattributed: [101, 12, 20, 30], since: T + 2000 })
    insert.run("msg-second", T + 4000, message)
    await counted("opencode", { unattributed: [200, 24, 40, 60], since: T + 2000 })
    insert.run("msg-junk", T + 5000, "{broken")
    await counted("opencode", { unattributed: [200, 24, 40, 60], since: T + 2000, skipped: 1 })
    expect(db.query("SELECT count(*) AS n FROM message").get()).toEqual({ n: 3 })
  } finally {
    db.close()
  }
})

test("an OpenCode database of an unknown layout is partial, on every run, and its old storage is not counted instead", async () => {
  m.write(opencodeMessage(m, "go.json"), fixture("opencode.json"))
  const db = openOpencodeDb(m)
  db.exec("CREATE TABLE unknown_messages (id TEXT)")
  db.close()
  for (let run = 0; run < 2; run++) await counted("opencode", { ...NOTHING, skipped: 1 })
})

test("OpenCode's current schema: messages under session_v2, forks counted from their creation, unmigrated V1 messages kept", async () => {
  const message = JSON.parse(fixture("opencode.json"))
  // a V2 assistant message: no id or role in the data (they are columns), the model's provider nested
  const { id: _id, role: _role, providerID: _provider, time: _time, ...rest } = message
  const v2 = (provider: string, created: number) => JSON.stringify({ ...rest, agent: "build", model: { providerID: provider, id: "glm-5", variant: "default" }, content: [], time: { created, completed: created + 5 } })
  const db = openOpencodeDb(m)
  try {
    db.exec(fixture("opencode-schema.sql"))
    db.exec("INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/', 0, 0, '[]')")
    const session = db.query("INSERT INTO session_v2 (id, project_id, fork_session_id, fork_boundary, slug, directory, version, time_created, time_updated) VALUES (?, 'global', ?, ?, ?, '/work', '2', ?, ?)")
    session.run("ses_parent", null, null, "parent", T, T)
    // forked after the parent's first answer: its copy keeps that answer's seq and time
    session.run("ses_fork", "ses_parent", JSON.stringify({ type: "after", messageID: "msg_parent_1" }), "fork", T + 3000, T + 3000)
    const insert = db.query("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    insert.run("msg_parent_0", "ses_parent", "user", 0, T + 1000, T + 1000, JSON.stringify({ text: "hi", time: { created: T + 1000 } }))
    insert.run("msg_parent_1", "ses_parent", "assistant", 1, T + 2000, T + 2005, v2("opencode-go", T + 2000))
    insert.run("evt_fork_0", "ses_fork", "user", 0, T + 1000, T + 1000, JSON.stringify({ text: "hi", time: { created: T + 1000 } }))
    insert.run("evt_fork_1", "ses_fork", "assistant", 1, T + 2000, T + 2005, v2("opencode-go", T + 2000))
    insert.run("msg_fork_2", "ses_fork", "assistant", 2, T + 4000, T + 4005, v2("opencode", T + 4000))
    // V1: the parent's session was migrated (its V1 rows stay behind), another one not yet
    const v1 = db.query("INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', ?, '/work', 'old', '1', ?, ?)")
    v1.run("ses_parent", "parent", T, T)
    v1.run("ses_v1_only", "old", T, T)
    const legacy = db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)")
    legacy.run("msg_parent_1", "ses_parent", T + 2000, T + 2005, JSON.stringify({ ...message, id: undefined }))
    legacy.run("msg_v1_only", "ses_v1_only", T + 500, T + 505, JSON.stringify({ ...message, id: undefined, providerID: "opencode", time: { created: T + 500 } }))
  } finally {
    db.close()
  }
  // the parent's answer, the fork's own one and the unmigrated V1 one; not the fork's copy, not the migrated V1 row
  await counted("opencode", { unattributed: [300, 36, 60, 90], since: T + 500 })
})

// Muse

test("Muse: finished model calls count, by slot, with cached reads and writes out of the input, and nothing else in its sessions does", async () => {
  saved(m, "muse", "work")
  saved(m, "muse", "home", 2)
  switched(m, "muse", "work", T + 1000)
  switched(m, "muse", "home", T + 4000, 2)
  const micros = (at: number) => at * 1000
  const work = museReply("muse-work", micros(T + 2000), { input_tokens: 100, output_tokens: 15, cached_tokens: 20, cache_read_tokens: 20, cache_write_tokens: 30, reasoning_tokens: 5 })
  m.write(museLog(m, "session-one"), `${jsonl([
    museReply("muse-before", micros(T), { input_tokens: 10, output_tokens: 2, cached_tokens: 3, cache_read_tokens: 3, cache_write_tokens: 1, reasoning_tokens: 1 }),
    work,
    { id: "status-1", record_type: "event", recorded_at: micros(T + 2100), payload_type: "runtime.session", payload: { kind: "run", event: { kind: "run_started" } } },
    { id: "omit-1", record_type: "omitted_record", recorded_at: micros(T + 2200) },
    museReply("muse-bad", micros(T + 2300), { input_tokens: "bad", output_tokens: 10 }),
    museReply("muse-none", micros(T + 2400), {}),
    "{broken",
  ])}`)
  // a copy of the reply, one whose time is in milliseconds and whose cached reads have their older name, and one timed in text
  m.write(museLog(m, "session-two"), jsonl([
    work,
    museReply("muse-home", T + 5000, { input_tokens: 200, output_tokens: 20, cached_tokens: 40, cache_write_tokens: 60, reasoning_tokens: 4 }),
    museReply("muse-iso", iso(T + 6000), { output_tokens: 7 }),
  ]))
  m.write(museLog(m, "session-one", "other.jsonl"), jsonl([museReply("muse-ignored", micros(T + 2000), { input_tokens: 9999, output_tokens: 9999 })]))
  await counted("muse", { slots: { home: [100, 27, 40, 60], work: [50, 15, 20, 30] }, unattributed: [6, 2, 3, 1], skipped: 3 })
})

test("Muse: a malformed count it does not use, reasoning or the older name of cached reads, does not drop the reply", async () => {
  m.write(museLog(m, "session-one"), jsonl([
    museReply("muse-reasoning", (T + 2000) * 1000, { input_tokens: 100, output_tokens: 15, cached_tokens: 20, cache_read_tokens: 20, cache_write_tokens: 30, reasoning_tokens: "bad" }),
    museReply("muse-cached", (T + 2000) * 1000, { input_tokens: 10, output_tokens: 2, cached_tokens: "bad", cache_read_tokens: 3, cache_write_tokens: 1, reasoning_tokens: 1 }),
  ]))
  await counted("muse", { unattributed: [56, 17, 23, 31], since: T + 2000 })
})

// Grok Build

test("Grok Build: each turn of a usage.json counts once, forks included, by slot, and a subagent's own file not at all", async () => {
  saved(m, "grok", "work")
  saved(m, "grok", "home", 2)
  switched(m, "grok", "work", T + 1000)
  switched(m, "grok", "home", T + 4000, 2)
  const before = grokTurn(1, T, { inputTokens: 10, outputTokens: 2, cachedReadTokens: 3, cacheCreationTokens: 1, reasoningTokens: 1 })
  const work = grokTurn(2, T + 2000, { inputTokens: 100, outputTokens: 15, cachedReadTokens: 20, cacheCreationTokens: 30, reasoningTokens: 5 })
  const other = { turns: [grokTurn(1, T + 2000, { inputTokens: 9999, outputTokens: 9999 })] }
  m.write(grokLog(m, "s1"), { sessionId: "s1", session: { inputTokens: 110 }, turns: [before, work, grokTurn(3, T + 2100, { inputTokens: "bad", outputTokens: 1 }), { turnNumber: 4 }] })
  m.write(grokLog(m, "s1", "summary.json"), { session_kind: "fork" })
  m.write(grokLog(m, "s2"), { sessionId: "s2", turns: [before, work, grokTurn(3, T + 5000, { inputTokens: 200, outputTokens: 20, cachedReadTokens: 40, cacheCreationTokens: 60 })] })
  m.write(grokLog(m, "sub"), { sessionId: "sub", ...other })
  m.write(grokLog(m, "sub", "summary.json"), { session_kind: "subagent" })
  m.write(grokLog(m, "s3", "plan.json"), other)
  m.write(grokLog(m, "s4"), "{broken")
  m.write(grokLog(m, "s5"), { sessionId: "s5" })
  await counted("grok", { slots: { home: [100, 20, 40, 60], work: [50, 15, 20, 30] }, unattributed: [6, 2, 3, 1], skipped: 4 })
})

// Antigravity

const conversation = (n: number) => `0b6f8f4e-1111-4c2a-9d3e-00000000000${n}.db`

test("agy: each reply in its conversation databases counts once, forks included, by slot; unreadable steps are skipped and nothing is written there", async () => {
  saved(m, "agy", "work")
  saved(m, "agy", "home", 2)
  switched(m, "agy", "work", T + 1000)
  switched(m, "agy", "home", T + 4000, 2)
  const before = agyStep(T, { input: 10, output: 2, read: 3, id: "bot-1" })
  const work = agyStep(T + 2000, { input: 100, output: 15, read: 20, write: 30, id: "bot-2" })
  // a reply with no ids at all, copied into the fork along with the rest
  const anonymous = agyStep(T + 2500, { input: 7, output: 1 })
  agyConversation(m, conversation(1), [agyStep(T - 10), before, work, anonymous, null, new Uint8Array([0xff]), new Uint8Array(16 * 1024 * 1024 + 1)], { wal: true })
  agyConversation(m, conversation(2), [before, work, anonymous, agyStep(T + 5000, { input: 200, output: 20, read: 40, write: 60 })])
  agyConversation(m, "conversation_summaries.db", [agyStep(T + 2000, { input: 9999, output: 9999, id: "bot-x" })])
  const files = [conversation(1), conversation(2), "conversation_summaries.db"]
  expect(readdirSync(agyConversations(m)).sort()).toEqual(files)

  const usage = { slots: { home: [200, 20, 40, 60], work: [107, 16, 20, 30] }, unattributed: [10, 2, 3, 0], skipped: 2 } satisfies Local
  await counted("agy", usage)
  expect(readdirSync(agyConversations(m)).sort()).toEqual(files)
  changeCache(m, "UPDATE events SET input = input + 1 WHERE key = 'agy:bot-1'")
  await counted("agy", { ...usage, unattributed: [11, 2, 3, 0] })
})

test("agy: a conversation of an unknown layout, or that is no database, is partial, and its folder's name can hold any character", async () => {
  m.env.ANTIGRAVITY_GEMINI_DIR = m.at("odd %41?#dir")
  agyConversation(m, conversation(1), [agyStep(T, { input: 10, output: 2, id: "bot-1" })])
  await counted("agy", { unattributed: [10, 2, 0, 0] })
  m.write(agyConversations(m, conversation(2)), "not a database\n".repeat(100))
  const db = new Database(agyConversations(m, conversation(3)), { create: true })
  db.exec("CREATE TABLE steps (idx integer)")
  db.close()
  await counted("agy", { unattributed: [10, 2, 0, 0], skipped: 2 })
})

test("agy: a conversation a running agy has open is read with what is still only in its WAL", async () => {
  const path = agyConversation(m, conversation(3), [agyStep(T, { input: 10, output: 2, id: "bot-1" })], { wal: true })
  const writer = new Database(path)
  try {
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0")
    writer.run("INSERT INTO steps (idx, metadata) VALUES (?, ?)", [1, agyStep(T + 1000, { input: 5, output: 1, id: "bot-2" })])
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0)
    await counted("agy", { unattributed: [15, 3, 0, 0] })
  } finally {
    writer.close()
  }
})

test("agy: a conversation written while it is read is partial, and whole again on the next run", async () => {
  const path = agyConversation(m, conversation(4), [agyStep(T, { input: 10, output: 2, id: "bot-1" })])
  // the last step is a query that takes a while, so the change below lands between the first step and the last
  const db = new Database(path)
  db.exec("ALTER TABLE steps RENAME TO replies")
  db.exec("CREATE VIEW steps AS SELECT idx, metadata FROM replies UNION ALL SELECT 9, (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000000) SELECT nullif(max(i), 4000000) FROM n)")
  db.close()
  const during = async (change: () => void) => {
    rmSync(cachePath(m), { force: true })
    const run = m.spawn(["agy", "tokens", "--json"])
    while (!existsSync(`${cachePath(m)}-journal`)) await Bun.sleep(1)
    await Bun.sleep(120)
    expect(run.proc.exitCode).toBeNull()
    change()
    return (await run.done).out
  }
  const usage: Local = { unattributed: [10, 2, 0, 0] }
  const partial = tokensJson({ agy: localTokens("agy", { ...usage, skipped: 1 }) })
  expect(await during(() => utimesSync(path, new Date(), new Date(T)))).toBe(partial)
  await counted("agy", usage)
  expect(await during(() => writeFileSync(`${path}-wal`, ""))).toBe(partial)
  await counted("agy", usage)
}, 30_000)

// every tool

test("a record or file over 16 MiB is skipped whole", async () => {
  const pad = "x".repeat(16 * 1024 * 1024)
  const message = JSON.parse(fixture("opencode.json"))
  m.write(opencodeMessage(m, "large.json"), { ...message, pad })
  m.write(grokLog(m, "large"), { turns: [grokTurn(1, T, { inputTokens: 1 })], pad })
  m.write(museLog(m, "large"), jsonl([{ ...museReply("m1", T, { input_tokens: 1 }), pad }, museReply("m2", T, { input_tokens: 1 })]))
  await counted("opencode", { ...NOTHING, skipped: 1 })
  await counted("grok", { ...NOTHING, skipped: 1 })
  await counted("muse", { unattributed: [1, 0, 0, 0], skipped: 1 })
  const db = openOpencodeDb(m)
  db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT)")
  db.query("INSERT INTO message VALUES ('large', ?, ?), ('small', ?, ?)").run(T, JSON.stringify({ ...message, pad }), T, JSON.stringify(message))
  db.close()
  await counted("opencode", { unattributed: [100, 12, 20, 30], since: T + 2000, skipped: 1 })
})

test("each tool's logs are found in its own folder, by its variable or in the home directory without it", async () => {
  m.write(claudeLog(m, "p", "s.jsonl"), jsonl([claudeReply("a", T, { input_tokens: 1 })]))
  m.write(`${m.env.CODEX_HOME}/sessions/rollout.jsonl`, fixture("codex.jsonl"))
  m.write(opencodeMessage(m, "go.json"), fixture("opencode.json"))
  m.write(museLog(m, "one"), jsonl([museReply("m1", T, { input_tokens: 1 })]))
  m.write(grokLog(m, "one"), { turns: [grokTurn(1, T, { inputTokens: 1 })] })
  agyConversation(m, conversation(1), [agyStep(T, { input: 1, output: 0 })])
  const one: Local = { unattributed: [1, 0, 0, 0] }
  const expected = tokensJson({
    claude: localTokens("claude", one), codex: localTokens("codex", { unattributed: [247, 32, 63, 0] }), opencode: localTokens("opencode", { unattributed: [100, 12, 20, 30], since: T + 2000 }),
    muse: localTokens("muse", one), grok: localTokens("grok", one), agy: localTokens("agy", one),
  })
  expect((await m.run("tokens", "--local", "--json")).out).toBe(expected)
  // the machine's variables name what are the defaults
  const names = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "GROK_HOME", "ANTIGRAVITY_GEMINI_DIR", "KYORA_SWITCH_DIR"]
  expect((await m.runWith(Object.fromEntries(names.map((name) => [name, undefined])), "tokens", "--local", "--json")).out).toBe(expected)
  const empty = tokensJson(Object.fromEntries(PROVIDERS.map((provider) => [provider, localTokens(provider, NOTHING)])))
  expect((await m.runWith(Object.fromEntries(names.map((name) => [name, m.at("elsewhere", name)])), "tokens", "--local", "--json")).out).toBe(empty)
})

test("--local and --detailed are for tokens alone: elsewhere they fail before anything changes", async () => {
  const login = m.write(`${m.env.CODEX_HOME}/auth.json`, { tokens: { access_token: "fixture", account_id: "a" } })
  saved(m, "codex", "work")
  for (const args of [["codex", "clear", "--local"], ["codex", "load", "work", "--local"], ["codex", "save", "new", "--detailed"], ["status", "--detailed"], ["usage", "--local"]]) {
    const run = await m.run(...args)
    expect([args, run.code, run.out, run.err]).toEqual([args, 2, "", expect.stringContaining(`Unknown option '${args.at(-1)}'`)])
  }
  expect(m.json(login)).toEqual({ tokens: { access_token: "fixture", account_id: "a" } })
  expect(readdirSync(m.slot("codex"))).toEqual(["work"])
})

// what is printed

const NO_TOKENS = ["codex        0   input 0     output 0    cache read 0    cache write 0", "opencode     0   input 0     output 0    cache read 0    cache write 0", "muse         0   input 0     output 0    cache read 0    cache write 0", "grok         0   input 0     output 0    cache read 0    cache write 0", "agy          0   input 0     output 0    cache read 0    cache write 0"]

test("the default view: the grand total, then one line per tool, in shared columns; one tool alone has no separate total", async () => {
  claudeFixture(m)
  expect(await m.run("tokens", "--local")).toMatchObject({
    code: 0,
    out: [
      "total      504   input 310   output 37   cache read 63   cache write 94",
      "claude     504   input 310   output 37   cache read 63   cache write 94",
      ...NO_TOKENS,
      "",
      "claude counts the logs Claude Code still keeps, from 2026-01-01.",
      "",
    ].join("\n"),
    err: "",
  })
  expect((await m.run("claude", "tokens", "--local")).out).toBe("claude   504   input 310   output 37   cache read 63   cache write 94\n\nclaude counts the logs Claude Code still keeps, from 2026-01-01.\n")
  expect((await m.run("muse", "tokens")).out).toBe("muse   0   input 0   output 0   cache read 0   cache write 0\n")
  appendFileSync(claudeLog(m, "project", "session.jsonl"), "{broken\n")
  const lines = (await m.run("tokens", "--local")).out.split("\n")
  expect(lines.slice(0, 3)).toEqual([
    "total      504   input 310   output 37   cache read 63   cache write 94   (partial)",
    "claude     504   input 310   output 37   cache read 63   cache write 94   (partial)",
    NO_TOKENS[0]!,
  ])
})

test("--detailed: a card per tool with compact totals, bars largest first, and the split by account once a switch attributed anything", async () => {
  claudeFixture(m)
  m.write(museLog(m, "one"), jsonl([museReply("m1", T * 1000, { input_tokens: 5 }), "{broken"]))
  const claude = [
    "Claude      504 tokens   this Mac · all time",
    "  input        310  ████████████████████████",
    "  cache write   94  ███████",
    "  cache read    63  ████",
    "  output        37  ██",
    "",
    "  by account",
    "  home        320  ████████████████████████",
    "  work        165  ████████████",
    "  earlier      19  █",
    "",
    "  claude counts the logs Claude Code still keeps, from 2026-01-01.",
  ]
  expect(await m.run("tokens", "--local", "--detailed")).toMatchObject({
    code: 0,
    out: [
      ...claude,
      "",
      "Codex       0 tokens   this Mac · all time",
      "",
      "OpenCode    0 tokens   this Mac · all time",
      "",
      "Muse        5 tokens   this Mac · all time · partial",
      "  input        5  ████████████████████████",
      "",
      "Grok Build  0 tokens   this Mac · all time",
      "",
      "Antigravity 0 tokens   this Mac · all time",
      "",
      "Total       509 tokens   (partial)",
      "",
    ].join("\n"),
    err: "",
  })
  // one tool alone: a narrower name column, and no total
  expect((await m.run("claude", "tokens", "--detailed", "--private")).out).toBe([claude[0]!.replace("Claude      ", "Claude   "), ...claude.slice(1), ""].join("\n"))
})

test("amounts are cut to one decimal, or to a whole number from 100 up in --detailed, and halves go up", async () => {
  const large = (input: number, output: number, cache_read_input_tokens: number, cache_creation_input_tokens: number) => m.write(claudeLog(m, "p", "s.jsonl"), jsonl([claudeReply("a", T, { input_tokens: input, output_tokens: output, cache_read_input_tokens, cache_creation_input_tokens })]))
  const rows = async () => {
    const line = (await m.run("claude", "tokens")).out.split("\n")[0]
    const bars = (await m.run("claude", "tokens", "--detailed")).out.split("\n").slice(0, 5)
    return [line, ...bars]
  }
  large(999, 37_615_419, 519_900_000, 260_312_000_000)
  expect(await rows()).toEqual([
    "claude   260.9b   input 999   output 37.6m   cache read 519.9m   cache write 260.3b",
    "Claude   261B tokens   this Mac · all time",
    "  cache write   260B  ████████████████████████",
    "  cache read    520M  ▏",
    "  output       37.6M  ▏",
    "  input          999  ▏",
  ])
  // 999,950 is 1.0m, not 1000.0k, while the bars say 1000K
  large(1_500_000_000_000, 999_950, 999_999_999, 1250)
  expect(await rows()).toEqual([
    "claude   1.5t   input 1.5t   output 1.0m   cache read 1.0b   cache write 1.3k",
    "Claude   1.5T tokens   this Mac · all time",
    "  input         1.5T  ████████████████████████",
    "  cache read   1000M  ▏",
    "  output       1000K  ▏",
    "  cache write   1.3K  ▏",
  ])
  large(5_000_000_000_000_000, 100_500, 2250, 1000)
  expect(await rows()).toEqual([
    "claude   5000.0t   input 5000.0t   output 100.5k   cache read 2.3k   cache write 1.0k",
    "Claude   5000T tokens   this Mac · all time",
    "  input        5000T  ████████████████████████",
    "  output        101K  ▏",
    "  cache read    2.3K  ▏",
    "  cache write   1.0K  ▏",
  ])
})

test("--json covers every provider in order, and private mode, stored or for one command, hides every account in it", async () => {
  claudeFixture(m)
  const claude: Local = { slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] }
  const all = (account?: () => string) => tokensJson(Object.fromEntries(PROVIDERS.map((provider) => [provider, localTokens(provider, provider === "claude" ? { ...claude, account } : NOTHING)])))
  const open = all()
  const hidden = all(() => "••• · pro")
  expect(await m.run("tokens", "--local", "--json")).toMatchObject({ code: 0, out: open, err: "" })
  expect(await m.run("tokens", "--local", "--json", "--private")).toMatchObject({ code: 0, out: hidden, err: "" })
  m.write(m.slot("settings.json"), { private: true })
  expect(await m.run("tokens", "--local", "--json")).toMatchObject({ code: 0, out: hidden, err: "" })
  expect(await m.run("tokens", "--local", "--json", "--reveal")).toMatchObject({ code: 0, out: open, err: "" })
})

test("an account named by a cloud-owned slot, or by no email, is counted and shown as any other", async () => {
  m.putSlot("claude", "cloud", { account: "c@example.com" }, {}, { cloudOwned: { at: 5 } })
  m.putSlot("claude", "nameless", {})
  const [cloud, nameless, none] = (await tokens("claude")).rows as object[]
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  expect(JSON.stringify(cloud)).toBe(JSON.stringify({ slot: "cloud", account: "c@example.com", cloudOwned: true, counts: zero, included: true }))
  expect(nameless).toEqual({ slot: "nameless", account: "unknown account", counts: zero, included: true })
  expect(none).toEqual({ slot: null, counts: zero, included: true })
})

test.skipIf(process.getuid?.() === 0)("a log or a log directory that cannot be read is partial until it can be, and a slot store that cannot be used fails, naming its path only outside private mode", async () => {
  const nothing: Local = { slots: { home: [0, 0, 0, 0], work: [0, 0, 0, 0] }, since: null, skipped: 1 }
  const log = claudeFixture(m)
  chmodSync(log, 0o000)
  await counted("claude", nothing)
  chmodSync(log, 0o600)
  await counted("claude", { slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] })
  chmodSync(claudeLog(m), 0o000)
  try {
    await counted("claude", nothing)
  } finally {
    chmodSync(claudeLog(m), 0o700)
  }
  const locked = m.at("alice@example.com")
  mkdirSync(locked)
  m.env.KYORA_SWITCH_DIR = `${locked}/switch`
  chmodSync(locked, 0o000)
  try {
    const shown = await m.run("claude", "tokens", "--reveal")
    expect(shown).toMatchObject({ code: 2, out: "" })
    expect(shown.err).toContain("alice@example.com")
    const hidden = await m.run("claude", "tokens", "--private")
    expect(hidden).toMatchObject({ code: 2, out: "" })
    expect(hidden.err).toStartWith("[kyora-switch] ")
    expect(hidden.err).not.toContain("alice@example.com")
  } finally {
    chmodSync(locked, 0o700)
  }
})

test("tokens only reads: no slot, login or history changes, nor is a live login newer than its slot copied there", async () => {
  claudeFixture(m)
  putCodexSlot(m, "work", "work@example.com", "RT-1")
  logIntoClaude(m, "work@example.com", "RT-2")
  logIntoCodex(m, "work@example.com", "RT-2")
  logIntoMuse(m, museLogin("work@example.com", "live"))
  logIntoGrok(m, { [ACCOUNT]: session("work@example.com", "live") })
  m.write(opencodeData(m, "auth.json"), { "opencode-go": { type: "api", key: "fake-go" } })
  const logins = [liveCredentials(m), claudeConfig(m), codexLive(m), museAuth(m), grokAuth(m), opencodeData(m, "auth.json")]
  m.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0"
  const files = () => readdirSync(m.at("home"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.startsWith("token-cache")).map((entry) => join(entry.parentPath, entry.name)).sort().map((path) => [path, m.read(path)])
  const before = files()
  expect(before.map(([path]) => path)).toEqual(expect.arrayContaining(logins))
  for (const args of [["tokens"], ["tokens", "--local", "--json"], ["claude", "tokens", "--since", "2026-01-01"]]) expect((await m.run(...args)).code).toBe(0)
  expect(files()).toEqual(before)
  expect(m.exists(historyPath(m))).toBe(true)
})
