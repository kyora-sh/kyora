import { afterEach, beforeEach, expect, test } from "bun:test"
import { createServer, type AddressInfo } from "node:net"
import { PROGRAM } from "./support/command"
import { useMachine } from "./support/machine"
import { startVendor, type Answer, type Seen, type Vendor } from "./support/vendor"

/** what each vendor is asked for a login's quota, and what is read out of its answer; agy's is in agy.test.ts */

const m = useMachine()

const HOUR = 3_600_000
const GROK_SCOPE = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"
const IDS = ["claude", "codex", "opencode", "muse", "grok"] as const
type Id = (typeof IDS)[number]

const LOGINS: Record<Id, (token: string) => Record<string, object>> = {
  claude: (token) => ({ "credentials.json": { claudeAiOauth: { accessToken: token } } }),
  codex: (token) => ({ "auth.json": { tokens: { access_token: token, account_id: "acct-1" } } }),
  opencode: (token) => ({ "auth.json": { "opencode-go": { type: "api", key: token }, opencode: { type: "api", key: "fake-zen" } } }),
  muse: (token) => ({ "auth.json": { providers: { meta: { mechanism: "oauth", access_token: token } } } }),
  grok: (token) => ({ "auth.json": { [GROK_SCOPE]: { key: token, auth_mode: "oidc", user_id: "user-1", create_time: "2099-01-01T00:00:00Z", oidc_issuer: "https://auth.x.ai" } } }),
}

const putLogin = (id: Id, name = "work", token = `fake-${name}`) => m.putSlot(id, name, { account: `${name}@acme.dev` }, LOGINS[id](token))
const putEvery = () => IDS.forEach((id) => putLogin(id))

let vendor: Vendor

/** every vendor at `base`: Muse's URL is its site's, each other one its usage route's */
function pointAt(base: string): void {
  for (const id of ["claude", "codex", "opencode", "grok"]) m.env[`KYORA_${id.toUpperCase()}_USAGE_URL`] = `${base}/${id}`
  m.env.KYORA_MUSE_USAGE_URL = base
}

beforeEach(() => {
  vendor = startVendor()
  pointAt(vendor.url)
})

afterEach(() => vendor.stop())

interface Row {
  slot: string
  quota: object | null
  unavailable?: string
}

/** what usage shows of each answer, one slot per answer: its quota in --json, and the line under its account */
async function shown(id: Id, answers: unknown[]): Promise<{ quota: object | null; line: string }[]> {
  const names = answers.map((_, index) => `s${String(index).padStart(2, "0")}`)
  for (const name of names) putLogin(id, name)
  vendor.answer = ({ path, headers }) => (path === "/api/portal/teams" ? Response.json({ teams: [{ team_id: "42" }] }) : Response.json(answers[names.indexOf(headers.authorization!.slice("Bearer fake-".length))]))
  const rows = JSON.parse((await m.run(id, "usage", "--json")).out)[id] as Row[]
  const { code, out, err } = await m.run(id, "usage")
  expect({ code, err, slots: rows.map((row) => row.slot) }).toEqual({ code: 0, err: "", slots: names })
  const lines = out.split("\n")
  return rows.map((row, index) => {
    expect(lines[index * 2]).toBe(`  ${row.slot}  ${row.slot}@acme.dev`)
    return { quota: row.quota, line: lines[index * 2 + 1]!.trimStart() }
  })
}

const iso = (ms: number) => new Date(ms).toISOString()
const seconds = (ms: number) => Math.floor(ms / 1000)

/** a whole second from now, far enough from the next minute for the time left to print the same all test long */
const fromNow = (ms: number) => seconds(Date.now() + ms + 20_000) * 1000

const NONE = { quota: null, line: "no quota reported" }

// ── the requests ──

/** what a request carries beside what any HTTP client adds to one */
function asked({ method, path, headers, body }: Seen): object {
  const own = Object.entries(headers).filter(([name, value]) => !["host", "connection", "accept-encoding"].includes(name) && !(name === "accept" && value === "*/*") && !(name === "user-agent" && value !== "kyora-usage"))
  return { method, path, headers: Object.fromEntries(own), body }
}

