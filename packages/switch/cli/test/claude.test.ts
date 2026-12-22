import { expect, test } from "bun:test"
import { chmodSync, readdirSync, rmSync } from "node:fs"
import { account, anHourAgo, CLAUDE_CLIENT_ID, claudeConfig, credentials, inAnHour, liveCredentials, logIntoClaude, putClaudeSlot, slotCredentials, useClaudeVendor } from "./support/claude"
import { PROGRAM } from "./support/command"
import { fingerprint } from "./support/login"
import { useMachine } from "./support/machine"
import { startProxy } from "./support/vendor"

const m = useMachine()
const claude = useClaudeVendor(m)

const NOT_LOGGED_IN = "[kyora-switch] Claude Code is not logged in: run `claude` and use /login\n"
const pretty = (value: object) => `${JSON.stringify(value, null, 2)}\n`

/** .claude.json as Claude Code keeps it: the account between fields that belong to the machine or that it fetches again */
const machineState = (oauthAccount?: object) => ({
  numStartups: 42,
  ...(oauthAccount ? { oauthAccount } : {}),
  userID: "install-id",
  machineID: "machine-id",
  projects: { "/repo": { history: [1] } },
  modelAccessCache: { a: 1 },
  hasAvailableSubscription: true,
  subscriptionNoticeCount: 3,
  autoUpdates: true,
})

test("a save stores the credentials byte for byte and the account alone, named by email, org and plan", async () => {
  const oauthAccount = { accountUuid: "uuid-1", emailAddress: "work@acme.dev", organizationName: "Acme", seatTier: "team_premium", billingType: "stripe" }
  const blob = '{ "claudeAiOauth": {"accessToken":"work-token"},\n "mcpOAuth": {} }\n'
  m.write(liveCredentials(m), blob)
  m.write(claudeConfig(m), machineState(oauthAccount))
  expect(await m.run("claude", "save", "work")).toMatchObject({ code: 0, out: `saved claude "work": work@acme.dev · Acme · team_premium\n  ${m.slot("claude", "work")}\n`, err: "" })

  expect(readdirSync(m.slot("claude", "work")).sort()).toEqual(["account.json", "credentials.json", "slot.json"])
  expect(m.read(slotCredentials(m, "work"))).toBe(blob)
  expect(m.read(m.slot("claude", "work", "account.json"))).toBe(pretty({ oauthAccount }))
  const slot = m.json(m.slot("claude", "work", "slot.json"))
  expect(slot).toEqual({ name: "work", provider: "claude", identity: { account: "work@acme.dev", org: "Acme", plan: "team_premium" }, createdAt: expect.any(Number), updatedAt: slot.createdAt, live: fingerprint("work-token") })
  for (const file of ["account.json", "credentials.json", "slot.json"]) expect(m.mode(m.slot("claude", "work", file))).toBe(0o600)

  // no .claude.json: a login without an account
  rmSync(claudeConfig(m))
  expect((await m.run("claude", "save", "nameless")).out).toBe(`saved claude "nameless": unknown account\n  ${m.slot("claude", "nameless")}\n`)
  expect(m.read(m.slot("claude", "nameless", "account.json"))).toBe("{}\n")
})

test("nothing is saved, listed as live or cleared when nothing is logged in", async () => {
  expect(await m.run("claude", "save", "work")).toMatchObject({ code: 2, out: "", err: NOT_LOGGED_IN })
  expect(await m.run("claude", "sync")).toMatchObject({ code: 0, out: "claude   not logged in: nothing to sync\n", err: "" })
  expect(await m.run("claude", "clear")).toMatchObject({ code: 0, out: "claude is already signed out: run `claude` and use /login\n", err: "" })
  expect((await m.run("status")).out).toStartWith("claude   not logged in: run `claude` and use /login\n")
  expect(m.exists(m.slot("claude", "work"))).toBe(false)
})

