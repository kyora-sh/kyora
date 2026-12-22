import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Machine, ProviderId } from "./machine"

/** when the token fixtures begin */
export const T = Date.parse("2026-01-01T00:00:00Z")
export const iso = (at: number): string => new Date(at).toISOString()

export const fixture = (name: string): string => readFileSync(join(import.meta.dir, "..", "fixtures", "tokens", name), "utf8")
/** a JSON-lines log; a string is written as it is */
export const jsonl = (rows: unknown[]): string => rows.map((row) => `${typeof row === "string" ? row : JSON.stringify(row)}\n`).join("")

export const claudeLog = (m: Machine, ...parts: string[]): string => join(m.env.CLAUDE_CONFIG_DIR!, "projects", ...parts)
export const codexLog = (m: Machine, ...parts: string[]): string => join(m.env.CODEX_HOME!, "sessions", ...parts)
export const codexArchive = (m: Machine, ...parts: string[]): string => join(m.env.CODEX_HOME!, "archived_sessions", ...parts)
export const opencodeData = (m: Machine, ...parts: string[]): string => join(m.env.XDG_DATA_HOME!, "opencode", ...parts)
export const opencodeMessage = (m: Machine, name: string): string => opencodeData(m, "storage", "message", "session", name)
export const museLog = (m: Machine, session: string, file = "session.jsonl"): string => join(m.env.XDG_DATA_HOME!, "muse", "sessions", "2026", "01", "01", session, file)
export const grokLog = (m: Machine, session: string, file = "usage.json"): string => join(m.env.GROK_HOME!, "sessions", "%2Fwork%2Frepo", session, file)
export const agyConversations = (m: Machine, ...parts: string[]): string => join(m.env.ANTIGRAVITY_GEMINI_DIR!, "antigravity-cli", "conversations", ...parts)

// slots and the switch history

export const historyPath = (m: Machine): string => m.slot("switch-history.jsonl")
export const gapsPath = (m: Machine): string => m.slot("switch-history.gaps.jsonl")
export const cachePath = (m: Machine): string => m.slot("token-cache-v1.sqlite")

/** how a history line names the account a slot held: a hash of its id or email */
export const identityKey = (account?: string): string => createHash("sha256").update(JSON.stringify(account ?? null)).digest("hex")

/** a slot named after its account, `<name>@example.com` */
export function saved(m: Machine, provider: ProviderId, name: string, createdAt = 1): void {
  m.putSlot(provider, name, { account: `${name}@example.com`, org: "Example Org", plan: "pro" }, {}, { createdAt, updatedAt: createdAt })
}

/** the line a save, load or clear appends to the history, for a slot from `saved` */
export const historyLine = (provider: ProviderId, slot: string | null, at: number, createdAt = 1): string =>
  `${JSON.stringify({ provider, slot, at, ...(slot === null ? { identityKey: null } : { createdAt, identityKey: identityKey(`${slot}@example.com`) }) })}\n`

export function switched(m: Machine, provider: ProviderId, slot: string | null, at: number, createdAt = 1): void {
  mkdirSync(m.slot(), { recursive: true })
  appendFileSync(historyPath(m), historyLine(provider, slot, at, createdAt))
}

/** Claude's fixture log (19 tokens before the first switch, 165 on "work", 320 on "home") with both slots and switches; returns its path */
export function claudeFixture(m: Machine): string {
  saved(m, "claude", "work")
  saved(m, "claude", "home", 2)
  switched(m, "claude", "work", T + 1000)
  switched(m, "claude", "home", T + 3000, 2)
  return m.write(claudeLog(m, "project", "session.jsonl"), fixture("claude.jsonl"))
}

// what `tokens --json` prints

/** input, output, cache read, cache write */
export type Parts = readonly [number, number, number, number]
const NONE: Parts = [0, 0, 0, 0]
const plus = (a: Parts, b: Parts): Parts => [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]]
export const counts = (parts: Parts) => ({ input: parts[0], output: parts[1], cacheRead: parts[2], cacheWrite: parts[3], total: parts[0] + parts[1] + parts[2] + parts[3] })

