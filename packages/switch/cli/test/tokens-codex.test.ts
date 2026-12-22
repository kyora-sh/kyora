import { expect, test } from "bun:test"
import { appendFileSync, rmSync } from "node:fs"
import { jwt } from "./support/login"
import { useMachine } from "./support/machine"
import { cachePath, changeCache, claudeFixture, codexArchive, codexLog, counter, fixture, jsonl, localTokens, record, saved, switched, T, tokensJson, type Local } from "./support/tokens"
import { startVendor, type Answer, type Vendor } from "./support/vendor"

const m = useMachine()

/** `codex tokens --local --json` prints exactly this */
async function counted(expected: Local): Promise<void> {
  expect(await m.run("codex", "tokens", "--local", "--json")).toEqual({ code: 0, out: tokensJson({ codex: localTokens("codex", expected) }), err: "", all: expect.any(String) })
}

const PARENT = "0199a000-0000-7000-8000-00000000000a"
const FORK = "0199a000-0000-7000-8000-00000000000f"
const rollout = (id: string, minute = "00") => `rollout-2026-01-01T00-${minute}-00-${id}.jsonl`
const rows = (name: string) => fixture(name).trim().split("\n").map((line) => JSON.parse(line))
const session = (...lines: unknown[]) => m.write(codexLog(m, "rollout.jsonl"), jsonl(lines))

// counters and records

test("cumulative counters count as the deltas between them, a repeated one once, by slot, archived sessions included", async () => {
  saved(m, "codex", "work")
  switched(m, "codex", "work", T + 1000)
  m.write(codexArchive(m, "rollout.jsonl"), fixture("codex.jsonl"))
  await counted({ slots: { work: [240, 30, 60, 0] }, unattributed: [7, 2, 3, 0] })
})

test("completion records replace the counters they cover, count once each, and keep cached reads and writes out of the input", async () => {
  m.write(codexLog(m, "2026", "01", "01", "rollout.jsonl"), fixture("codex-exact.jsonl") + jsonl(rows("codex-exact.jsonl").slice(1)))
  await counted({ unattributed: [75, 10, 20, 5], since: T + 2000 })
})