test("each vendor is asked once per login, with its token and the headers its own CLI sends, and shown in turn", async () => {
  putEvery()
  const anonymous = LOGINS.grok("fake-anonymous") as { "auth.json": Record<string, object> }
  m.putSlot("grok", "x", { account: "x@acme.dev" }, { "auth.json": { [GROK_SCOPE]: { ...anonymous["auth.json"][GROK_SCOPE], user_id: "" } } })
  vendor.answer = ({ path }) => Response.json({
    "/claude": { five_hour: { utilization: 10 } },
    "/codex": { rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000 } } },
    "/opencode": { usage: { weekly: { percent: 30 } } },
    "/api/portal/teams": { teams: [{ team_id: "4/2" }] },
    "/api/portal/teams/4%2F2/subscription-quota": { subscription_quota: { tier: "Everyday Usage", weekly_weighted_used: "40", weekly_weighted_limit: "100" } },
    "/grok": { config: { creditUsagePercent: 50 } },
  }[path])
  const row = (line: string, name = "work") => `  ${name.padEnd(4)}  ${name}@acme.dev\n        ${line}\n`
  expect(await m.run("usage")).toMatchObject({
    code: 0,
    out: [
      `claude: Claude Code\n${row("90% left   5h 10% used")}`,
      `codex: Codex\n${row("80% left   5h 20% used")}`,
      `opencode: OpenCode\n${row("70% left   weekly 30% used")}`,
      `muse: Muse\n${row("60% left   Everyday Usage · weekly 40% used")}`,
      `grok: Grok Build\n${row("50% left   monthly 50% used")}${row("50% left   monthly 50% used", "x")}`,
      "agy: Antigravity\nagy: nothing logged in and no slots saved\n",
    ].join("\n"),
    err: "",
  })
  const get = (path: string, headers: object) => ({ method: "GET", path, headers: { authorization: "Bearer fake-work", ...headers }, body: "" })
  const json = { accept: "application/json" }
  const grok = { ...json, "x-xai-token-auth": "xai-grok-cli", "x-grok-client-version": "1.0.52", "x-grok-client-mode": "headless" }
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  expect([...vendor.seen].sort(byPath).map(asked)).toEqual([
    get("/claude", { "anthropic-beta": "oauth-2025-04-20" }),
    get("/codex", { ...json, "chatgpt-account-id": "acct-1" }),
    get("/opencode", { ...json, "user-agent": "kyora-usage" }),
    get("/api/portal/teams", json),
    get("/api/portal/teams/4%2F2/subscription-quota", json),
    get("/grok", { ...grok, "x-userid": "user-1" }),
    get("/grok", { ...grok, authorization: "Bearer fake-anonymous" }),
  ].sort(byPath))
})

test("a login without what its vendor's quota route takes is never asked about", async () => {
  m.putSlot("claude", "work", {}, { "credentials.json": { claudeAiOauth: { accessToken: "" } } })
  m.putSlot("claude", "broken", {}, { "credentials.json": "{not json" })
  m.putSlot("codex", "work", {}, { "auth.json": { tokens: { access_token: "fake-work" } } })
  m.putSlot("codex", "key", {}, { "auth.json": { OPENAI_API_KEY: "fake-key" } })
  m.putSlot("opencode", "oauth", {}, { "auth.json": { "opencode-go": { type: "oauth", access: "fake-access" } } })
  m.putSlot("opencode", "zen", {}, { "auth.json": { opencode: { type: "api", key: "fake-zen" } } })
  m.putSlot("opencode", "broken", {}, { "auth.json": "{not json" })
  const usage = JSON.parse((await m.run("usage", "--json")).out) as Record<string, Row[]>
  expect(Object.values(usage).flat().map((row) => row.quota)).toEqual(Array(7).fill(null))
  expect(vendor.seen).toEqual([])
})

// ── each vendor's answer ──