test("a load swaps the credentials and the account, and nothing else of Claude Code's", async () => {
  m.write(liveCredentials(m), credentials("home", inAnHour()), 0o644)
  m.write(claudeConfig(m), machineState({ emailAddress: "home@me.dev" }))
  chmodSync(liveCredentials(m), 0o644)
  chmodSync(claudeConfig(m), 0o644)
  const own = { "policy-limits.json": '{"for":"home@me.dev"}', "remote-settings.json": '{"enabledPlugins":{"team-tools":true}}' }
  for (const [file, text] of Object.entries(own)) m.write(`${m.env.CLAUDE_CONFIG_DIR}/${file}`, text)
  const oauthAccount = { emailAddress: "work@acme.dev", organizationName: "Acme" }
  const work = credentials("work", inAnHour())
  // a slot's account.json never carries more than the account; what else one holds is not put live
  m.putSlot("claude", "work", { account: "work@acme.dev", org: "Acme" }, { "credentials.json": work, "account.json": { oauthAccount, userID: "other-install" } })

  expect(await m.run("claude", "load", "work")).toMatchObject({ code: 0, out: 'claude → "work": work@acme.dev · Acme\n' })
  expect(m.read(liveCredentials(m))).toBe(work)
  expect(m.mode(liveCredentials(m))).toBe(0o600)
  expect(m.read(claudeConfig(m))).toBe(pretty(machineState(oauthAccount)))
  if (process.platform !== "win32") expect(m.mode(claudeConfig(m))).toBe(0o644)
  for (const [file, text] of Object.entries(own)) expect(m.read(`${m.env.CLAUDE_CONFIG_DIR}/${file}`)).toBe(text)
  expect(readdirSync(m.env.CLAUDE_CONFIG_DIR!).sort()).toEqual([".claude.json", ".credentials.json", "policy-limits.json", "remote-settings.json"])
})

test("a load writes every number in .claude.json back as JavaScript does", async () => {
  let seed = 7
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
  const numbers = [
    "1797936261978.40625", "9007199254740993", "-9007199254740993", "12345678901234567890", "1e16", "1e20", "1e21", "1.5e300", "0.000001", "0.0000001", "5e-324", "-0", "2.50", "100.0",
    // file times, ties between two shortest spellings, and prices
    ...Array.from({ length: 1000 }, () => `${1797936261978 + random(1e9)}.${String(random(1e6)).padStart(6, "0")}`),
    ...Array.from({ length: 1000 }, () => `${1797936261978 + random(1e9)}${String((2 * random(16) + 1) / 32).slice(1)}`),
    ...Array.from({ length: 1000 }, () => `${random(100)}.${String(random(1e9)).padStart(9, "0")}`),
  ]
  m.write(claudeConfig(m), `{"numStartups":42,"numbers":[${numbers.join(",")}]}`)
  putClaudeSlot(m, "work", "work@acme.dev", "work")
  expect((await m.run("claude", "load", "work")).code).toBe(0)
  const { oauthAccount } = JSON.parse(account("work@acme.dev"))
  expect(m.read(claudeConfig(m))).toBe(pretty({ numStartups: 42, numbers: JSON.parse(`[${numbers.join(",")}]`), oauthAccount }))
})

test("a load onto a machine Claude Code never ran on makes both files, private to the user", async () => {
  putClaudeSlot(m, "work", "work@acme.dev", "work")
  expect((await m.run("claude", "load", "work")).code).toBe(0)
  expect(m.read(liveCredentials(m))).toBe(m.read(slotCredentials(m, "work")))
  expect(m.read(claudeConfig(m))).toBe(account("work@acme.dev"))
  expect([m.mode(liveCredentials(m)), m.mode(claudeConfig(m))]).toEqual([0o600, 0o600])
})

test("without CLAUDE_CONFIG_DIR the credentials are in ~/.claude and the account in ~/.claude.json", async () => {
  m.write(m.at("home", ".claude", ".credentials.json"), credentials("home", inAnHour()))
  m.write(m.at("home", ".claude.json"), machineState({ emailAddress: "home@me.dev" }))
  putClaudeSlot(m, "work", "work@acme.dev", "work")
  expect(await m.runWith({ CLAUDE_CONFIG_DIR: undefined }, "claude", "save", "home")).toMatchObject({ code: 0, out: `saved claude "home": home@me.dev\n  ${m.slot("claude", "home")}\n` })
  expect((await m.runWith({ CLAUDE_CONFIG_DIR: undefined }, "claude", "load", "work")).code).toBe(0)
  expect(m.read(m.at("home", ".claude", ".credentials.json"))).toBe(m.read(slotCredentials(m, "work")))
  expect(m.read(m.at("home", ".claude.json"))).toBe(pretty(machineState({ emailAddress: "work@acme.dev" })))
  expect(m.exists(claudeConfig(m))).toBe(false)
})