test("a counter that goes down starts over, and one zeroed by a full context window adds nothing", async () => {
  const [first, second, ...rest] = rows("codex.jsonl")
  const zeroed = { type: "event_msg", timestamp: "2026-01-01T00:00:05Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 200000 } } } }
  session(first, second, ...rest, zeroed, { ...first, timestamp: "2026-01-01T00:00:06Z" })
  await counted({ unattributed: [247 + 7, 32 + 2, 63 + 3, 0] })
  // no zero before it: a restarted process, its counter counted in full
  session(first, second, ...rest, { ...second, timestamp: "2026-01-01T00:00:06Z" })
  await counted({ unattributed: [247 + 87, 32 + 12, 63 + 23, 0] })
})

test("equal counter intervals are covered once, by the records after each or by the cumulative usage a record carries", async () => {
  session(
    counter("2026-01-01T00:00:01Z", 100, 0, 0), record("2026-01-01T00:00:01.1Z", "response-1", 100, 0, 0),
    counter("2026-01-01T00:00:02Z", 200, 0, 0), record("2026-01-01T00:00:02.1Z", "response-2", 100, 0, 0),
  )
  await counted({ unattributed: [200, 0, 0, 0], since: T + 1100 })
  const exact = record("2026-01-01T00:00:01.9Z", "response-2", 100, 0, 0)
  session(counter("2026-01-01T00:00:01Z", 100, 0, 0), { ...exact, payload: { ...exact.payload, total_usage: { input_tokens: 200, output_tokens: 0 } } }, counter("2026-01-01T00:00:02Z", 200, 0, 0))
  await counted({ unattributed: [200, 0, 0, 0], since: T + 1000 })
})

test("equal totals made of different kinds are different intervals, each on the slot live then", async () => {
  saved(m, "codex", "work")
  saved(m, "codex", "home", 2)
  switched(m, "codex", "work", T)
  switched(m, "codex", "home", T + 1500, 2)
  session(counter("2026-01-01T00:00:01Z", 100, 0, 0), record("2026-01-01T00:00:01.9Z", "response-2", 0, 100, 0), counter("2026-01-01T00:00:02Z", 100, 100, 0))
  await counted({ slots: { home: [0, 100, 0, 0], work: [100, 0, 0, 0] }, since: T + 1000 })
})

test("a record at its counter's own time corrects the counter's missing cache writes", async () => {
  const exact = (at: string, response: string) => {
    const row = record(at, response, 100, 10, 20)
    row.payload.usage.cache_write_input_tokens = 5
    return row
  }
  session(
    counter("2026-01-01T00:00:01Z", 100, 10, 20), exact("2026-01-01T00:00:01Z", "response-1"),
    counter("2026-01-01T00:00:02Z", 200, 20, 40), exact("2026-01-01T00:00:02Z", "response-2"),
  )
  await counted({ unattributed: [150, 20, 40, 10], since: T + 1000 })
})

test("sessions with both: coverage is decided per counter interval, and what cannot be shown covered makes the file partial", async () => {
  // upgraded mid-session: two counters from before records, then a record before its counter, then
  // a record whose counter was not written yet
  session(
    counter("2026-01-01T00:00:00Z", 10, 2, 3), counter("2026-01-01T00:00:02Z", 110, 12, 23),
    record("2026-01-01T00:00:03.9Z", "response-3", 200, 20, 40), counter("2026-01-01T00:00:04Z", 310, 32, 63),
    record("2026-01-01T00:00:06Z", "response-4", 100, 10, 0),
  )
  await counted({ unattributed: [347, 42, 63, 0] })
  // a counter after records began that no record covers: counted, but the file is partial
  session(record("2026-01-01T00:00:01.9Z", "response-1", 10, 2, 3), counter("2026-01-01T00:00:02Z", 10, 2, 3), counter("2026-01-01T00:00:04Z", 110, 12, 23))
  await counted({ unattributed: [87, 12, 23, 0], since: T + 1900, skipped: 1 })
  // each record written after its counter covers that counter
  session(
    counter("2026-01-01T00:00:02Z", 10, 2, 3), record("2026-01-01T00:00:02.1Z", "response-1", 10, 2, 3),
    counter("2026-01-01T00:00:04Z", 110, 12, 23), record("2026-01-01T00:00:04.1Z", "response-2", 100, 10, 20),
  )
  await counted({ unattributed: [87, 12, 23, 0], since: T + 2100 })
  // a record from an earlier interval after a later counter covers the counter it matches, and the file is partial
  session(...rows("codex.jsonl"), rows("codex-exact.jsonl")[1])
  await counted({ unattributed: [242, 32, 63, 5], skipped: 1 })
})

// forks and reverted threads

test("a copied fork: its parent's history, written again with new times, only sets where its own counter starts", async () => {
  const parentPath = codexLog(m, "2026", "01", "01", rollout(PARENT))
  const forkPath = codexLog(m, "2026", "01", "01", rollout(FORK, "10"))
  m.write(parentPath, fixture(rollout(PARENT)))
  m.write(forkPath, fixture(rollout(FORK, "10")))
  const both: Local = { unattributed: [280, 37, 70, 0], since: T + 500 }
  await counted(both)

  // with no settings of its own to mark its start, the copy is the burst written with the fork: an estimate
  const fork = rows(rollout(FORK, "10"))
  m.write(forkPath, jsonl(fork.filter((row) => row.payload?.type !== "thread_settings_applied")))
  await counted({ ...both, skipped: 1 })
  // counted from the cache or from the log again, it holds when its parent goes
  rmSync(parentPath)
  const own: Local = { unattributed: [33, 5, 7, 0], since: T + 660_000, skipped: 1 }
  await counted(own)
  rmSync(cachePath(m))
  await counted(own)

  // records in the copy are the parent's, by thread; the fork's own count
  const parent = rows(rollout(PARENT))
  parent.splice(3, 0, record("2026-01-01T00:00:03.9Z", "response-p3", 200, 20, 40, PARENT))
  m.write(parentPath, jsonl(parent))
  fork.splice(4, 0, { ...parent[3], timestamp: "2026-01-01T00:10:00.004Z" })
  fork.splice(fork.length - 1, 0, record("2026-01-01T00:10:59Z", "response-f1", 40, 5, 7, FORK))
  m.write(forkPath, jsonl(fork))
  await counted(both)
})

test("an unmarked fork keeps its own usage when its parent later reaches the same counter", async () => {
  m.write(codexLog(m, rollout(PARENT)), fixture(rollout(PARENT)) + jsonl([counter("2026-01-01T00:12:00Z", 350, 37, 70)]))
  m.write(codexLog(m, rollout(FORK, "10")), jsonl(rows(rollout(FORK, "10")).filter((row) => row.payload?.type !== "thread_settings_applied")))
  await counted({ unattributed: [280 + 33, 37 + 5, 70 + 7, 0], since: T + 500, skipped: 1 })
})

/** a fork that references its parent's history up to a byte offset, its own counter at 150 input, 15 output, 30 cached */
const referencing = (end: number) => jsonl([
  { timestamp: "2026-01-01T00:10:00Z", type: "session_meta", payload: { id: FORK, forked_from_id: PARENT, history_base: { thread_id: PARENT, end_ordinal_exclusive: 3, end_byte_offset: end }, cwd: "/work" } },
  { timestamp: "2026-01-01T00:10:00.001Z", type: "event_msg", payload: { type: "thread_settings_applied", thread_id: FORK, thread_settings: {} } },
  counter("2026-01-01T00:11:00Z", 150, 15, 30),
])
/** the parent's history up to (and with) its 122 counter */
const PARENT_END = Buffer.byteLength(jsonl(fixture(rollout(PARENT)).split("\n").slice(0, 3)))
const UNRESOLVED: Local = { since: null, skipped: 1 }

test("a fork that references its parent's history starts at the parent's counter there, once the parent is found", async () => {
  m.write(codexLog(m, rollout(FORK, "10")), referencing(PARENT_END))
  // where its counter started is unknown, so its first one counts nothing; cached, it stays that way
  await counted(UNRESOLVED)
  await counted(UNRESOLVED)
  const parentPath = m.write(codexArchive(m, rollout(PARENT)), fixture(rollout(PARENT)))
  await counted({ unattributed: [247 + 33, 32 + 3, 63 + 7, 0], since: T + 500 })
  changeCache(m, "UPDATE events SET input = input + 1 WHERE key LIKE '%00:11:00%'")
  // resolved: the parent may go again
  rmSync(parentPath)
  await counted({ unattributed: [34, 3, 7, 0], since: T + 660_000 })
  rmSync(cachePath(m))
  await counted(UNRESOLVED)
})

test("a parent that comes back in stages resolves its fork only once it is whole up to the offset", async () => {
  const meta = jsonl([{ type: "session_meta", payload: { id: PARENT } }])
  const usage = jsonl([counter("2026-01-01T00:00:01Z", 100, 0, 0)])
  m.write(codexLog(m, rollout(FORK, "10")), jsonl([
    { type: "session_meta", payload: { id: FORK, history_base: { thread_id: PARENT, end_byte_offset: Buffer.byteLength(meta + usage) } } },
    counter("2026-01-01T00:11:00Z", 150, 0, 0),
  ]))
  await counted(UNRESOLVED)
  const parentPath = m.write(codexLog(m, rollout(PARENT)), meta)
  await counted(UNRESOLVED)
  appendFileSync(parentPath, usage.slice(0, -2))
  await counted(UNRESOLVED)
  appendFileSync(parentPath, usage.slice(-2))
  await counted({ unattributed: [150, 0, 0, 0], since: T + 1000 })
})

test("a reverted thread's rollout is found by its own id, and its prefix is not counted again", async () => {
  const REVERTED = "0199a000-0000-7000-8000-0000000000b1"
  m.write(codexLog(m, rollout(PARENT)), fixture(rollout(PARENT)))
  // the thread went back to its 122 counter and on from there, in a file named after the thread and the rollout
  m.write(codexLog(m, `rollout-2026-01-01T00-05-00-${PARENT}_${REVERTED}.jsonl`), jsonl([
    { type: "session_meta", payload: { id: PARENT, history_base: { thread_id: PARENT, end_byte_offset: PARENT_END } } },
    counter("2026-01-01T00:06:00Z", 160, 12, 23),
  ]))
  // a fork of the reverted thread, whose history leads through that rollout to the first one
  const reverted = Buffer.byteLength(jsonl([{ type: "session_meta", payload: { id: PARENT, history_base: { thread_id: PARENT, end_byte_offset: PARENT_END } } }]))
  m.write(codexLog(m, rollout(FORK, "10")), jsonl([
    { type: "session_meta", payload: { id: FORK, history_base: { thread_id: REVERTED, end_byte_offset: reverted } } },
    counter("2026-01-01T00:11:00Z", 113, 12, 23),
  ]))
  await counted({ unattributed: [247 + 50 + 3, 32, 63, 0], since: T + 500 })
})

// the account's own total

const TOTAL_ONLY = (total: number | null) => ({ input: null, output: null, cacheRead: null, cacheWrite: null, total })
const about = (extra = "", first = "") => `${first}The account endpoint supplies only a total. Slots of the same account and user count once. ${extra}Unavailable accounts are excluded from the known total; use --local for local records.`

const printed = (providers: object, overall: object, complete: boolean) => `${JSON.stringify({ providers, overall, complete, scope: "Sum of the reported provider totals; account and local coverage can differ" }, null, 2)}\n`
const accountTokens = (rows: object[], counts: object, complete: boolean, note = about()) => ({ source: "account", scope: "Account lifetime tokens reported by Codex", rows, counts, complete, note })

/** what `codex tokens --json` prints of the accounts behind these rows */
function accounts(rows: object[], total: number | object, complete: boolean, note?: string): string {
  const counts = typeof total === "number" ? TOTAL_ONLY(total) : total
  return printed({ codex: accountTokens(rows, counts, complete, note) }, counts, complete)
}

async function withRoute(answer: Answer, use: (vendor: Vendor) => Promise<void>): Promise<void> {
  const vendor = startVendor(answer)
  m.env.KYORA_CODEX_TOKENS_URL = `${vendor.url}/profiles/me`
  try {
    await use(vendor)
  } finally {
    vendor.stop()
  }
}
const lifetime = (total: unknown) => Response.json({ stats: { lifetime_tokens: total } })

/** a slot with a token `fixture-<name>` of `account`; `claims` go into its id token */
function accountSlot(name: string, account: string, options: { email?: string; plan?: string; claims?: object; access?: string; meta?: object } = {}): void {
  const { email = `${account}@example.com`, plan = "pro", claims, access = `fixture-${name}`, meta } = options
  m.putSlot("codex", name, { account: email, plan }, {
    "auth.json": { tokens: { ...(claims ? { id_token: jwt({ email, "https://api.openai.com/auth": claims }) } : {}), access_token: access, refresh_token: "fixture-refresh", account_id: account } },
  }, meta)
}

test("without --local, each slot's account total is asked for with its own token, one login counts once, and nothing in a slot changes", async () => {
  accountSlot("work", "a", { meta: { cloudOwned: true } })
  accountSlot("copy", "a", { claims: { chatgpt_user_id: "u" } })
  accountSlot("again", "a", { claims: { chatgpt_user_id: "u" } })
  accountSlot("home", "b")
  const before = m.read(m.slot("codex", "work", "auth.json"))
  await withRoute((seen) => lifetime(seen.headers["chatgpt-account-id"] === "a" ? 1234 : 500), async (vendor) => {
    const row = (slot: string, account: string, total: number, extra: object = {}) => ({ slot, account: `${account}@example.com · pro`, ...(slot === "work" ? { cloudOwned: true } : {}), counts: TOTAL_ONLY(total), included: true, ...extra })
    // "work" names no user, so the slots of its workspace cannot be told apart
    expect(await m.run("codex", "tokens", "--json")).toMatchObject({
      code: 0,
      out: accounts([
        row("again", "a", 1234), row("copy", "a", 1234, { included: false, duplicateOf: "again" }), row("home", "b", 500), row("work", "a", 1234, { included: false, duplicateOf: "again" }),
      ], 1734, false, about("Some slots of one workspace name no user, so they could not be told apart and count once. ")),
      err: "",
    })
    expect(vendor.seen.map((seen) => [seen.method, seen.path, seen.body, seen.headers["chatgpt-account-id"], seen.headers.authorization, seen.headers["user-agent"], seen.headers.accept])).toEqual(
      [["again", "a"], ["copy", "a"], ["home", "b"], ["work", "a"]].map(([slot, account]) => ["GET", "/profiles/me", "", account, `Bearer fixture-${slot}`, "codex-cli", "application/json"]))
  })
  expect(m.read(m.slot("codex", "work", "auth.json"))).toBe(before)
  expect(m.exists(cachePath(m))).toBe(false)
})

test("one login counts once whatever its email, with its larger total whichever slot has it, and two users of one workspace count apart", async () => {
  const totals: Record<string, number> = { "Bearer fixture-teammate": 300 }
  const team = (user: string) => ({ chatgpt_account_id: "acct-team", chatgpt_user_id: user })
  accountSlot("work", "acct-team", { email: "alice@old.example", claims: team("user-alice") })
  accountSlot("renamed", "acct-team", { email: "alice@new.example", claims: team("user-alice") })
  accountSlot("teammate", "acct-team", { email: "bob@new.example", claims: team("user-bob") })
  await withRoute((seen) => lifetime(totals[seen.headers.authorization!]), async () => {
    // slots in name order: "renamed" first, and "work" its duplicate; the larger total stands for both
    for (const [renamed, work] of [[1200, 1000], [1000, 1200]] as const) {
      Object.assign(totals, { "Bearer fixture-renamed": renamed, "Bearer fixture-work": work })
      expect((await m.run("codex", "tokens", "--json")).out).toBe(accounts([
        { slot: "renamed", account: "alice@new.example · pro", counts: TOTAL_ONLY(1200), included: true },
        { slot: "teammate", account: "bob@new.example · pro", counts: TOTAL_ONLY(300), included: true },
        { slot: "work", account: "alice@old.example · pro", counts: TOTAL_ONLY(work), included: false, duplicateOf: "renamed" },
      ], 1500, true))
    }
    expect(await m.run("codex", "tokens")).toMatchObject({ code: 0, out: "codex   1.5k   account lifetime total, no breakdown\n", err: "" })
    expect((await m.run("codex", "tokens", "--detailed")).out).toBe("Codex    1.5K tokens   lifetime · 2 accounts\n  renamed     1.2K  ████████████████████████\n  teammate     300  ██████\n")
    // with other tools, the grand total's parts say whose they leave out
    const lines = (await m.run("tokens")).out.split("\n")
    expect(lines.slice(0, 3)).toEqual([
      "total      1.5k   input 0   output 0   cache read 0   cache write 0   (parts leave out codex)",
      "claude        0   input 0   output 0   cache read 0   cache write 0",
      "codex      1.5k   account lifetime total, no breakdown",
    ])
    expect((await m.run("tokens", "--detailed")).out).toContain("\n\nCodex       1.5K tokens   lifetime · 2 accounts\n  renamed     1.2K  ████████████████████████\n  teammate     300  ██████\n\nOpenCode    0 tokens")
    expect((await m.run("tokens", "--detailed")).out).toEndWith("\n\nTotal       1.5K tokens\n")
  })
})

test("slots of one workspace whose tokens name no user count once whatever their emails, with the larger total, and the sum is partial", async () => {
  const totals: Record<string, number> = { "Bearer fixture-teammate": 300, "Bearer fixture-work": 1200 }
  accountSlot("old-1", "acct-legacy", { email: "carol@legacy.example", claims: { chatgpt_account_id: "acct-legacy" } })
  accountSlot("old-2", "acct-legacy", { email: "dave@legacy.example", claims: { chatgpt_account_id: "acct-legacy" } })
  accountSlot("teammate", "acct-team", { email: "bob@new.example", claims: { chatgpt_account_id: "acct-team", chatgpt_user_id: "user-bob" } })
  accountSlot("work", "acct-team", { email: "alice@old.example", claims: { chatgpt_account_id: "acct-team", chatgpt_user_id: "user-alice" } })
  await withRoute((seen) => lifetime(totals[seen.headers.authorization!]), async () => {
    for (const [first, second] of [[50, 70], [70, 50]] as const) {
      Object.assign(totals, { "Bearer fixture-old-1": first, "Bearer fixture-old-2": second })
      expect((await m.run("codex", "tokens", "--json")).out).toBe(accounts([
        { slot: "old-1", account: "carol@legacy.example · pro", counts: TOTAL_ONLY(70), included: true },
        { slot: "old-2", account: "dave@legacy.example · pro", counts: TOTAL_ONLY(second), included: false, duplicateOf: "old-1" },
        { slot: "teammate", account: "bob@new.example · pro", counts: TOTAL_ONLY(300), included: true },
        { slot: "work", account: "alice@old.example · pro", counts: TOTAL_ONLY(1200), included: true },
      ], 1200 + 300 + 70, false, about("Some slots of one workspace name no user, so they could not be told apart and count once. ")))
    }
  })
})

test("the other tools' local counts and their parts stand beside Codex's account total, reported or not", async () => {
  claudeFixture(m)
  accountSlot("work", "a")
  const claude = "input 310   output 37   cache read 63   cache write 94"
  const all = (row: object, total: number, complete: boolean) => printed({
    claude: localTokens("claude", { slots: { home: [200, 20, 40, 60], work: [100, 15, 20, 30] }, unattributed: [10, 2, 3, 4] }),
    codex: accountTokens([{ slot: "work", account: "a@example.com · pro", ...row }], TOTAL_ONLY(total), complete),
    ...Object.fromEntries((["opencode", "muse", "grok", "agy"] as const).map((provider) => [provider, localTokens(provider, { since: null })])),
  }, TOTAL_ONLY(504 + total), complete)
  await withRoute(() => lifetime(1234), async (vendor) => {
    expect((await m.run("tokens")).out.split("\n").slice(0, 3)).toEqual([
      `total      1.7k   ${claude}   (parts leave out codex)`,
      `claude      504   ${claude}`,
      "codex      1.2k   account lifetime total, no breakdown",
    ])
    expect((await m.run("tokens", "--json")).out).toBe(all({ counts: TOTAL_ONLY(1234), included: true }, 1234, true))
    const detailed = (await m.run("tokens", "--detailed")).out
    expect(detailed).toStartWith("Claude      504 tokens   this Mac · all time\n  input        310  ████████████████████████\n")
    expect(detailed).toContain("\n\nCodex       1.2K tokens   lifetime · 1 account\n  work        1.2K  ████████████████████████\n\nOpenCode    0 tokens")
    expect(detailed).toEndWith("\n\nTotal       1.7K tokens\n")

    vendor.answer = () => Response.json({ stats: {} }, { status: 403 })
    expect((await m.run("tokens")).out.split("\n").slice(0, 3)).toEqual([
      `total          504   ${claude}   (parts leave out codex, partial)`,
      `claude         504   ${claude}`,
      "codex      unknown   unavailable   (partial)",
    ])
    expect((await m.run("tokens", "--json")).out).toBe(all({ counts: TOTAL_ONLY(null), included: true, note: "Codex reported no total for this slot's token" }, 0, false))
    expect((await m.run("tokens", "--detailed")).out).toEndWith("\n\nTotal       504 tokens   (partial)\n")
  })
})

test("a missing account total says why, and is unknown, never zero or the local count", async () => {
  m.write(codexLog(m, "rollout.jsonl"), fixture("codex.jsonl"))
  accountSlot("live", "a")
  accountSlot("old", "c", { access: jwt({ exp: 1 }) })
  m.putSlot("codex", "apikey", { plan: "api key" }, { "auth.json": { OPENAI_API_KEY: "fixture-key" } })
  const none = accounts([
    { slot: "apikey", account: "unknown account · api key", counts: TOTAL_ONLY(null), included: true, note: "no ChatGPT login in this slot, so no account total" },
    { slot: "live", account: "a@example.com · pro", counts: TOTAL_ONLY(null), included: true, note: "Codex reported no total for this slot's token" },
    { slot: "old", account: "c@example.com · pro", counts: TOTAL_ONLY(null), included: true, note: "its stored access token has expired; loading the slot refreshes it" },
  ], 0, false)
  const answers = [() => Response.json({ stats: {} }, { status: 403 }), () => Response.json({ stats: {} }), () => lifetime(-1), () => lifetime(1.5), () => lifetime("10"), () => new Response("not json"), () => new Response(null, { status: 302, headers: { location: "/elsewhere" } })]
  await withRoute(answers[0]!, async (vendor) => {
    for (const answer of answers) {
      vendor.answer = answer
      expect((await m.run("codex", "tokens", "--json")).out).toBe(none)
    }
    // a redirect is not followed: it would take the token along
    expect(new Set(vendor.seen.map((seen) => seen.path))).toEqual(new Set(["/profiles/me"]))
    expect(await m.run("codex", "tokens")).toMatchObject({ code: 0, out: "codex   unknown   unavailable   (partial)\n", err: "" })
    expect((await m.run("codex", "tokens", "--detailed")).out).toBe([
      "Codex    0 tokens   lifetime · 3 accounts · partial",
      "  apikey      -  no chatgpt login in this slot, so no account total",
      "  live        -  codex reported no total for this slot's token",
      "  old         -  its stored access token has expired; loading the slot refreshes it",
      "",
    ].join("\n"))
    expect((await m.run("tokens")).out.split("\n").slice(0, 3)).toEqual([
      "total            0   input 0   output 0   cache read 0   cache write 0   (parts leave out codex, partial)",
      "claude           0   input 0   output 0   cache read 0   cache write 0",
      "codex      unknown   unavailable   (partial)",
    ])
  })
})

test("with no slots there is no account to ask, and every count is zero", async () => {
  m.write(codexLog(m, "rollout.jsonl"), fixture("codex.jsonl"))
  await withRoute(() => lifetime(1), async (vendor) => {
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    expect((await m.run("codex", "tokens", "--json")).out).toBe(accounts([], zero, true, about("", "No Codex slots are saved. ")))
    expect((await m.run("codex", "tokens")).out).toBe("codex   0   input 0   output 0   cache read 0   cache write 0\n")
    expect((await m.run("codex", "tokens", "--detailed")).out).toBe("Codex    0 tokens   lifetime · 0 accounts\n")
    expect(vendor.seen).toEqual([])
  })
})
