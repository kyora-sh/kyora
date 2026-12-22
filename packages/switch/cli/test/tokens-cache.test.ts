import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { NO_BUNFIG } from "./support/command"
import { useMachine } from "./support/machine"
import {
  agyConversation, agyGeneration, agyStep, cachePath, changeCache, claudeFixture, claudeLog, codexArchive, codexLog, concat, counter, fixture, grokLog, grokTurn, historyPath, iso, jsonl, localTokens,
  museLog, museReply, openOpencodeDb, opencodeData, opencodeMessage, proto, readCache, record, T, tokensJson, type Local, type Parts,
} from "./support/tokens"

const m = useMachine()

const claude = async () => (await m.run("claude", "tokens", "--json")).out
const counted = async (expected: Local) => expect(await claude()).toBe(tokensJson({ claude: localTokens("claude", expected) }))
/** the fixture's 504 tokens, with `extra` input on the reply before the first switch */
const usage = (extra = 0): Local => ({ slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10 + extra, 2, 3, 4] })
/** a run that prints 1000 more tokens after this took them from the cache */
const mark = () => changeCache(m, "UPDATE events SET input = input + 1000 WHERE key = 'claude:req-before:before'")

/** what a cached file is known by: size and times of the file, then of its write-ahead log */
const stamp = (path: string) => [path, `${path}-wal`].map((file) => statSync(file, { throwIfNoEntry: false })).map((info) => `${info?.size ?? 0}:${info?.mtimeMs ?? 0}:${info?.ctimeMs ?? 0}`).join(":")

test("the cache is a private SQLite file at version 8, with these tables", async () => {
  await claude()
  expect(m.mode(cachePath(m))).toBe(0o600)
  expect(readdirSync(m.slot())).toEqual(["token-cache-v1.sqlite"])
  const db = new Database(cachePath(m), { readonly: true })
  try {
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 8 })
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" })
    const tables = db.query("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; wr: number }[]
    const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[])
      .map((column) => `${column.name} ${column.type}${column.notnull ? " NOT NULL" : ""}${column.dflt_value === null ? "" : ` DEFAULT ${column.dflt_value}`}${column.pk ? ` KEY ${column.pk}` : ""}`)
    expect(tables.map(({ name, wr }) => ({ name, rowid: !wr, columns: columns(name) }))).toEqual([
      { name: "events", rowid: false, columns: ["file INTEGER NOT NULL KEY 1", "key TEXT NOT NULL KEY 2", "at REAL", "input INTEGER NOT NULL", "output INTEGER NOT NULL", "cacheRead INTEGER NOT NULL", "cacheWrite INTEGER NOT NULL", "scope TEXT", "lineInput INTEGER NOT NULL DEFAULT 0", "lineOutput INTEGER NOT NULL DEFAULT 0", "lineCacheRead INTEGER NOT NULL DEFAULT 0", "lineCacheWrite INTEGER NOT NULL DEFAULT 0", "model TEXT", "session TEXT"] },
      { name: "files", rowid: true, columns: ["id INTEGER KEY 1", "path TEXT NOT NULL", "provider TEXT NOT NULL", "signature TEXT NOT NULL", "active INTEGER NOT NULL", "skipped INTEGER NOT NULL", "unresolved TEXT NOT NULL DEFAULT '[]'"] },
      { name: "sessions", rowid: false, columns: ["file INTEGER NOT NULL KEY 1", "id TEXT NOT NULL KEY 2", "parent TEXT", "subagent INTEGER NOT NULL", "project TEXT"] },
    ])
    expect(db.query('SELECT "unique", origin FROM pragma_index_list(\'files\')').all()).toEqual([{ unique: 1, origin: "u" }])
  } finally {
    db.close()
  }
})

const NO_LINE = [0, 0, 0, 0]
const THREAD = "0199a000-0000-7000-8000-00000000000a"
const CHILD = "0199a000-0000-7000-8000-00000000000f"