test("claude: the limits array names every window, a model's weekly one included; the older top-level windows are the fallback", async () => {
  const [session, weekly] = [fromNow(2.5 * HOUR), fromNow(80 * HOUR)]
  const legacy = { five_hour: { utilization: 49, resets_at: iso(session) }, seven_day: { utilization: 32, resets_at: iso(weekly) } }
  const limit = (kind: string, percent: unknown, extra: object = {}) => ({ kind, percent, resets_at: null, scope: null, is_active: false, ...extra })
  const model = { model: { id: null, display_name: "Fable" }, surface: null }
  expect(await shown("claude", [
    {
      ...legacy,
      limits: [
        limit("session", 48.6, { resets_at: iso(session).replace("Z", "853+00:00") }),
        limit("weekly_all", 32, { resets_at: iso(weekly) }),
        limit("weekly_scoped", 62, { resets_at: iso(weekly), scope: model, is_active: true }),
      ],
    },
    { limits: [limit("weekly_scoped", 5), limit("monthly", 104.6, { scope: model }), limit("extra", 1), { percent: 2 }, limit("session", "9"), null] },
    { limits: [limit("session", null)], ...legacy },
    { five_hour: { utilization: 0.42 }, seven_day: { utilization: 61 } },
    { five_hour: { utilization: 45, resets_at: "soon" }, seven_day: null },
    { subscriptionType: "max" },
    { five_hour: null, seven_day: null },
    null,
    "text",
    [],
  ])).toEqual([
    {
      quota: {
        remainingPct: 38,
        detail: "session 49% used · weekly 32% used · weekly Fable 62% used",
        windows: [
          { label: "session", usedPct: 49, resetsAt: session, active: false },
          { label: "weekly", usedPct: 32, resetsAt: weekly, active: false },
          { label: "weekly Fable", usedPct: 62, resetsAt: weekly, active: true },
        ],
      },
      line: "38% left   session 49% used, resets in 2h 30m · weekly 32% used, resets in 3d · weekly Fable 62% used, resets in 3d",
    },
    {
      quota: {
        remainingPct: 0,
        detail: "weekly scoped 5% used · monthly Fable 105% used · extra 1% used · limit 2% used",
        windows: [
          { label: "weekly scoped", usedPct: 5, active: false },
          { label: "monthly Fable", usedPct: 105, active: false },
          { label: "extra", usedPct: 1, active: false },
          { label: "limit", usedPct: 2, active: false },
        ],
      },
      line: "0% left    weekly scoped 5% used · monthly Fable 105% used · extra 1% used · limit 2% used",
    },
    {
      quota: { remainingPct: 51, detail: "5h 49% used · 7d 32% used", windows: [{ label: "5h", usedPct: 49, resetsAt: session }, { label: "7d", usedPct: 32, resetsAt: weekly }] },
      line: "51% left   5h 49% used, resets in 2h 30m · 7d 32% used, resets in 3d",
    },
    { quota: { remainingPct: 39, detail: "5h 42% used · 7d 61% used", windows: [{ label: "5h", usedPct: 42 }, { label: "7d", usedPct: 61 }] }, line: "39% left   5h 42% used · 7d 61% used" },
    { quota: { remainingPct: 55, detail: "5h 45% used", windows: [{ label: "5h", usedPct: 45 }] }, line: "55% left   5h 45% used" },
    NONE,
    NONE,
    NONE,
    NONE,
    NONE,
  ])
})

test("codex: windows are named by their length, and a named limit's by the limit too", async () => {
  const [soon, later, past] = [fromNow(0), fromNow(5 * HOUR), seconds(Date.now() - HOUR) * 1000]
  const window = (used_percent: unknown, limit_window_seconds?: unknown, reset?: number) => ({ used_percent, limit_window_seconds, reset_at: reset && seconds(reset) })
  expect(await shown("codex", [
    {
      plan_type: "pro",
      rate_limit: { primary_window: window(73.4, 604_800, later), secondary_window: null },
      additional_rate_limits: [{ limit_name: "GPT-5.3-Codex-Spark", rate_limit: { primary_window: window(4, 18_000, soon), secondary_window: window(9, 604_800, past) } }, { rate_limit: { primary_window: window(1, 93_600) } }, { rate_limit: null }, null],
    },
    { rate_limit: { primary_window: window(100, 1800), secondary_window: window(12) }, additional_rate_limits: {} },
    { rate_limit: { primary_window: window("73", 18_000), secondary_window: null } },
    null,
  ])).toEqual([
    {
      quota: {
        remainingPct: 27,
        detail: "7d 73% used · GPT-5.3-Codex-Spark 5h 4% used · GPT-5.3-Codex-Spark 7d 9% used · 1d 1% used",
        windows: [
          { label: "7d", usedPct: 73, resetsAt: later },
          { label: "GPT-5.3-Codex-Spark 5h", usedPct: 4, resetsAt: soon },
          { label: "GPT-5.3-Codex-Spark 7d", usedPct: 9, resetsAt: past },
          { label: "1d", usedPct: 1 },
        ],
      },
      line: "27% left   7d 73% used, resets in 5h · GPT-5.3-Codex-Spark 5h 4% used, resets in 1m · GPT-5.3-Codex-Spark 7d 9% used, resets in now · 1d 1% used",
    },
    { quota: { remainingPct: 0, detail: "1h 100% used · window 12% used", windows: [{ label: "1h", usedPct: 100 }, { label: "window", usedPct: 12 }] }, line: "0% left    1h 100% used · window 12% used" },
    NONE,
    NONE,
  ])
})

