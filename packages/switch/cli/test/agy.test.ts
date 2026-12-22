import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Agy, decodeLogin, encodeLogin, EXPIRED, fingerprint, idToken, login } from "./support/agy"
import { PROGRAM } from "./support/command"
import { keychainTest, useMachine } from "./support/machine"
import { startVendor, type Answer, type Vendor } from "./support/vendor"

const HOUR = 3_600_000

let vendor: Vendor

beforeEach(() => {
  vendor = startVendor()
})

afterEach(() => vendor.stop())

const refuseClient: Answer = () => Response.json({ error: "invalid_client" }, { status: 401 })
const formOf = (body: string) => Object.fromEntries(new URLSearchParams(body))
const codeAssist = (routes: Record<string, () => Response>): Answer => ({ path }) => routes[path.replace("/v1internal:", "")]?.() ?? new Response("not found", { status: 404 })

describe("a stored slot, with no keychain on the machine", () => {
  const m = useMachine()
  const putSlot = (name: string, blob = login(name)) => m.putSlot("agy", name, { account: `${name}@example.test` }, { "keychain.txt": blob })
  const stored = (name: string) => m.read(m.slot("agy", name, "keychain.txt"))
  const usage = async () => JSON.parse((await m.run("agy", "usage", "--json")).out).agy

  test("there is no live login to read, and a load is refused before it begins", async () => {
    putSlot("work")
    expect(await m.run("agy", "save", "home")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Antigravity is not logged in: run `agy` and sign in\n" })
    expect(await m.run("agy", "load", "work")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] agy keeps its login in the macOS keychain, which kyora-switch cannot write on this platform\n" })
    for (const path of ["backups", "switch-history.jsonl", "switch-history.gaps.jsonl"]) expect(m.exists(m.slot(path))).toBe(false)
    expect((await m.run("doctor")).out).toEndWith("\nagy: Antigravity\n  macOS keychain (not available on this platform)\n  status:  not logged in: run `agy` and sign in\n  running: no\n  slots:   1\n")
  })

  test("refresh trades the refresh token for the client the ID token names, keeping the refresh token and the rest of the login", async () => {
    vendor.answer = () => Response.json({ access_token: "fake-renewed", expires_in: 3600, token_type: "Bearer" })
    m.env.KYORA_AGY_TOKEN_URL = `${vendor.url}/token`
    putSlot("work", login("work", { expiry: EXPIRED }))
    const before = Date.now()
    expect(await m.run("agy", "refresh")).toMatchObject({ code: 0, out: "  work  work@example.test\n        no quota reported\n", err: "" })
    expect(vendor.seen).toHaveLength(1)
    expect(vendor.seen[0]).toMatchObject({ method: "POST", path: "/token", body: "grant_type=refresh_token&refresh_token=fake-refresh-work&client_id=fake-client.apps.example" })
    expect(vendor.seen[0]!.headers["content-type"]).toStartWith("application/x-www-form-urlencoded")

    const renewed = decodeLogin(stored("work"))
    const { expiry } = renewed.token
    expect(Date.parse(expiry)).toBeGreaterThanOrEqual(before + HOUR)
    expect(Date.parse(expiry)).toBeLessThanOrEqual(Date.now() + HOUR)
    const was = decodeLogin(login("work"))
    expect(stored("work")).toBe(encodeLogin({ ...was, token: { ...was.token, access_token: "fake-renewed", expiry: new Date(Date.parse(expiry)).toISOString() } }))
    expect(m.json(m.slot("agy", "work", "slot.json")).renewedFrom).toBeUndefined()
  })

  test("a refresh is not sent on to where the token server redirects", async () => {
    vendor.answer = () => new Response(null, { status: 307, headers: { location: `${vendor.url}/elsewhere` } })
    m.env.KYORA_AGY_TOKEN_URL = `${vendor.url}/token`
    putSlot("work", login("work", { expiry: EXPIRED }))
    expect((await m.run("agy", "refresh")).err).toBe('[kyora-switch] agy "work": login not renewed: network error: could not reach the token server\n')
    expect(vendor.seen.map(({ path }) => path)).toEqual(["/token"])
  })

  test("a refresh token, token type and ID token Google sends along replace the stored ones", async () => {
    const id_token = idToken({ email: "work@example.test", azp: "other-client.apps.example" })
    vendor.answer = () => Response.json({ access_token: "fake-renewed", token_type: "bearer", refresh_token: "fake-refresh-rotated", id_token })
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    putSlot("work", login("work", { expiry: EXPIRED }))
    await m.run("agy", "refresh")
    expect(stored("work")).toBe(encodeLogin({
      token: { access_token: "fake-renewed", token_type: "bearer", refresh_token: "fake-refresh-rotated", expiry: EXPIRED },
      auth_method: "consumer",
      id_token,
    }))
    expect(m.json(m.slot("agy", "work", "slot.json")).renewedFrom).toBe(fingerprint("fake-refresh-work"))
  })

  test("refresh sends a configured client secret; a client refused without one renews only through agy, once live", async () => {
    vendor.answer = refuseClient
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    putSlot("work", login("work", { expiry: EXPIRED }))
    const refused = await m.run("agy", "refresh")
    expect(refused.err).toBe('[kyora-switch] agy "work": login not renewed: the token server refused it (HTTP 401, invalid_client); without agy\'s client secret only the live login renews, through agy: load this slot, then refresh\n')
    expect(formOf(vendor.seen[0]!.body)).toEqual({ grant_type: "refresh_token", refresh_token: "fake-refresh-work", client_id: "fake-client.apps.example" })

    const again = await m.runWith({ KYORA_AGY_OAUTH_CLIENT_SECRET: "fake-secret" }, "agy", "refresh")
    expect(again.err).toBe('[kyora-switch] agy "work": login not renewed: the token server refused it (HTTP 401, invalid_client)\n')
    expect(formOf(vendor.seen[1]!.body)).toEqual({ grant_type: "refresh_token", refresh_token: "fake-refresh-work", client_id: "fake-client.apps.example", client_secret: "fake-secret" })
    expect(refused.all + again.all).not.toMatch(/fake-refresh|fake-secret/)
    expect(stored("work")).toBe(login("work", { expiry: EXPIRED }))
  })

  test("a spent refresh token says to log in again", async () => {
    vendor.answer = () => Response.json({ error: "invalid_grant" }, { status: 400 })
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    putSlot("work", login("work", { expiry: EXPIRED }))
    expect((await m.run("agy", "refresh")).err).toBe('[kyora-switch] agy "work": login not renewed: the stored refresh token was already used or revoked: log in again and save\n')
  })

  test("a login that cannot be renewed says what it lacks, without a token call", async () => {
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    putSlot("bare", encodeLogin({ token: { access_token: "fake-access", expiry: EXPIRED } }))
    putSlot("clientless", encodeLogin({ token: { access_token: "fake-access", refresh_token: "fake-refresh", expiry: EXPIRED } }))
    expect((await m.run("agy", "refresh")).err).toBe([
      '[kyora-switch] agy "bare": login not renewed: no refresh token is stored: log in to agy again and save',
      '[kyora-switch] agy "clientless": login not renewed: the stored login names no OAuth client: log in to agy again and save',
      "",
    ].join("\n"))
    expect(vendor.seen).toEqual([])

    putSlot("work", login("work", { expiry: EXPIRED }))
    expect((await m.run("agy", "refresh")).err).toContain('agy "work": login not renewed: the token server\'s answer had no access token\n')
  })

  test("quota reads the login's project, then the quota summary's buckets, with the slot's access token", async () => {
    const resets = [Date.now() + 3 * HOUR + 20_000, Date.now() + 50 * HOUR]
    vendor.answer = codeAssist({
      loadCodeAssist: () => Response.json({ cloudaicompanionProject: "fake-project", currentTier: { id: "standard-tier", name: "Google AI Ultra" } }),
      retrieveUserQuotaSummary: () => Response.json({
        groups: [{ displayName: "Agent", buckets: [
          { window: "5h", remainingFraction: 0.75, resetTime: new Date(resets[0]!).toISOString() },
          { window: "weekly", resetTime: new Date(resets[1]!).toISOString() },
          { window: "off", remainingFraction: 1, disabled: true },
        ] }],
      }),
    })
    m.env.KYORA_AGY_USAGE_URL = vendor.url
    putSlot("work")
    expect(await usage()).toEqual([{
      provider: "agy",
      slot: "work",
      account: "work@example.test",
      live: false,
      quota: {
        remainingPct: 0,
        detail: "Agent 5h 25% used · Agent weekly 100% used",
        windows: [{ label: "Agent 5h", usedPct: 25, resetsAt: resets[0] }, { label: "Agent weekly", usedPct: 100, resetsAt: resets[1] }],
        plan: "Google AI Ultra",
      },
      expiresAt: Date.parse("2099-01-01T08:00:00.123Z"),
    }])
    expect(vendor.seen.map(({ method, path, body }) => ({ method, path, body: JSON.parse(body) }))).toEqual([
      { method: "POST", path: "/v1internal:loadCodeAssist", body: { metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" } } },
      { method: "POST", path: "/v1internal:retrieveUserQuotaSummary", body: { project: "fake-project" } },
    ])
    for (const { headers } of vendor.seen) expect(headers).toMatchObject({ authorization: "Bearer fake-access-work", "content-type": "application/json", accept: "application/json" })
    expect((await m.run("agy", "usage")).out).toBe("  work  work@example.test\n        0% left    Google AI Ultra · Agent 5h 25% used, resets in 3h · Agent weekly 100% used, resets in 2d\n")
  })

  test("without a summary, quota reads retrieveUserQuota's per model buckets; KYORA_SWITCH_DEBUG names the calls, never a value", async () => {
    vendor.answer = codeAssist({
      loadCodeAssist: () => Response.json({ cloudaicompanionProject: { id: "fake-project" } }),
      retrieveUserQuota: () => Response.json({ buckets: [{ modelId: "gemini-pro", remainingFraction: 0.4, resetTime: "2099-01-01T00:00:00Z", tokenType: "REQUESTS" }] }),
    })
    m.env.KYORA_AGY_USAGE_URL = `${vendor.url}/`
    putSlot("work")
    const traced = await m.runWith({ KYORA_SWITCH_DEBUG: "1" }, "agy", "usage", "--json")
    expect(JSON.parse(traced.out).agy[0].quota).toEqual({ remainingPct: 40, detail: "gemini-pro 60% used", windows: [{ label: "gemini-pro", usedPct: 60, resetsAt: Date.parse("2099-01-01T00:00:00Z") }] })
    expect(traced.err).toBe("agy loadCodeAssist: HTTP 200 (cloudaicompanionProject)\nagy retrieveUserQuotaSummary: HTTP 404\nagy retrieveUserQuota: HTTP 200 (buckets)\n")
    expect(vendor.seen.map(({ path }) => path)).toEqual(["/v1internal:loadCodeAssist", "/v1internal:retrieveUserQuotaSummary", "/v1internal:retrieveUserQuota"])
    expect(JSON.parse(vendor.seen[2]!.body)).toEqual({ project: "fake-project" })
  })

  test("buckets that share a model but not a token type are two windows, the tightest one counting", async () => {
    vendor.answer = codeAssist({
      loadCodeAssist: () => Response.json({ cloudaicompanionProject: "fake-project" }),
      retrieveUserQuota: () => Response.json({ buckets: [
        { modelId: "gemini-pro", tokenType: "REQUESTS", remainingFraction: 0.9, resetTime: "2099-01-01T00:00:00Z" },
        { modelId: "gemini-pro", tokenType: "WTUS", resetTime: "2099-01-01T00:00:00Z" },
        { modelId: "gemini-pro", tokenType: "WTUS", resetTime: "2099-01-01T00:00:00Z" },
      ] }),
    })
    m.env.KYORA_AGY_USAGE_URL = vendor.url
    putSlot("work")
    expect((await usage())[0].quota).toMatchObject({ remainingPct: 0, detail: "gemini-pro requests 10% used · gemini-pro wtus 100% used" })
  })

  test("an expired access token is never sent, and a refused one says so", async () => {
    vendor.answer = () => new Response("", { status: 401 })
    m.env.KYORA_AGY_USAGE_URL = vendor.url
    putSlot("old", login("old", { expiry: new Date(Date.now() - 2 * HOUR).toISOString() }))
    expect((await m.run("agy", "usage")).out).toBe(`  old  old@example.test\n       access token expired 2h ago; \`${PROGRAM} refresh\` renews it\n`)
    expect(vendor.seen).toEqual([])
    putSlot("work")
    expect((await usage())[1]).toMatchObject({ slot: "work", quota: null, unavailable: "Google refused the stored access token: run agy once, or refresh this slot" })
    expect(vendor.seen.map(({ path, headers }) => [path, headers.authorization])).toEqual([["/v1internal:loadCodeAssist", "Bearer fake-access-work"]])
  })
})

describe("the login in the keychain", () => {
  const m = useMachine({ keychain: true })
  const agy = new Agy(m)
  const usage = async () => JSON.parse((await m.run("agy", "usage", "--json")).out).agy
  const stored = (name: string) => agy.stored(name, "keychain.txt")

  async function save(name: string, blob = login(name)): Promise<void> {
    agy.live = blob
    expect((await m.run("agy", "save", name)).code).toBe(0)
  }

  keychainTest("a login is saved as it is, with its account, its expiry and its grant", async () => {
    agy.live = login("work")
    expect(await m.run("agy", "save", "work")).toMatchObject({ code: 0, out: `saved agy "work": work@example.test\n  ${m.slot("agy", "work")}\n`, err: "" })
    expect(agy.files("work")).toEqual(["keychain.txt", "slot.json"])
    expect(stored("work")).toBe(login("work"))
    expect(m.json(m.slot("agy", "work", "slot.json"))).toMatchObject({ identity: { account: "work@example.test" }, live: fingerprint("fake-refresh-work") })
    expect(await usage()).toEqual([{ provider: "agy", slot: "work", account: "work@example.test", live: true, quota: null, expiresAt: Date.parse("2099-01-01T08:00:00.123Z") }])
  })

  keychainTest("a login with no email is matched by its subject, and one that does not decode by its raw value", async () => {
    await save("anon", login("anon", { email: null }))
    expect(m.json(m.slot("agy", "anon", "slot.json")).identity).toEqual({ id: "google sub-anon" })
    const rotated = login("anon", { email: null, refresh: "fake-refresh-rotated" })
    agy.live = rotated
    expect((await m.run("agy", "sync")).out).toBe('agy      synced "anon": unknown account\n')
    expect(stored("anon")).toBe(rotated)

    await save("odd", "not a go-keyring value")
    expect(m.json(m.slot("agy", "odd", "slot.json"))).toMatchObject({ identity: {}, live: fingerprint("not a go-keyring value") })
    expect((await m.run("agy", "list")).out).toBe("anon     unknown account\nodd      unknown account  (active)\n")
    expect((await usage())[1]).toEqual({ provider: "agy", slot: "odd", account: "unknown account", live: true, quota: null })
  })

  keychainTest("save, load and list move the login between slots, backing the outgoing one up", async () => {
    await save("work")
    await save("home")
    expect(await m.run("agy", "load", "work")).toMatchObject({ code: 0, out: 'agy → "work": work@example.test\n', err: "" })
    expect(agy.live).toBe(login("work"))
    expect((await m.run("agy", "list")).out).toBe("home     home@example.test\nwork     work@example.test  (active)\n")
    const writes = m.read("keychain.log").trim().split("\n").map((line) => JSON.parse(line)).filter(({ args }) => !["find-generic-password"].includes(args[0]))
    expect(writes).toEqual([{ args: ["-i"], stdin: `add-generic-password -U -a "antigravity" -s "gemini" -w "${login("work")}"\n` }])

    agy.live = login("stray")
    const replaced = await m.run("agy", "load", "home")
    expect(replaced.err).toStartWith(`[kyora-switch] the login you just replaced (stray@example.test) was in no slot; it is in ${m.slot("backups", "agy")}/`)
    expect(agy.live).toBe(login("home"))
    expect(agy.backups("keychain.txt")).toEqual([login("home"), login("stray")])
  })

  keychainTest("a load while agy runs is refused before anything is written; --force loads and says to restart it", async () => {
    await save("work")
    agy.live = login("home")
    m.running("agy", 4242)
    expect(await m.run("agy", "load", "work")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Antigravity is running and would keep or overwrite its login: quit it first, or --force loads anyway\n" })
    expect(agy.live).toBe(login("home"))
    expect(agy.backups("keychain.txt")).toEqual([])

    const forced = await m.run("agy", "load", "work", "--force")
    expect(forced).toMatchObject({ code: 0, out: 'agy → "work": work@example.test\n' })
    expect(forced.err).toEndWith("\n[kyora-switch] Antigravity is running: restart it, the old token is already in memory\n")
    expect(agy.live).toBe(login("work"))
  })

  keychainTest("clear deletes the keychain item and leaves the slot", async () => {
    await save("work")
    expect(await m.run("agy", "clear")).toMatchObject({ code: 0, out: "agy signed out locally: work@example.test\n  the account keeps its session, so a saved slot still loads; run `agy` and sign in for another one\n", err: "" })
    expect(agy.live).toBeUndefined()
    expect(stored("work")).toBe(login("work"))
    expect(agy.backups("keychain.txt")).toEqual([login("work")])
  })

  keychainTest("a keyring-bypass marker and a gateway sign-in show in status notes and doctor", async () => {
    agy.live = login("work")
    expect((await m.run("status")).err).toBe("")
    const marker = `${m.env.ANTIGRAVITY_GEMINI_DIR}/antigravity-cli/keyring-marker-unavailable`
    m.write(marker, "")
    m.env.AGY_ADC_AUTH = "1"
    const gateway = "AGY_LLM_GATEWAY_API_KEY, AGY_ADC_AUTH or GOOGLE_CLOUD_PROJECT is set: agy may sign in with that instead of the keychain login, so slot switches may not change what agy runs as"
    const bypass = `agy's keyring-bypass marker is at ${marker}: agy may keep its login in a file instead of the keychain, so slot switches may not change what agy runs as`
    expect((await m.run("status")).err).toBe(`[kyora-switch] ${gateway}\n[kyora-switch] ${bypass}\n`)
    expect((await m.run("doctor")).out).toEndWith(`\nagy: Antigravity\n  macOS keychain: gemini (antigravity)\n  ${gateway}\n  ${bypass}\n  status:  work@example.test\n  running: no\n  slots:   0\n`)
  })

  keychainTest("status names the agy login, with its data collection from local settings", async () => {
    await save("work")
    m.write(`${m.env.ANTIGRAVITY_GEMINI_DIR}/antigravity-cli/settings.json`, { enableTelemetry: false })
    const status = await m.run("status")
    const detail = "telemetry off (enableTelemetry in ~/.gemini/antigravity-cli/settings.json) · interactions per the Antigravity terms, toggle: /config in agy"
    expect(status.out).toEndWith(`\nagy      work@example.test  (slot "work")\n         data collection: ${detail}\n`)
    expect(status.out.match(/data collection:/g)).toHaveLength(6)
    expect(JSON.parse((await m.run("status", "--json")).out).at(-1)).toEqual({ provider: "agy", identity: { account: "work@example.test" }, slot: "work", dataCollection: { training: "unknown", telemetry: "off", detail } })
  })

  keychainTest("refresh renews an idle agy's expired live login in the keychain and its slot, and leaves a running agy's to it", async () => {
    vendor.answer = () => Response.json({ access_token: "fake-renewed", expires_in: 3600 })
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    const expired = login("work", { expiry: EXPIRED })
    await save("work", expired)

    m.running("agy", 4242)
    expect((await m.run("agy", "refresh")).out).toContain("ago; Antigravity is running and renews it itself\n")
    expect(vendor.seen).toEqual([])
    expect(agy.live).toBe(expired)

    m.running("agy")
    const refreshed = await m.run("agy", "refresh")
    expect(refreshed.err).toBe('[kyora-switch] agy "work": renewed the live login\n')
    expect(refreshed.out).not.toContain("fake-refresh")
    expect(vendor.seen.map(({ body }) => formOf(body).refresh_token)).toEqual(["fake-refresh-work"])
    expect(decodeLogin(agy.live).token.access_token).toBe("fake-renewed")
    expect(stored("work")).toBe(agy.live!)
  })

  keychainTest("a client Google refuses is renewed by agy itself, for the login agy holds alone", async () => {
    agy.install()
    vendor.answer = refuseClient
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    const stale = login("work", { expiry: EXPIRED })
    const doc = decodeLogin(login("work"))
    const fresh = encodeLogin({ ...doc, token: { ...doc.token, access_token: "fake-agy-own" } })
    await save("other", login("other", { expiry: EXPIRED }))
    await save("work", stale)

    m.env.FAKE_AGY_MODELS_EXIT = "1"
    expect((await m.run("agy", "refresh")).err).toContain('agy "work": live login not renewed: `agy models` failed, so agy could not renew the login: run `agy` and sign in if it asks\n')
    m.env.FAKE_AGY_MODELS_EXIT = undefined
    expect((await m.run("agy", "refresh")).err).toContain('agy "work": live login not renewed: agy ran but left the login expired: run `agy` and sign in if it asks\n')
    m.env.FAKE_AGY_MODELS = login("work", { expiry: EXPIRED, refresh: "fake-refresh-work-3" })
    expect((await m.run("agy", "refresh")).err).toContain('agy "work": live login not renewed: agy ran but left the login expired: run `agy` and sign in if it asks\n')

    agy.live = stale
    m.env.FAKE_AGY_MODELS = fresh
    const before = agy.calls.filter((call) => call === "models").length
    m.write("keychain.log", "")
    const renewed = await m.run("agy", "refresh")
    expect(renewed.err).toContain('agy "work": renewed the live login\n')
    expect(renewed.err).toContain('agy "other": login not renewed: the token server refused it (HTTP 401, invalid_client); without agy\'s client secret only the live login renews, through agy: load this slot, then refresh\n')
    expect(agy.calls.filter((call) => call === "models")).toHaveLength(before + 1)
    expect([agy.live, stored("work"), stored("other")]).toEqual([fresh, fresh, login("other", { expiry: EXPIRED })])
    expect(m.read("keychain.log")).not.toContain("add-generic-password")
  })

  keychainTest("the live login's quota comes from agy's own /usage; a saved slot, or a run that failed, asks Google", async () => {
    agy.install()
    vendor.answer = codeAssist({
      loadCodeAssist: () => Response.json({ cloudaicompanionProject: "fake-project" }),
      retrieveUserQuota: () => Response.json({ buckets: [{ window: "5h", remainingFraction: 0.9 }] }),
    })
    m.env.KYORA_AGY_USAGE_URL = vendor.url
    await save("other")
    await save("work")
    const soon = Date.now() + HOUR
    const reset_time = new Date(soon).toISOString()
    const data = { groups: [
      { name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.6, reset_time }, { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.25, reset_time }] },
      { name: "Claude and GPT models", buckets: [{ id: "other-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time }] },
    ] }
    m.env.FAKE_AGY_USAGE = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data } })
    const [other, work] = await usage()
    expect(work).toMatchObject({
      slot: "work",
      live: true,
      quota: {
        remainingPct: 25,
        detail: "Gemini Models weekly 40% used · Gemini Models 5h 75% used · Claude and GPT models weekly 0% used",
        windows: [{ label: "Gemini Models weekly", usedPct: 40, resetsAt: soon }, { label: "Gemini Models 5h", usedPct: 75, resetsAt: soon }, { label: "Claude and GPT models weekly", usedPct: 0, resetsAt: soon }],
      },
    })
    expect(other).toMatchObject({ slot: "other", live: false, quota: { remainingPct: 90 } })
    expect(agy.calls).toEqual(["-p /usage --output-format json"])
    expect(new Set(vendor.seen.map(({ headers }) => headers.authorization))).toEqual(new Set(["Bearer fake-access-other"]))

    const answers = [{ exit: "1", out: m.env.FAKE_AGY_USAGE }, { out: "not json" }, { out: JSON.stringify({ status: "ERROR", command: { name: "usage", data } }) }, { out: JSON.stringify({ status: "SUCCESS", command: { name: "models", data } }) }]
    for (const { exit, out } of answers) {
      Object.assign(m.env, { FAKE_AGY_USAGE: out, FAKE_AGY_USAGE_EXIT: exit })
      vendor.seen.length = 0
      expect((await usage())[1]).toMatchObject({ slot: "work", quota: { remainingPct: 90, detail: "5h 10% used" } })
      expect(new Set(vendor.seen.map(({ headers }) => headers.authorization))).toEqual(new Set(["Bearer fake-access-other", "Bearer fake-access-work"]))
    }
  })

  keychainTest("usage shows each slot's quota, read with its own access token", async () => {
    vendor.answer = codeAssist({
      loadCodeAssist: () => Response.json({ cloudaicompanionProject: "fake-project" }),
      retrieveUserQuotaSummary: () => Response.json({ buckets: [{ window: "5h", remainingFraction: 0.9 }] }),
    })
    m.env.KYORA_AGY_USAGE_URL = vendor.url
    await save("work")
    expect((await m.run("agy", "usage")).out).toBe("* work  work@example.test\n        90% left   5h 10% used\n")
    expect(vendor.seen.map(({ headers }) => headers.authorization)).toEqual(["Bearer fake-access-work", "Bearer fake-access-work"])
    expect((await m.run("usage")).out).toEndWith("\nagy: Antigravity\n* work  work@example.test\n        90% left   5h 10% used\n")
    expect(vendor.seen).toHaveLength(4)
  })

  keychainTest("usage never renews an expired login, live or stored: no token call, and a hint to run refresh", async () => {
    vendor.answer = () => Response.json({ access_token: "fake-renewed", expires_in: 3600 })
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    const expiry = new Date(Date.now() - 2 * HOUR).toISOString()
    await save("home", login("home", { expiry }))
    await save("work", login("work", { expiry }))
    const rows = [
      "  home  home@example.test",
      `        access token expired 2h ago; \`${PROGRAM} refresh\` renews it`,
      "* work  work@example.test",
      `        access token expired 2h ago; Antigravity renews it when it next runs; \`${PROGRAM} refresh\` renews it now`,
      "",
    ].join("\n")
    expect((await m.run("agy", "usage")).out).toBe(rows)
    for (const args of [["usage"], ["usage", "--no-renew"]]) expect((await m.run(...args)).out).toEndWith(`\nagy: Antigravity\n${rows}`)
    expect(vendor.seen).toEqual([])
    expect(agy.live).toBe(login("work", { expiry }))
    await m.run("refresh")
    expect(vendor.seen.map(({ body }) => formOf(body).refresh_token)).toEqual(["fake-refresh-work", "fake-refresh-home"])
  })

  keychainTest("a renewal that keeps Google's refresh token spends nothing: the slot, once loaded, syncs and renews as before", async () => {
    vendor.answer = () => Response.json({ access_token: "fake-renewed", expires_in: 3600 })
    m.env.KYORA_AGY_TOKEN_URL = vendor.url
    await save("home")
    await save("work", login("work", { expiry: EXPIRED }))
    agy.live = login("home")
    await m.run("agy", "refresh")
    expect(decodeLogin(stored("work")).token.access_token).toBe("fake-renewed")
    expect(m.json(m.slot("agy", "work", "slot.json")).renewedFrom).toBeUndefined()

    expect((await m.run("agy", "load", "work")).code).toBe(0)
    const doc = decodeLogin(agy.live)
    agy.live = encodeLogin({ ...doc, token: { ...doc.token, access_token: "fake-agy-own" } })
    expect(await m.run("agy", "sync")).toMatchObject({ code: 0, out: 'agy      synced "work": work@example.test\n', err: "" })
    expect(stored("work")).toBe(agy.live)
  })
})