test("the cache holds each log's replies by a key every copy of them shares, with their model and session, and what the log says of its sessions", async () => {
  const reply = (id: string, usage: Parts, extra: object = {}) => ({
    type: "assistant", timestamp: iso(T), requestId: `req-${id}`, sessionId: "s1", cwd: "/work", ...extra,
    message: { id, model: "claude-opus-5-5", usage: { input_tokens: usage[0], output_tokens: usage[1], cache_read_input_tokens: usage[2], cache_creation_input_tokens: usage[3] } },
  })
  const main = m.write(claudeLog(m, "-work", "s1.jsonl"), jsonl([
    reply("a", [1, 2, 3, 4]), reply("a", [1, 5, 3, 4], { timestamp: iso(T + 1) }), reply("b", [1, 0, 0, 0], { timestamp: undefined, requestId: undefined }),
    { type: "assistant", timestamp: iso(T + 2.5), uuid: "u1", message: { usage: { input_tokens: 1 } } },
    { type: "assistant", timestamp: T + 3, message: { usage: { input_tokens: 1 } } },
    "{broken",
  ]))
  const agent = m.write(claudeLog(m, "-work", "s1", "subagents", "agent-x.jsonl"), jsonl([reply("c", [1, 0, 0, 0], { isSidechain: true, agentId: "x" }), reply("d", [1, 0, 0, 0], { cwd: undefined })]))

  const legacy = counter("2026-01-01T00:00:00Z", 10, 2, 3)
  const parent = m.write(codexArchive(m, `rollout-2026-01-01T00-00-00-${THREAD}.jsonl`), jsonl([{ type: "session_meta", payload: { id: THREAD, cwd: "/work", source: "exec" } }, { type: "turn_context", payload: { model: "gpt-6.2-sol" } }, legacy]))
  const child = m.write(codexLog(m, `rollout-2026-01-01T00-10-00-${CHILD}.jsonl`), jsonl([
    { type: "session_meta", payload: { id: CHILD, source: { subagent: { thread_spawn: { parent_thread_id: THREAD.toUpperCase() } } } } },
    record("2026-01-01T00:10:00Z", "response-1", 10, 1, 3), { ...record("2026-01-01T00:10:01Z", "", 4, 0, 0), payload: { usage: { input_tokens: 4 } } },
  ]))
  const lost = m.write(codexLog(m, "rollout-lost.jsonl"), jsonl([{ type: "session_meta", payload: { history_base: { thread_id: "GONE", end_byte_offset: 5 } } }, legacy]))

  const muse = m.write(museLog(m, "muse-one"), jsonl([museReply("m1", (T + 20) * 1000, { input_tokens: 40, output_tokens: 4, cache_read_tokens: 10 }), { ...museReply("m2", T, { output_tokens: 1 }), id: undefined }]))
  const grok = m.write(grokLog(m, "g1"), { sessionId: "session-g1", turns: [{ ...grokTurn(1, T, { inputTokens: 50, outputTokens: 5, cachedReadTokens: 20, cacheCreationTokens: 10 }), primaryModelId: "grok-5" }] })
  m.write(grokLog(m, "g1", "summary.json"), { cwd: "/work" })
  const unnamed = m.write(grokLog(m, "g2"), { turns: [] })
  // the last step has a response id alone, beside fixed-width fields nothing reads
  const answered = concat(proto(2, 5), proto(3, 1), proto(11, "only-response"))
  const fixed = new Uint8Array([0xa1, 0x01, 1, 2, 3, 4, 5, 6, 7, 8, 0xad, 0x01, 1, 2, 3, 4])
  const agy = agyConversation(m, "0b6f8f4e-1111-4c2a-9d3e-0000000000a1.db", [
    agyStep(T + 30, { input: 20, output: 3, read: 10, id: "msg-1" }), agyStep(T + 31, { input: 7, output: 1 }), concat(fixed, proto(1, concat(proto(1, T / 1000), proto(2, 32_999_999))), proto(9, answered)),
  ], { generations: [agyGeneration({ input: 0, output: 0, id: "msg-1" }, "gemini-4-neon"), proto(1, concat(proto(4, answered), proto(19, "gemini-4-argon")))] })
  const message = m.write(opencodeMessage(m, "go.json"), { ...JSON.parse(fixture("opencode.json")), sessionID: "ses-1", modelID: "glm-5", path: { cwd: "/work" } })
  const other = m.write(opencodeMessage(m, "other.json"), { ...JSON.parse(fixture("opencode.json")), id: "msg-other", providerID: "openai", model: { modelID: "gpt-6" } })

  // a time with two shortest spellings that are equally close
  utimesSync(main, new Date(T), 1_797_936_261.06640625)
  expect(statSync(main).mtimeMs).toBe(1_797_936_261_066.40625)

  expect((await m.run("tokens", "--local")).code).toBe(0)
  const cache = readCache(m)
  const file = (provider: string, path: string, skipped = 0, unresolved: string[] = []) => ({ provider, path, signature: stamp(path), active: 1, skipped, unresolved: JSON.stringify(unresolved) })
  expect(cache.files).toEqual([
    file("agy", agy), file("claude", main, 2), file("claude", agent), file("codex", parent), file("codex", child), file("codex", lost, 1, ["gone"]),
    file("grok", grok), file("grok", unnamed), file("muse", muse), file("opencode", message), file("opencode", other),
  ])
  expect(cache.events).toEqual([
    [agy, "agy:msg-1", T + 30, 20, 3, 10, 0, null, ...NO_LINE, "gemini-4-neon", "0b6f8f4e-1111-4c2a-9d3e-0000000000a1"],
    [agy, `agy:${T / 1000}.31000000:7:1:0:0`, T + 31, 7, 1, 0, 0, null, ...NO_LINE, null, "0b6f8f4e-1111-4c2a-9d3e-0000000000a1"],
    [agy, "agy:only-response", T + 32, 5, 1, 0, 0, null, ...NO_LINE, "gemini-4-argon", "0b6f8f4e-1111-4c2a-9d3e-0000000000a1"],
    // no time in the log, so none here
    [main, "claude::b", null, 1, 0, 0, 0, null, 1, 0, 0, 0, "claude-opus-5-5", "s1"],
    // a reply logged twice: its largest counts, and what its lines add up to
    [main, "claude:req-a:a", T, 1, 5, 3, 4, null, 2, 7, 6, 8, "claude-opus-5-5", "s1"],
    [main, "claude:u1", T + 2, 1, 0, 0, 0, null, 1, 0, 0, 0, null, null],
    [main, `claude:${main}:5`, T + 3, 1, 0, 0, 0, null, 1, 0, 0, 0, null, null],
    [agent, "claude:req-c:c", T, 1, 0, 0, 0, null, 1, 0, 0, 0, "claude-opus-5-5", "s1:x"],
    [agent, "claude:req-d:d", T, 1, 0, 0, 0, null, 1, 0, 0, 0, "claude-opus-5-5", "s1:agent-x"],
    [parent, `codex:legacy:2026-01-01T00:00:00Z:${JSON.stringify(legacy.payload.info.total_token_usage)}`, T, 7, 2, 3, 0, null, ...NO_LINE, "gpt-6.2-sol", THREAD],
    [child, "codex:response-1", T + 600_000, 7, 1, 3, 0, null, ...NO_LINE, null, CHILD],
    [child, `codex:${child}:2`, T + 601_000, 4, 0, 0, 0, null, ...NO_LINE, null, CHILD],
    [grok, `grok:${iso(T)}:1`, T, 20, 5, 20, 10, null, ...NO_LINE, "grok-5", "session-g1"],
    [muse, `muse:${muse}:2`, T, 0, 1, 0, 0, null, ...NO_LINE, "muse-wonder-1.0", "muse-one"],
    [muse, "muse:m1", T + 20, 30, 4, 10, 0, null, ...NO_LINE, "muse-wonder-1.0", "muse-one"],
    [message, "opencode:msg-go", T + 2000, 100, 12, 20, 30, "opencode-go", ...NO_LINE, "glm-5", "ses-1"],
    [other, "opencode:msg-other", T + 2000, 100, 12, 20, 30, "openai", ...NO_LINE, "gpt-6", null],
  ])
  expect(cache.sessions).toEqual([
    [agy, "0b6f8f4e-1111-4c2a-9d3e-0000000000a1", null, 0, null],
    [main, "s1", null, 0, "/work"],
    [agent, "s1:agent-x", "s1", 1, null],
    [agent, "s1:x", "s1", 1, "/work"],
    [parent, THREAD, null, 0, "/work"],
    [child, CHILD, THREAD, 1, null],
    [grok, "session-g1", null, 0, "/work"],
    [unnamed, "g2", null, 0, null],
    [muse, "muse-one", null, 0, null],
    [message, "ses-1", null, 0, "/work"],
  ])
})