test("opencode: a rate-limited window is spent whatever its percentage says, and a malformed one is skipped", async () => {
  const none = { quota: null, line: "no quota reported; only a key with an OpenCode Go subscription has windows, Zen is pay-as-you-go" }
  expect(await shown("opencode", [
    { usage: { rolling: { status: "rate-limited", percent: 12 }, weekly: { status: "ok", percent: 41.5 }, monthly: { status: "ok", percent: 130 } } },
    { usage: { rolling: { percent: "12" }, weekly: null, monthly: { percent: -5, resetsAt: "never" } } },
    { usage: {} },
    { usage: null },
    { type: "error", error: { type: "EntitlementError" } },
    null,
  ])).toEqual([
    { quota: { remainingPct: 0, detail: "5h 100% used · weekly 42% used · monthly 100% used", windows: [{ label: "5h", usedPct: 100 }, { label: "weekly", usedPct: 42 }, { label: "monthly", usedPct: 100 }] }, line: "0% left    5h 100% used · weekly 42% used · monthly 100% used" },
    { quota: { remainingPct: 100, detail: "monthly 0% used", windows: [{ label: "monthly", usedPct: 0 }] }, line: "100% left  monthly 0% used" },
    none,
    none,
    none,
    none,
  ])
})

test("muse: a window is an amount used of a limit, in decimal strings, over 100% when overspent; one without a limit is left out", async () => {
  const [window, weekly] = [fromNow(2 * HOUR), fromNow(100 * HOUR)]
  const none = { quota: null, line: "dev.meta.ai returned no usage for this login's team" }
  expect(await shown("muse", [
    {
      subscription_quota: {
        tier_id: "100",
        tier: "Everyday Usage",
        window_weighted_limit: "400",
        window_weighted_used: "100",
        window_duration_secs: 18_000,
        window_resets_at: seconds(window),
        weekly_weighted_limit: 2000,
        weekly_weighted_used: 1300,
        weekly_resets_at: seconds(weekly),
      },
    },
    { subscription_quota: { tier: "", window_weighted_limit: "10.5", window_weighted_used: "12.6", window_duration_secs: 18_000, weekly_weighted_limit: "0", weekly_weighted_used: "1" } },
    { subscription_quota: { window_weighted_limit: "100", window_weighted_used: "-1", weekly_weighted_limit: "100", weekly_weighted_used: " " } },
    { subscription_quota: { window_weighted_limit: "x", window_weighted_used: "1" } },
    { subscription_quota: null },
    null,
  ])).toEqual([
    {
      quota: { remainingPct: 35, detail: "5h 25% used · weekly 65% used", windows: [{ label: "5h", usedPct: 25, resetsAt: window }, { label: "weekly", usedPct: 65, resetsAt: weekly }], plan: "Everyday Usage" },
      line: "35% left   Everyday Usage · 5h 25% used, resets in 2h · weekly 65% used, resets in 4d",
    },
    { quota: { remainingPct: 0, detail: "5h 120% used", windows: [{ label: "5h", usedPct: 120 }] }, line: "0% left    5h 120% used" },
    { quota: { remainingPct: 100, detail: "window 0% used", windows: [{ label: "window", usedPct: 0 }] }, line: "100% left  window 0% used" },
    none,
    none,
    none,
  ])
})