const ABOUT: Record<ProviderId, string> = {
  claude: "",
  codex: "Older sessions use cumulative token counter deltas, which can be estimates. Mixed sessions decide coverage per counter interval and flag what can't be shown covered as partial. Forks don't count their parent's history again. ",
  opencode: "Only Go and Zen messages are counted, each attributed to the slot that held its key. ",
  muse: "",
  grok: "",
  agy: "Only replies agy records in its conversations count; its side calls (safety monitors) are not recorded. ",
}

export interface Local {
  /** by slot, in name order */
  slots?: Record<string, Parts>
  /** what was used before any switch, or while no slot is known to be live */
  unattributed?: Parts
  /** log lines, files and history that could not be read whole */
  skipped?: number
  /** the oldest record counted */
  since?: number | null
  claudeCode?: { counts: Parts; through: string; firstUse: number | null }
  /** what names a slot's account, when it is not the one `saved` gives it */
  account?: (slot: string) => string
}

/** one provider in `tokens --local --json` */
export function localTokens(provider: ProviderId, { slots = {}, unattributed = NONE, skipped = 0, since = T, claudeCode, account = (slot) => `${slot}@example.com · Example Org · pro` }: Local) {
  return {
    source: "local",
    scope: "All retained records counted on this machine",
    rows: [...Object.entries(slots).map(([slot, parts]) => ({ slot, account: account(slot), counts: counts(parts), included: true })), { slot: null, counts: counts(unattributed), included: true }],
    counts: counts(Object.values(slots).reduce(plus, unattributed)),
    complete: skipped === 0,
    note: `Time attribution starts at recorded loads and saves. ${skipped ? `${skipped} records/files were skipped or had incomplete coverage. ` : ""}${ABOUT[provider]}Deleted logs and other machines are not included.`,
    since,
    ...(claudeCode ? { claudeCode: { ...claudeCode, counts: counts(claudeCode.counts) } } : {}),
  }
}

/** all of `tokens --local --json` */
export function tokensJson(providers: Partial<Record<ProviderId, ReturnType<typeof localTokens>>>): string {
  const all = Object.values(providers)
  const sum = (key: "input" | "output" | "cacheRead" | "cacheWrite") => all.reduce((total, data) => total + data.counts[key], 0)
  return `${JSON.stringify({
    providers,
    overall: counts([sum("input"), sum("output"), sum("cacheRead"), sum("cacheWrite")]),
    complete: all.every((data) => data.complete),
    scope: "Sum of the reported provider totals; account and local coverage can differ",
  }, null, 2)}\n`
}

// log records

/** a Codex cumulative counter */
export function counter(at: string, input: number, output: number, cached: number) {
  const usage = { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cache_write_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: input + output }
  return { type: "event_msg", timestamp: at, payload: { type: "token_count", info: { total_token_usage: usage, last_token_usage: usage } } }
}

/** a Codex completion record, exact for one response */
export function record(at: string, response: string, input: number, output: number, cached: number, thread?: string) {
  return { type: "token_usage_record", timestamp: at, payload: { ...(thread ? { thread_id: thread } : {}), response_id: response, usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached, cache_write_input_tokens: 0, total_tokens: input + output } } }
}

export const museReply = (id: string, recordedAt: number | string, usage: Record<string, unknown>, model = "muse-wonder-1.0") => ({
  id, record_type: "event", recorded_at: recordedAt, payload_type: "runtime.session", payload: { kind: "run", event: { kind: "model_completed", model, usage } },
})

export const grokTurn = (turnNumber: number, at: number, usage: Record<string, unknown>) => ({ turnNumber, endedAt: iso(at), ...usage, totalTokens: 0, modelCalls: 1 })

/** a protobuf field: a varint, or a length-delimited message or string */
export function proto(field: number, value: number | Uint8Array | string): Uint8Array {
  const varint = (n: number) => {
    const out: number[] = []
    do {
      out.push((n % 128) + (n >= 128 ? 128 : 0))
      n = Math.floor(n / 128)
    } while (n > 0)
    return out
  }
  if (typeof value === "number") return new Uint8Array([...varint(field * 8), ...varint(value)])
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value
  return new Uint8Array([...varint(field * 8 + 2), ...varint(bytes.length), ...bytes])
}
export const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(parts.flatMap((part) => [...part]))