test("an OpenCode database is one cached file, known by its write-ahead log too, with its subagents' parents", async () => {
  const db = openOpencodeDb(m)
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, time_created INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session_v2(id), type TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session_v2 VALUES ('ses-parent', NULL, 1), ('ses-child', 'ses-parent', 1)`)
    const data = JSON.stringify({ providerID: "anthropic", modelID: "claude-sonnet-5-5", path: { cwd: "/work" }, tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 1 } } })
    db.query("INSERT INTO session_message VALUES ('msg-1', 'ses-child', 'assistant', ?, ?)").run(T, data)
    const path = opencodeData(m, "opencode.db")
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0)
    expect((await m.run("opencode", "tokens")).code).toBe(0)
    expect(readCache(m)).toEqual({
      version: 8,
      files: [{ provider: "opencode", path, signature: stamp(path), active: 1, skipped: 0, unresolved: "[]" }],
      events: [[path, "opencode:msg-1", T, 10, 3, 3, 1, "anthropic", ...NO_LINE, "claude-sonnet-5-5", "ses-child"]],
      sessions: [[path, "ses-child", "ses-parent", 1, "/work"]],
    })
  } finally {
    db.close()
  }
})

test("an unchanged log is read from the cache; a new size or time reads it again, and a deleted log leaves nothing", async () => {
  const path = claudeFixture(m)
  await counted(usage())
  mark()
  await counted(usage(1000))
  // the history is not cached: only what it says changes
  const history = readFileSync(historyPath(m))
  writeFileSync(historyPath(m), "")
  await counted({ slots: { home: [0, 0, 0, 0], work: [0, 0, 0, 0] }, unattributed: [1310, 37, 63, 94] })
  writeFileSync(historyPath(m), history)

  appendFileSync(path, "{}\n")
  await counted(usage())
  mark()
  const { atime, mtime } = statSync(path)
  utimesSync(path, atime, new Date(mtime.getTime() + 10_000))
  await counted(usage())
  // the same size and modification time, but written since
  mark()
  await counted(usage(1000))
  const past = new Date(T)
  utimesSync(path, past, past)
  await counted(usage())
  mark()
  writeFileSync(path, readFileSync(path, "utf8").replace('"input_tokens": 10,', '"input_tokens": 20,'))
  utimesSync(path, past, past)
  await counted(usage(10))

  rmSync(path)
  await counted({ slots: { home: [0, 0, 0, 0], work: [0, 0, 0, 0] }, since: null })
  expect(readCache(m)).toEqual({ version: 8, files: [], events: [], sessions: [] })
})

test("a run for one tool leaves the others' cached logs as they are", async () => {
  claudeFixture(m)
  const muse = m.write(museLog(m, "one"), jsonl([museReply("m1", T, { input_tokens: 1 })]))
  expect((await m.run("tokens", "--local")).code).toBe(0)
  const before = readCache(m)
  rmSync(muse)
  await counted(usage())
  expect(readCache(m)).toEqual(before)
  expect((await m.run("muse", "tokens")).code).toBe(0)
  expect(readCache(m).files.map((file) => file.provider)).toEqual(["claude"])
})

test("a cache an earlier run or version wrote for this layout is used as it is", async () => {
  const path = claudeFixture(m)
  await claude()
  rmSync(cachePath(m))
  const db = new Database(cachePath(m), { create: true })
  db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, signature TEXT NOT NULL, active INTEGER NOT NULL, skipped INTEGER NOT NULL, unresolved TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE events (file INTEGER NOT NULL, key TEXT NOT NULL, at REAL, input INTEGER NOT NULL, output INTEGER NOT NULL, cacheRead INTEGER NOT NULL, cacheWrite INTEGER NOT NULL, scope TEXT,
      lineInput INTEGER NOT NULL DEFAULT 0, lineOutput INTEGER NOT NULL DEFAULT 0, lineCacheRead INTEGER NOT NULL DEFAULT 0, lineCacheWrite INTEGER NOT NULL DEFAULT 0, model TEXT, session TEXT, PRIMARY KEY (file, key)) WITHOUT ROWID;
    CREATE TABLE sessions (file INTEGER NOT NULL, id TEXT NOT NULL, parent TEXT, subagent INTEGER NOT NULL, project TEXT, PRIMARY KEY (file, id)) WITHOUT ROWID;
    PRAGMA user_version = 8`)
  db.query("INSERT INTO files VALUES (7, ?, 'claude', ?, 1, 2, '[]')").run(path, stamp(path))
  db.query("INSERT INTO events (file, key, at, input, output, cacheRead, cacheWrite) VALUES (7, 'claude:req-one:one', ?, 1, 2, 3, 4)").run(T + 2000)
  db.close()
  // a copy of that reply in a log the cache does not have is still the same reply
  m.write(claudeLog(m, "project", "copy.jsonl"), jsonl([JSON.parse(fixture("claude.jsonl").split("\n")[1]!)]))
  await counted({ slots: { home: [0, 0, 0, 0], work: [100, 10, 20, 30] }, since: T + 2000, skipped: 2 })
})