test("a load of a slot with no account removes the live one", async () => {
  m.write(liveCredentials(m), credentials("home", inAnHour()))
  m.write(claudeConfig(m), machineState({ emailAddress: "home@me.dev" }))
  m.putSlot("claude", "nameless", {}, { "credentials.json": credentials("work", inAnHour()), "account.json": "{}\n" })
  expect(await m.run("claude", "load", "nameless")).toMatchObject({ code: 0, out: 'claude → "nameless": unknown account\n' })
  expect(m.read(claudeConfig(m))).toBe(pretty(machineState()))
})

test("a load refuses a slot with no credentials and leaves the live login alone", async () => {
  logIntoClaude(m, "home@me.dev", "home")
  const before = [m.read(liveCredentials(m)), m.read(claudeConfig(m))]
  m.putSlot("claude", "empty", { account: "work@acme.dev" }, { "account.json": account("work@acme.dev") })
  const refused = await m.run("claude", "load", "empty")
  expect(refused).toMatchObject({ code: 2, out: "" })
  expect(refused.err).toEndWith("[kyora-switch] slot has no Claude credentials\n")
  expect([m.read(liveCredentials(m)), m.read(claudeConfig(m))]).toEqual(before)
})

test("a clear drops the credentials and the account, keeps machine state, and a slot saved before still loads", async () => {
  const oauthAccount = { emailAddress: "work@acme.dev", organizationName: "Acme" }
  const blob = credentials("work", inAnHour())
  m.write(liveCredentials(m), blob)
  m.write(claudeConfig(m), machineState(oauthAccount))
  expect((await m.run("claude", "save", "work")).code).toBe(0)

  expect(await m.run("claude", "clear")).toMatchObject({
    code: 0,
    out: "claude signed out locally: work@acme.dev · Acme\n  the account keeps its session, so a saved slot still loads; run `claude` and use /login for another one\n",
    err: "",
  })
  expect(m.exists(liveCredentials(m))).toBe(false)
  expect(m.read(claudeConfig(m))).toBe(pretty(machineState()))
  expect((await m.run("claude", "save", "again")).err).toBe(NOT_LOGGED_IN)
  const [backup] = readdirSync(m.slot("backups", "claude"))
  expect(m.read(m.slot("backups", "claude", backup!, "credentials.json"))).toBe(blob)

  expect((await m.run("claude", "load", "work")).code).toBe(0)
  expect(m.read(liveCredentials(m))).toBe(blob)
  // the account goes back in as a new field, so after the ones that stayed
  expect(m.read(claudeConfig(m))).toBe(pretty({ ...machineState(), oauthAccount }))
})

test("usage --json tells when the access token expires, for a login that says so", async () => {
  const expiresAt = inAnHour()
  for (const [text, expected] of [
    [JSON.stringify({ claudeAiOauth: { accessToken: "t", expiresAt } }), expiresAt],
    [JSON.stringify({ claudeAiOauth: { accessToken: "t" } }), undefined],
    ["{not json", undefined],
  ] as const) {
    m.write(liveCredentials(m), text)
    m.write(claudeConfig(m), account("work@acme.dev"))
    const shown = await m.run("claude", "usage", "--json")
    expect(shown).toMatchObject({ code: 0, err: "" })
    const row = { provider: "claude", slot: null, account: "work@acme.dev", live: true, quota: null, ...(expected ? { expiresAt: expected } : {}), note: "not saved to a slot" }
    expect(shown.out).toBe(`${JSON.stringify({ claude: [row] }, null, 2)}\n`)
  }
})

test("usage asks for the quota with the stored access token", async () => {
  putClaudeSlot(m, "work", "work@acme.dev", "work")
  expect((await m.run("claude", "usage")).out).toBe("  work  work@acme.dev\n        no quota reported\n")
  expect(claude.seen).toHaveLength(1)
  expect(claude.seen[0]).toMatchObject({ method: "GET", path: "/usage", headers: { authorization: "Bearer AT-work", "anthropic-beta": "oauth-2025-04-20" }, body: "" })
})