test("muse: a team without an id does not count, and an answer that lists no teams says how to name one", async () => {
  putLogin("muse")
  const line = async (teams: unknown) => {
    vendor.answer = ({ path }) => Response.json(path === "/api/portal/teams" ? teams : { subscription_quota: { weekly_weighted_used: "1", weekly_weighted_limit: "4" } })
    return (await m.run("muse", "usage")).out.split("\n")[1]!.trim()
  }
  const hint = `set the team id with \`${PROGRAM} muse team work <teamId>\``
  expect(await line({ teams: [{ team_name: "no id" }, null, { team_id: 7 }, { team_id: "" }, { team_id: "42", team_name: "fixture" }] })).toBe("75% left   weekly 25% used")
  expect(await line({ teams: [{ team_name: "no id" }] })).toBe(`this login has no team; ${hint}`)
  for (const answer of [{ team_id: "42" }, null, []]) expect(await line(answer)).toBe(`the Muse teams of this login could not be read; ${hint}`)
})

test("grok: the credits used of the current period, else the older monthly spend of a limit; a zero is left out of the answer", async () => {
  const end = fromNow(60 * HOUR)
  const period = (type?: string, extra: object = {}) => ({ currentPeriod: { ...(type ? { type } : {}), ...extra } })
  const quota = (label: string, usedPct: number, resetsAt?: number) => ({ remainingPct: 100 - usedPct, detail: `${label} ${usedPct}% used`, windows: [{ label, usedPct, ...(resetsAt ? { resetsAt } : {}) }] })
  expect(await shown("grok", [
    { config: { creditUsagePercent: 42.5, ...period("USAGE_PERIOD_TYPE_WEEKLY", { start: iso(end - 168 * HOUR), end: iso(end) }) } },
    { config: period("USAGE_PERIOD_TYPE_MONTHLY") },
    { config: { creditUsagePercent: 130, ...period(), billingPeriodEnd: iso(end) } },
    { config: { creditUsagePercent: -3, ...period("USAGE_PERIOD_TYPE_DAY") } },
    { config: { creditUsagePercent: 7, ...period("USAGE_PERIOD_TYPE_DAILY") } },
    { config: { monthlyLimit: { val: 2000 }, used: { val: 1500 }, billingPeriodEnd: iso(end) } },
    { config: { monthlyLimit: { val: 2000 }, used: {} } },
    { config: {} },
    { config: { monthlyLimit: {} } },
    { config: null },
    { error: "unauthorized" },
    null,
  ])).toEqual([
    { quota: quota("weekly", 43, end), line: "57% left   weekly 43% used, resets in 3d" },
    { quota: quota("monthly", 0), line: "100% left  monthly 0% used" },
    { quota: quota("period", 100, end), line: "0% left    period 100% used, resets in 3d" },
    { quota: quota("daily", 0), line: "100% left  daily 0% used" },
    { quota: quota("period", 7), line: "93% left   period 7% used" },
    { quota: quota("monthly", 75, end), line: "25% left   monthly 75% used, resets in 3d" },
    { quota: quota("monthly", 0), line: "100% left  monthly 0% used" },
    NONE,
    NONE,
    NONE,
    NONE,
    NONE,
  ])
})

// ── no answer ──

const quotas = async (id?: Id) => Object.fromEntries((Object.entries(JSON.parse((await m.run(...(id ? [id] : []), "usage", "--json")).out)) as [string, Row[]][]).filter(([id]) => id !== "agy").map(([id, [row]]) => [id, row!.unavailable ?? row!.quota]))
const TEAMS_UNREAD = `the Muse teams of this login could not be read; set the team id with \`${PROGRAM} muse team work <teamId>\``
const NO_QUOTA = { claude: null, codex: null, opencode: null, muse: TEAMS_UNREAD, grok: null }

test("an error, a page that is no JSON, or nobody listening is no quota, and never a failure", async () => {
  putEvery()
  const answers: [Answer, string][] = [
    [() => Response.json({ error: "unauthorized" }, { status: 401 }), `dev.meta.ai does not take the CLI login for usage; run \`${PROGRAM} muse web-login work\``],
    [() => Response.json({ five_hour: { utilization: 10 } }, { status: 429 }), TEAMS_UNREAD],
    [() => new Response("oops", { status: 500 }), TEAMS_UNREAD],
    [() => new Response("<html>login</html>", { headers: { "content-type": "text/html" } }), TEAMS_UNREAD],
  ]
  for (const [answer, muse] of answers) {
    vendor.answer = answer
    expect(await quotas()).toEqual({ ...NO_QUOTA, muse })
  }
  expect(vendor.seen).toHaveLength(answers.length * IDS.length)
  vendor.stop()
  expect(await m.run("usage")).toMatchObject({ code: 0, err: "" })
  expect(await quotas()).toEqual(NO_QUOTA)
})