for (const [name, sql] of [
  ["an older version", "CREATE TABLE files (path TEXT PRIMARY KEY, provider TEXT, signature TEXT, active INTEGER, skipped INTEGER); CREATE TABLE events (path TEXT, key TEXT, at REAL, input REAL, output REAL, cacheRead REAL, cacheWrite REAL, total REAL, exact INTEGER, PRIMARY KEY(path, key)); INSERT INTO files VALUES ('/gone', 'claude', 'stale', 1, 5)"],
  ["a newer version", "CREATE TABLE files (what TEXT); CREATE TABLE sessions (what TEXT); INSERT INTO files VALUES ('new'); PRAGMA user_version = 9"],
] as const) {
  test(`a cache ${name} wrote is dropped and counted again`, async () => {
    const path = claudeFixture(m)
    const db = new Database(cachePath(m), { create: true })
    db.exec(`${sql}; CREATE TABLE kept (what TEXT)`)
    db.close()
    await counted(usage())
    expect(readCache(m)).toMatchObject({ version: 8, files: [{ path, signature: stamp(path), skipped: 0 }] })
    const again = new Database(cachePath(m), { readonly: true })
    expect(again.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").values().flat()).toEqual(["events", "files", "kept", "sessions"])
    again.close()
  })
}

test("a cache that is no database, or no file, fails the run with SQLite's words and is left alone; deleted, it is counted again", async () => {
  claudeFixture(m)
  const junk = "not a database\n".repeat(100)
  m.write(cachePath(m), junk)
  for (const args of [["claude", "tokens"], ["tokens", "--local", "--json"], ["claude", "tokens", "--since", "2026-01-01"]]) {
    expect(await m.run(...args)).toMatchObject({ code: 2, out: "", err: "[kyora-switch] file is not a database\n" })
  }
  expect(m.read(cachePath(m))).toBe(junk)
  rmSync(cachePath(m))
  mkdirSync(cachePath(m))
  expect(await m.run("claude", "tokens")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] unable to open database file\n" })
  rmSync(cachePath(m), { recursive: true })
  // an empty file is a new cache
  m.write(cachePath(m), "")
  await counted(usage())
})

test("a run waits for another one's write to the cache, and runs at once agree", async () => {
  const path = claudeFixture(m)
  const expected = tokensJson({ claude: localTokens("claude", usage()) })
  expect(await Promise.all(Array.from({ length: 6 }, claude))).toEqual(Array(6).fill(expected))
  const other = new Database(cachePath(m))
  // as both CLIs do: a waiting run takes the read lock for a moment each time it tries, and a COMMIT then has to wait
  other.exec("PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE")
  other.exec("UPDATE events SET input = 1010 WHERE key = 'claude:req-before:before'")
  const waiting = m.spawn(["claude", "tokens", "--json"])
  await Bun.sleep(400)
  expect(waiting.proc.exitCode).toBeNull()
  other.exec("COMMIT")
  other.close()
  expect((await waiting.done).out).toBe(tokensJson({ claude: localTokens("claude", usage(1000)) }))
  expect(readCache(m).files.map((file) => file.path)).toEqual([path])
})

const READER = `import { Database } from "bun:sqlite"
const db = new Database(process.argv.at(-1), { readonly: true })
db.exec("BEGIN")
db.query("SELECT count(*) FROM files").get()
console.log("reading")
await Bun.stdin.text()
db.close()`

test("a run that has counted waits for a process still reading the cache, then writes it", async () => {
  const path = claudeFixture(m)
  await counted(usage())
  mark()
  appendFileSync(path, "{}\n")
  const reader = Bun.spawn([process.execPath, "--no-env-file", `--config=${NO_BUNFIG}`, "-e", READER, cachePath(m)], { stdin: "pipe", stdout: "pipe" })
  await reader.stdout.getReader().read()
  const run = m.spawn(["claude", "tokens", "--json"])
  // once a run is about to commit, SQLite lets no new reader in
  const other = new Database(cachePath(m), { readonly: true })
  const refused = () => {
    try {
      other.query("SELECT count(*) FROM files").get()
      return false
    } catch (error) {
      expect(String(error)).toContain("database is locked")
      return true
    }
  }
  while (run.proc.exitCode === null && !refused()) await Bun.sleep(5)
  other.close()
  await Bun.sleep(50)
  expect(run.proc.exitCode).toBeNull()
  reader.stdin.end()
  await reader.exited
  expect(await run.done).toMatchObject({ code: 0, out: tokensJson({ claude: localTokens("claude", usage()) }), err: "" })
  // it was written: the next run takes its counts from the cache
  mark()
  await counted(usage(1000))
})