test("a renewal rotates the tokens and keeps everything else in the blob", async () => {
  const blob = (tokens: object, rest: object = {}) =>
    JSON.stringify({ mcpOAuth: { linear: { accessToken: "keep-me" } }, claudeAiOauth: { ...tokens, subscriptionType: "max", ...rest } })
  const text = blob({ accessToken: "old-access", refreshToken: "old-refresh", expiresAt: 1 }, { scopes: ["user:inference", "user:mcp"] })
  m.putSlot("claude", "work", { account: "work@acme.dev" }, { "credentials.json": text, "account.json": account("work@acme.dev") })
  claude.reply = () => Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 28_800, refresh_token_expires_in: 2_332_800, scope: "user:inference user:profile" })

  const before = Date.now()
  expect(await m.run("claude", "refresh")).toMatchObject({ code: 0, out: "  work  work@acme.dev\n        no quota reported\n", err: "" })
  expect(claude.seen.map((seen) => seen.path)).toEqual(["/token", "/usage"])
  expect(claude.seen[0]).toMatchObject({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: "old-refresh", client_id: CLAUDE_CLIENT_ID, scope: "user:inference user:mcp" }),
  })
  expect(claude.seen[1]!.headers.authorization).toBe("Bearer new-access")

  const renewed = m.read(slotCredentials(m, "work"))
  const { expiresAt, refreshTokenExpiresAt } = JSON.parse(renewed).claudeAiOauth
  expect(expiresAt).toBeGreaterThanOrEqual(before + 28_800_000)
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + 28_800_000)
  expect(refreshTokenExpiresAt - expiresAt).toBe(2_332_800_000 - 28_800_000)
  expect(renewed).toBe(blob({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt }, { scopes: ["user:inference", "user:profile"], refreshTokenExpiresAt }))
  expect(m.json(m.slot("claude", "work", "slot.json"))).toEqual({ name: "work", provider: "claude", identity: { account: "work@acme.dev" }, createdAt: 1, updatedAt: 1, renewedFrom: fingerprint("old-refresh") })
})

test("a renewal keeps the refresh token it sent, and its expiry, when the answer has none", async () => {
  m.putSlot("claude", "work", { account: "work@acme.dev" }, { "credentials.json": { claudeAiOauth: { accessToken: "old", refreshToken: "old-refresh", expiresAt: 1, refreshTokenExpiresAt: 42 } } })
  claude.reply = () => Response.json({ access_token: "new-access", expires_in: 100 })
  expect((await m.run("claude", "refresh")).code).toBe(0)
  const { expiresAt } = m.json(slotCredentials(m, "work")).claudeAiOauth
  expect(expiresAt).toBeGreaterThan(Date.now())
  expect(m.read(slotCredentials(m, "work"))).toBe(JSON.stringify({ claudeAiOauth: { accessToken: "new-access", refreshToken: "old-refresh", expiresAt, refreshTokenExpiresAt: 42 } }))
  // the login had no scopes, so it asked for none
  expect(JSON.parse(claude.seen[0]!.body).scope).toBe("")
})

test("KYORA_CLAUDE_CLIENT_ID renews as another client", async () => {
  putClaudeSlot(m, "work", "work@acme.dev", "work", anHourAgo())
  claude.valid = new Set(["work"])
  await m.runWith({ KYORA_CLAUDE_CLIENT_ID: "another-client" }, "claude", "refresh")
  expect(JSON.parse(claude.seen[0]!.body)).toEqual({ grant_type: "refresh_token", refresh_token: "work", client_id: "another-client", scope: "user:inference" })
})

test("a login with no refresh token is not renewed, live or not, and says why", async () => {
  const text = JSON.stringify({ claudeAiOauth: { accessToken: "a", expiresAt: anHourAgo() } })
  m.putSlot("claude", "work", { account: "work@acme.dev" }, { "credentials.json": text })
  m.write(liveCredentials(m), text.replace('"a"', '"live"'))
  const why = "no refresh token is stored: log in again and save"
  expect(await m.run("claude", "refresh")).toMatchObject({
    code: 0,
    out: `* live  unknown account\n        access token expired 1h ago; not renewed: ${why}\n        not saved to a slot\n  work  work@acme.dev\n        access token expired 1h ago; not renewed: ${why}\n`,
    err: `[kyora-switch] claude: live login not renewed: ${why}\n[kyora-switch] claude "work": login not renewed: ${why}\n`,
  })
  expect(claude.spent()).toEqual([])
  // and usage says who could
  expect((await m.run("claude", "usage")).out).toContain(`not renewed: ${why}`)
})