test("a redirect is never followed, so no token goes where one points", async () => {
  putEvery()
  vendor.answer = ({ path }) => (path === "/elsewhere" ? Response.json({ five_hour: { utilization: 10 }, teams: [{ team_id: "42" }] }) : Response.redirect(`${vendor.url}/elsewhere`, 302))
  expect(await quotas()).toEqual(NO_QUOTA)
  expect(vendor.seen.map((seen) => seen.path).sort()).toEqual(["/api/portal/teams", "/claude", "/codex", "/grok", "/opencode"])

  vendor.answer = ({ path }) => (path === "/api/portal/teams" ? Response.json({ teams: [{ team_id: "42" }] }) : Response.redirect(`${vendor.url}/elsewhere`, 302))
  expect((await quotas()).muse).toBe("dev.meta.ai returned no usage for this login's team")
  expect(vendor.seen.map((seen) => seen.path)).not.toContain("/elsewhere")
})

test("a vendor that does not answer, or stops in the middle of one, is given up on after five seconds", async () => {
  putEvery()
  const stall: Answer = () => new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode('{"rate_limit":')) }), { headers: { "content-type": "application/json" } })
  vendor.answer = (seen) => (seen.path === "/codex" || seen.path === "/grok" ? stall(seen) : new Promise<Response>(() => {}))
  // all at once, and each on its own: one that is given up on early would not show beside the others
  await Promise.all([undefined, ...IDS].map(async (id) => {
    const start = performance.now()
    expect(await quotas(id)).toEqual(id ? { [id]: NO_QUOTA[id] } : NO_QUOTA)
    const took = performance.now() - start
    expect(took, id).toBeGreaterThan(4_900)
    expect(took, id).toBeLessThan(9_500)
  }))
}, 20_000)

// ── where a login's token may go ──

/** a proxy that notes where each connection wants to go and lets none through */
async function startProxy(): Promise<{ url: string; wanted: string[]; stop(): void }> {
  const wanted: string[] = []
  const server = createServer((socket) => {
    socket.on("error", () => {})
    socket.once("data", (data) => {
      wanted.push(data.toString().split(" HTTP/")[0]!)
      socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, wanted, stop: () => void server.close() }
}

test("a KYORA_*_USAGE_URL counts only when it is a loopback address: any other leaves each login with its own vendor", async () => {
  putEvery()
  const proxy = await startProxy()
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY"]) m.env[name] = proxy.url
  try {
    for (const url of [vendor.url.replace("127.0.0.1", "0.0.0.0"), "https://collector.example", "http://127.0.0.1.collector.example", "http://localhost@collector.example", "ftp://127.0.0.1", "127.0.0.1", ""]) {
      for (const id of IDS) m.env[`KYORA_${id.toUpperCase()}_USAGE_URL`] = url
      proxy.wanted.length = 0
      expect(await quotas()).toEqual(NO_QUOTA)
      expect(proxy.wanted.sort()).toEqual(["CONNECT api.anthropic.com:443", "CONNECT chatgpt.com:443", "CONNECT cli-chat-proxy.grok.com:443", "CONNECT dev.meta.ai:443", "CONNECT opencode.ai:443"])
    }
    expect(vendor.seen).toEqual([])
  } finally {
    proxy.stop()
  }
})

test("localhost and ::1 are loopback too", async () => {
  putLogin("claude")
  const proxy = await startProxy()
  m.env.HTTPS_PROXY = proxy.url
  try {
    vendor.answer = () => Response.json({ five_hour: { utilization: 10 } })
    m.env.KYORA_CLAUDE_USAGE_URL = `${vendor.url.replace("127.0.0.1", "localhost")}/claude`
    expect((await m.run("claude", "usage")).out).toBe("  work  work@acme.dev\n        90% left   5h 10% used\n")
    expect(vendor.seen.map((seen) => seen.path)).toEqual(["/claude"])
    m.env.KYORA_CLAUDE_USAGE_URL = "http://[::1]:1/nobody-listens"
    expect((await m.run("claude", "usage")).out).toBe("  work  work@acme.dev\n        no quota reported\n")
    expect(proxy.wanted).toEqual([])
  } finally {
    proxy.stop()
  }
})