export interface AgyUsage {
  input: number
  output: number
  read?: number
  write?: number
  /** the message id; the response id is `resp-<id>` */
  id?: string
}
const agyUsage = (usage: AgyUsage) =>
  concat(proto(1, 7), proto(2, usage.input), proto(3, usage.output), proto(4, usage.write ?? 0), proto(5, usage.read ?? 0), ...(usage.id ? [proto(7, usage.id), proto(11, `resp-${usage.id}`)] : []))

/** an agy step's metadata: its creation time, and a reply's usage */
export function agyStep(at: number, usage?: AgyUsage): Uint8Array {
  const created = proto(1, concat(proto(1, Math.floor(at / 1000)), proto(2, (at % 1000) * 1e6)))
  return usage ? concat(created, proto(9, agyUsage(usage)), proto(11, 3)) : concat(created, proto(4, "planner"))
}

/** an agy gen_metadata row: which model gave the reply with this usage */
export const agyGeneration = (usage: AgyUsage, model: string): Uint8Array => proto(1, concat(proto(4, agyUsage(usage)), proto(19, model)))

/** an agy conversation database, closed as agy leaves it: no side files, whatever its journal mode */
export function agyConversation(m: Machine, name: string, steps: (Uint8Array | null)[], options: { wal?: boolean; generations?: Uint8Array[] } = {}): string {
  const path = agyConversations(m, name)
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  try {
    if (options.wal) db.exec("PRAGMA journal_mode=WAL")
    db.exec("CREATE TABLE `steps` (`idx` integer, `step_type` integer NOT NULL DEFAULT 0, `metadata` blob, PRIMARY KEY (`idx`))")
    steps.forEach((metadata, idx) => db.run("INSERT INTO steps (idx, metadata) VALUES (?, ?)", [idx, metadata]))
    if (options.generations) {
      db.exec("CREATE TABLE `gen_metadata` (`idx` integer, `data` blob, PRIMARY KEY (`idx`))")
      options.generations.forEach((data, idx) => db.run("INSERT INTO gen_metadata VALUES (?, ?)", [idx, data]))
    }
  } finally {
    db.close(true)
  }
  // macOS's own SQLite keeps the side files on close
  if (options.wal) for (const side of ["-wal", "-shm"]) rmSync(`${path}${side}`, { force: true })
  return path
}

/** OpenCode's database, left open: the caller closes it */
export function openOpencodeDb(m: Machine): Database {
  mkdirSync(opencodeData(m), { recursive: true })
  return new Database(opencodeData(m, "opencode.db"), { create: true })
}

// the token cache

/** what the token cache holds, files by the path a test wrote them to */
export function readCache(m: Machine) {
  const db = new Database(cachePath(m), { readonly: true })
  try {
    return {
      version: (db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
      files: db.query("SELECT provider, path, signature, active, skipped, unresolved FROM files ORDER BY provider, path").all() as { provider: string; path: string; signature: string; active: number; skipped: number; unresolved: string }[],
      events: db.query("SELECT f.path, e.key, e.at, e.input, e.output, e.cacheRead, e.cacheWrite, e.scope, e.lineInput, e.lineOutput, e.lineCacheRead, e.lineCacheWrite, e.model, e.session FROM events e JOIN files f ON f.id = e.file ORDER BY f.provider, f.path, e.at, e.key").values() as unknown[][],
      sessions: db.query("SELECT f.path, s.id, s.parent, s.subagent, s.project FROM sessions s JOIN files f ON f.id = s.file ORDER BY f.provider, f.path, s.id").values() as unknown[][],
    }
  } finally {
    db.close()
  }
}

/** changes the cache behind the CLI's back: a run that prints the change read the cache and not the log */
export function changeCache(m: Machine, sql: string): void {
  const db = new Database(cachePath(m))
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}