test("a refused renewal says why, without the token or the body", async () => {
  const answers: [() => Response, string][] = [
    [() => Response.json({ error: "invalid_grant", error_description: "fake-secret-detail" }, { status: 400 }), "the stored refresh token was already used or revoked: log in again and save"],
    [() => Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "90" } }), "rate limited, try again in 2m"],
    [() => Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "20" } }), "rate limited, try again in 20s"],
    [() => Response.json({ error: "rate_limited" }, { status: 429 }), "rate limited, try again in later"],
    [() => new Response("fake-secret-detail", { status: 503 }), "server error (HTTP 503), try again later"],
    [() => Response.json({ error: "invalid_grant" }, { status: 502 }), "server error (HTTP 502), try again later"],
    [() => new Response("fake-secret-detail", { status: 400 }), "the token server refused it (HTTP 400)"],
    [() => Response.json({ error: "invalid_client", error_description: "fake-secret-detail" }, { status: 401 }), "the token server refused it (HTTP 401, invalid_client)"],
    [() => Response.json({ error: "fake secret detail" }, { status: 400 }), "the token server refused it (HTTP 400)"],
    [() => Response.json({ token_type: "bearer" }), "the token server's answer had no access token"],
    [() => new Response("fake-secret-detail"), "the token server sent an unreadable answer"],
  ]
  const names = answers.map((_, index) => `s${String(index).padStart(2, "0")}`)
  const at = anHourAgo()
  for (const name of names) putClaudeSlot(m, name, `${name}@acme.dev`, `fake-spent-${name}`, at)
  const left = answers.map(([answer]) => answer)
  claude.reply = () => left.shift()!()

  const result = await m.run("claude", "refresh")
  expect(claude.spent()).toEqual(names.map((name) => `fake-spent-${name}`))
  expect(result.err).toBe(answers.map(([, why], index) => `[kyora-switch] claude "${names[index]}": login not renewed: ${why}\n`).join(""))
  expect(result).toMatchObject({ code: 0, out: answers.map(([, why], index) => `  ${names[index]}  ${names[index]}@acme.dev\n       access token expired 1h ago; not renewed: ${why}\n`).join("") })
  expect(result.all).not.toContain("fake-")
  for (const name of names) expect(m.read(slotCredentials(m, name))).toBe(credentials(`fake-spent-${name}`, at))
  expect(m.read(m.slot("claude", ".renewal-failures.json"))).not.toContain("fake-")
})

test("a token server that cannot be reached is a network error", async () => {
  putClaudeSlot(m, "work", "work@acme.dev", "fake-spent", anHourAgo())
  const why = "network error: could not reach the token server"
  expect(await m.runWith({ KYORA_CLAUDE_TOKEN_URL: "http://127.0.0.1:1/token" }, "claude", "refresh")).toMatchObject({
    code: 0,
    out: `  work  work@acme.dev\n        access token expired 1h ago; not renewed: ${why}\n`,
    err: `[kyora-switch] claude "work": login not renewed: ${why}\n`,
  })
})

test("token URL overrides follow the same rules as the usage ones", async () => {
  putClaudeSlot(m, "work", "work@acme.dev", "fake-spent", anHourAgo())
  const proxy = await startProxy()
  try {
    for (const url of [`${claude.url.replace("127.0.0.1", "0.0.0.0")}/token`, "127.0.0.1", ""]) {
      proxy.wanted.length = 0
      expect((await m.runWith({ HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url, KYORA_CLAUDE_TOKEN_URL: url }, "claude", "refresh")).code).toBe(0)
      expect(proxy.wanted).toContain("CONNECT platform.claude.com:443")
    }
    expect(claude.spent()).toEqual([])
  } finally {
    proxy.stop()
  }
})

test("usage points at refresh for a slot whose access token lapsed", async () => {
  putClaudeSlot(m, "work", "work@acme.dev", "work", anHourAgo())
  expect((await m.run("claude", "usage")).out).toBe(`  work  work@acme.dev\n        access token expired 1h ago; \`${PROGRAM} refresh\` renews it\n`)
  expect(claude.spent()).toEqual([])
})
