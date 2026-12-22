import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { PROGRAM } from "./support/command"
import { fingerprint } from "./support/login"
import { useMachine, type Env } from "./support/machine"
import { apiKey, authFile, byWebSession, inAnHour, logIntoMuse, meta, META_API_KEY_NOTE, putMuseSlot, putWebSession, slotFile, slotText, usePortal, webSession, webSessionFile } from "./support/muse"

const m = useMachine()

const muse = (...args: string[]) => m.run("muse", ...args)
const NOT_LOGGED_IN = "[kyora-switch] Muse is not logged in: run `muse login`\n"
const settings = () => m.write(`${m.env.XDG_CONFIG_HOME}/muse/settings.json`, '{"model":"muse-wonder-1.0"}')

async function save(name: string, login: object): Promise<void> {
  logIntoMuse(m, login)
  expect((await muse("save", name)).code).toBe(0)
}

// ── auth.json ──

test("auth.json is in XDG_CONFIG_HOME/muse, else in ~/.config/muse", async () => {
  const section = async (env: Env) => (await m.runWith(env, "doctor")).out.split("\n\n").find((part) => part.startsWith("muse:"))
  const shown = (path: string, status: string) => ["muse: Muse", `  ${path}`, `  status:  ${status}`, "  running: no", "  slots:   0"].join("\n")
  m.write("home/.config/muse/auth.json", slotText(meta("home@me.dev", "home")))
  m.write("xdg/muse/auth.json", slotText(meta("work@acme.dev", "work")))
  expect(await section({ XDG_CONFIG_HOME: m.at("xdg") })).toBe(shown(m.at("xdg/muse/auth.json"), "work@acme.dev · pro"))
  for (const XDG_CONFIG_HOME of [undefined, ""]) expect(await section({ XDG_CONFIG_HOME })).toBe(shown(m.at("home/.config/muse/auth.json"), "home@me.dev · pro"))
})

test("a running Muse is looked for by its launcher's name and the versioned binary's", async () => {
  m.tool("pgrep", `echo "$1 $2" >> "${m.at("pgrep.log")}"\nexit 1`)
  putMuseSlot(m, "work", meta("work@acme.dev", "work"))
  expect((await muse("load", "work")).code).toBe(0)
  expect(m.read("pgrep.log")).toBe("-x muse(-bin-.+)?\n")
  const pattern = new RegExp(`^(?:${m.read("pgrep.log").trim().slice("-x ".length)})$`)
  for (const name of ["muse", "muse-bin-1.4.8-R6256.1", "muse-bin-1.4.8-"]) expect(pattern.test(name)).toBe(true)
  for (const name of ["musescore", "muse-bin-", "bash"]) expect(pattern.test(name)).toBe(false)
})

test("no auth.json, or one with no meta entry in it, is no login", async () => {
  for (const auth of [null, {}, { providers: {} }, { providers: { other: { api_key: "other-fake-key" } } }, { providers: { meta: "fake" } }, { providers: "oops" }]) {
    if (auth) m.write(authFile(m), auth)
    expect(await muse("save", "work")).toMatchObject({ code: 2, out: "", err: NOT_LOGGED_IN })
  }
  expect(await muse("sync")).toMatchObject({ code: 0, out: "muse     not logged in: nothing to sync\n", err: "" })
  expect(m.exists(m.slot("muse"))).toBe(false)
})

test("a corrupt auth.json is reported, never skipped", async () => {
  for (const text of ["{not json", ""]) {
    m.write(authFile(m), text)
    expect(await muse("save", "work")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${authFile(m)} is not valid JSON\n` })
  }
  m.write(authFile(m), "[]")
  expect(await muse("save", "work")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${authFile(m)} is not a JSON object\n` })
})

test("a save keeps the meta entry alone, in one byte form, so other changes to auth.json leave the slot current", async () => {
  const work = meta("work@acme.dev", "work")
  m.write(authFile(m), { credential_backend: "file", providers: { other: { api_key: "other-fake-key" }, meta: work }, extra: 1 })
  settings()
  expect(await muse("save", "work")).toMatchObject({ code: 0, out: `saved muse "work": work@acme.dev · pro\n  ${m.slot("muse", "work")}\n`, err: "" })
  expect(m.read(slotFile(m, "work"))).toBe(slotText(work))
  expect(m.mode(slotFile(m, "work"))).toBe(0o600)
  expect(readdirSync(m.slot("muse", "work")).sort()).toEqual(["auth.json", "slot.json"])
  const saved = m.read(slotFile(m, "work", "slot.json"))
  expect(JSON.parse(saved)).toMatchObject({ name: "work", provider: "muse", identity: { account: "work@acme.dev", plan: "pro" }, live: fingerprint("fake-refresh-work") })

  m.write(authFile(m), `{ "extra": 2, "providers": { "meta": ${JSON.stringify(work)}, "other": {"api_key":"rotated-fake-key"} } }`)
  expect(await muse("sync")).toMatchObject({ code: 0, out: "muse     already current: work@acme.dev · pro\n", err: "" })
  expect(m.read(slotFile(m, "work", "slot.json"))).toBe(saved)
})

test("a load replaces the meta entry and keeps every other key, provider and file, at 0600", async () => {
  const work = meta("work@acme.dev", "work")
  const other = { api_key: "other-fake-key" }
  putMuseSlot(m, "work", work)
  settings()
  const trust = m.write(`${m.env.XDG_CONFIG_HOME}/muse/trust.json`, '{"trusted":true}')
  const loads: [object | null, object][] = [
    [{ credential_backend: "file", providers: { other, meta: meta("home@me.dev", "home") }, extra: 1 }, { credential_backend: "file", providers: { other, meta: work }, extra: 1 }],
    [{ a: 1, providers: { other } }, { a: 1, providers: { other, meta: work } }],
    [{ a: 1 }, { a: 1, providers: { meta: work } }],
    [null, { providers: { meta: work } }],
  ]
  for (const [live, loaded] of loads) {
    rmSync(authFile(m), { force: true })
    if (live) m.write(authFile(m), live, 0o644)
    expect(await muse("load", "work")).toMatchObject({ code: 0, out: 'muse → "work": work@acme.dev · pro\n' })
    expect(m.read(authFile(m))).toBe(`${JSON.stringify(loaded, null, 2)}\n`)
    expect(m.mode(authFile(m))).toBe(0o600)
  }
  expect(m.read(`${m.env.XDG_CONFIG_HOME}/muse/settings.json`)).toBe('{"model":"muse-wonder-1.0"}')
  expect(m.read(trust)).toBe('{"trusted":true}')
})

test("clear removes the meta entry alone, and the file once nothing else is in it", async () => {
  const other = { api_key: "other-fake-key" }
  settings()
  m.write(authFile(m), { credential_backend: "file", providers: { other, meta: meta("work@acme.dev", "work") } })
  expect(await muse("clear")).toMatchObject({
    code: 0,
    out: "muse signed out locally: work@acme.dev · pro\n  the account keeps its session, so a saved slot still loads; run `muse login` for another one\n",
  })
  expect(m.read(authFile(m))).toBe(`${JSON.stringify({ credential_backend: "file", providers: { other } }, null, 2)}\n`)

  m.write(authFile(m), { credential_backend: "file", providers: { meta: meta("work@acme.dev", "work") } })
  expect((await muse("clear")).code).toBe(0)
  expect(m.read(authFile(m))).toBe(`${JSON.stringify({ credential_backend: "file" }, null, 2)}\n`)

  logIntoMuse(m, meta("work@acme.dev", "work"))
  expect((await muse("clear")).code).toBe(0)
  expect(m.exists(authFile(m))).toBe(false)
  expect(await muse("clear")).toMatchObject({ code: 0, out: "muse is already signed out: run `muse login`\n", err: "" })
  expect(m.exists(authFile(m))).toBe(false)
  expect(m.read(`${m.env.XDG_CONFIG_HOME}/muse/settings.json`)).toBe('{"model":"muse-wonder-1.0"}')
})

test("an auth.json whose providers entry is not an object is refused, never replaced", async () => {
  putMuseSlot(m, "work", meta("work@acme.dev", "work"))
  for (const providers of ["oops", [1], 3]) {
    const text = JSON.stringify({ providers })
    m.write(authFile(m), text)
    expect(await muse("load", "work")).toMatchObject({ code: 2, out: "", err: '[kyora-switch] auth.json has a "providers" entry that is not an object; kyora-switch leaves it as it is\n' })
    expect((await muse("clear")).code).toBe(0)
    expect(m.read(authFile(m))).toBe(text)
  }
})

test("a slot with no Muse login, an unreadable one or only a keychain's is not loaded, and the live login stays", async () => {
  const live = logIntoMuse(m, meta("home@me.dev", "home"))
  const before = m.read(live)
  const slots: [Record<string, string | object>, string][] = [
    [{}, "slot has no Muse credentials"],
    [{ "auth.json": { providers: {} } }, "slot has no Muse credentials"],
    [{ "auth.json": "{not json" }, "the slot's auth.json is not valid JSON"],
    [{ "auth.json": "[]" }, "the slot's auth.json is not a JSON object"],
    [{ "keychain.json": "opaque-fake-blob" }, "slot holds only a macOS keychain login, which cannot be restored on this platform"],
  ]
  for (const [index, [files, why]] of slots.entries()) {
    m.putSlot("muse", `slot-${index}`, { account: "work@acme.dev" }, files)
    const loaded = await muse("load", `slot-${index}`)
    expect(loaded).toMatchObject({ code: 2, out: "" })
    expect(loaded.err).toEndWith(`[kyora-switch] ${why}\n`)
    expect(m.read(live)).toBe(before)
  }
})

test("both accounts survive a switch there and back, and a sign-out", async () => {
  const work = meta("work@acme.dev", "work")
  const home = meta("home@me.dev", "home")
  await save("work", work)
  await save("private", home)
  for (const [name, login] of [["work", work], ["private", home]] as const) {
    expect(await muse("load", name)).toMatchObject({ code: 0, err: "" })
    expect(m.read(authFile(m))).toBe(slotText(login))
  }
  expect((await muse("clear")).code).toBe(0)
  expect(await muse("load", "work")).toMatchObject({ code: 0, err: "" })
  expect(m.read(authFile(m))).toBe(slotText(work))
  expect(m.mode(authFile(m))).toBe(0o600)
})

// ── who a login is ──

test("a login is named by its email, else shown by its full name, with its tier; never by any part of a token or key", async () => {
  const oauth = { mechanism: "oauth", access_token: "fake-secret-token" }
  const logins: [object, object, string][] = [
    [meta("work@acme.dev", "work"), { account: "work@acme.dev", plan: "pro" }, "work@acme.dev · pro"],
    [{ ...oauth, user_full_name: "Fixture User", subs_active: true }, { name: "Fixture User", plan: "subscription" }, "Fixture User · subscription"],
    [{ ...oauth, user_email: "work@acme.dev", is_subs_active: true, subs_tier_id: "tier-7", tier: "max" }, { account: "work@acme.dev", plan: "tier-7" }, "work@acme.dev · tier-7"],
    [{ ...oauth, user_email: "work@acme.dev", is_subs_active: true, tier: "max" }, { account: "work@acme.dev", plan: "max" }, "work@acme.dev · max"],
    [{ access_token: "fake-secret-token" }, {}, "unknown account"],
    // an account login with an API key minted for it is still the account's
    [{ ...oauth, api_key: "fake-secret-minted", user_email: "work@acme.dev" }, { account: "work@acme.dev" }, "work@acme.dev"],
    [{ ...oauth, api_key: "fake-secret-minted", subs_tier_name: "pro" }, { plan: "pro" }, "unknown account · pro"],
    [{ api_key: "fake-secret-key" }, { plan: "api key" }, "unknown account · api key"],
    [apiKey("fake-secret-key"), { plan: "api key" }, "unknown account · api key"],
  ]
  for (const [login, identity, line] of logins) {
    logIntoMuse(m, login)
    const json = await m.run("status", "--json")
    expect(JSON.parse(json.out).find((row: { provider: string }) => row.provider === "muse")).toMatchObject({ identity, slot: null })
    const text = await m.run("status")
    expect(text.out.split("\n").find((row) => row.startsWith("muse"))).toBe(`muse     ${line}  (no slot)`)
    expect(json.all + text.all).not.toContain("fake-secret")
  }
})

test("a login is told from another by its refresh token, else its access token, else its stored key", async () => {
  const { refresh_token: _, ...renewless } = meta("work@acme.dev", "work")
  for (const [login, grant] of [[meta("work@acme.dev", "work"), "fake-refresh-work"], [renewless, "fake-work"], [apiKey("fake-stored-key"), "fake-stored-key"]] as const) {
    await save("work", login)
    expect(m.json(slotFile(m, "work", "slot.json")).live).toBe(fingerprint(grant))
  }
  expect(m.read(slotFile(m, "work", "slot.json"))).not.toContain("fake-stored-key")
})

test("an access token expires at expires_at, in seconds, milliseconds or as a date, and a login may not say when", async () => {
  const at = 4_070_908_800
  const expiries: [object, number | undefined][] = [
    [{ expires_at: at }, at * 1000],
    [{ expires_at: at * 1000 }, at * 1000],
    [{ expires_at: "2099-01-01T00:00:00Z" }, at * 1000],
    [{ expires_at: undefined, expiresAt: at }, at * 1000],
    [{ expires_at: undefined }, undefined],
    [{ expires_at: 0 }, undefined],
    [{ expires_at: "soon" }, undefined],
  ]
  expiries.forEach(([extra], index) => putMuseSlot(m, `slot-${index}`, meta(`${index}@acme.dev`, `${index}`, extra)))
  const rows = JSON.parse((await muse("usage", "--json")).out).muse as { expiresAt?: number }[]
  expect(rows.map((row) => row.expiresAt)).toEqual(expiries.map(([, expiry]) => expiry))
})

test("META_API_KEY is reported as an override wherever a switch would look silent, and its value never reaches a slot", async () => {
  const run = (value: string, ...args: string[]) => m.runWith({ META_API_KEY: value }, ...args)
  expect((await run("env-secret-key", "status")).err).toBe(META_API_KEY_NOTE)
  expect((await run("env-secret-key", "doctor")).out).toContain(`\nmuse: Muse\n  ${authFile(m)}\n  ${META_API_KEY_NOTE.slice("[kyora-switch] ".length)}  status:`)
  for (const unset of ["", "  "]) expect((await run(unset, "status")).err).toBe("")

  logIntoMuse(m, meta("work@acme.dev", "work"))
  for (const args of [["save", "work"], ["load", "work"], ["clear"]]) {
    const result = await run("env-secret-key", "muse", ...args)
    expect(result).toMatchObject({ code: 0, err: META_API_KEY_NOTE })
    expect(result.out).not.toContain("env-secret-key")
  }
  for (const file of ["auth.json", "slot.json"]) expect(m.read(slotFile(m, "work", file))).not.toContain("env-secret-key")
  expect(m.json(slotFile(m, "work", "slot.json")).identity).toEqual({ account: "work@acme.dev", plan: "pro" })
})

// ── the live login and its slot ──

test("a different stored API key is not synced into an API key slot, which has no account to match", async () => {
  await save("keyslot", apiKey("first-fake-key"))
  const before = m.read(slotFile(m, "keyslot"))
  logIntoMuse(m, apiKey("second-fake-key"))
  expect(await muse("sync")).toMatchObject({ code: 0, out: "muse     unknown account · api key is in no slot; save it first\n", err: "" })
  expect(m.read(slotFile(m, "keyslot"))).toBe(before)
})

test("a login is never filed into a slot by a shared full name", async () => {
  const named = (token: string) => ({ mechanism: "oauth", access_token: `fake-${token}`, refresh_token: `fake-refresh-${token}`, user_full_name: "Same Name" })
  await save("work", named("work"))
  logIntoMuse(m, named("personal"))
  expect(await muse("sync")).toMatchObject({ code: 0, out: "muse     Same Name is in no slot; save it first\n", err: "" })
  expect(m.read(slotFile(m, "work"))).toBe(slotText(named("work")))
})

// ── quota, from the dev.meta.ai portal ──

describe("usage", () => {
  const portal = usePortal(m)
  const quota = (used: number) => ({
    remainingPct: 100 - Math.max(used, 30),
    detail: `5h ${used}% used · weekly 30% used`,
    windows: [{ label: "5h", usedPct: used, resetsAt: expect.any(Number) }, { label: "weekly", usedPct: 30, resetsAt: expect.any(Number) }],
    plan: "Everyday Usage",
  })
  const LIVE = "alice@work.example"
  const work = (extra: object = {}) => putMuseSlot(m, "work", meta(LIVE, "work", extra))
  const usage = async () => JSON.parse((await muse("usage", "--json")).out).muse
  const row = async () => (await usage())[0]
  const why = async () => (await row()).unavailable
  const TEAMS = "/api/portal/teams"
  const QUOTA = (team: string) => `/api/portal/teams/${team}/subscription-quota`
  const BEARER = "Bearer fake-work"
  const COOKIES = "cookie llama_dev_sess=fake-web-session; datr=fake-datr"

  test("the login's only team is looked up and its windows read, with the stored access token", async () => {
    work()
    expect(await usage()).toEqual([{ provider: "muse", slot: "work", account: `${LIVE} · pro`, live: false, quota: quota(10), expiresAt: 4_070_908_800_000 }])
    expect(portal.asked()).toEqual([`${TEAMS} ${BEARER}`, `${QUOTA("1")} ${BEARER}`])
    expect(await muse("usage")).toMatchObject({ code: 0, out: `  work  ${LIVE} · pro\n        70% left   Everyday Usage · 5h 10% used, resets in 1h · weekly 30% used, resets in 1h\n`, err: "" })
  })

  test("with several teams, or none, usage asks for the slot's: `muse team` sets, shows and unsets it", async () => {
    portal.teams = ["1", "2"]
    work()
    const several = `this login has 2 teams; set the team id with \`${PROGRAM} muse team work <teamId>\``
    expect(await why()).toBe(several)
    expect((await muse("usage")).out).toBe(`  work  ${LIVE} · pro\n        ${several}\n`)
    expect(await muse("team", "work")).toMatchObject({ code: 0, out: 'muse "work" has no team set; its usage reads the login\'s only team\n', err: "" })
    portal.asked()

    expect(await muse("team", "work", "2")).toMatchObject({ code: 0, out: 'muse "work" reads usage for team 2\n', err: "" })
    expect((await muse("team", "work")).out).toBe('muse "work" reads usage for team 2\n')
    expect((await row()).quota).toEqual(quota(80))
    expect(portal.asked()).toEqual([`${QUOTA("2")} ${BEARER}`])
    expect((await muse("usage")).out).toContain("        20% left   Everyday Usage · 5h 80% used, resets in 1h · weekly 30% used, resets in 1h\n")

    expect((await muse("team", "work", "9")).code).toBe(0)
    expect(await why()).toBe(`dev.meta.ai returned no usage for team 9; fix it with \`${PROGRAM} muse team work <teamId>\` or clear it with \`${PROGRAM} muse team work unset\``)
    expect(await muse("team", "work", "unset")).toMatchObject({ code: 0, out: 'muse "work" team unset\n', err: "" })
    expect(await why()).toBe(several)
    portal.teams = []
    expect(await why()).toBe(`this login has no team; set the team id with \`${PROGRAM} muse team work <teamId>\``)

    logIntoMuse(m, meta("stranger@home.example", "stranger"))
    portal.teams = ["1", "2"]
    expect(await why()).toBe(`this login has 2 teams; save this login to a slot, then set its team id with \`${PROGRAM} muse team <slot> <teamId>\``)
  })

  test("a team is set only on a saved Muse slot, and only to a team id", async () => {
    work()
    expect(await muse("team", "missing", "1")).toMatchObject({ code: 2, out: "", err: '[kyora-switch] no muse slot "missing"\n' })
    expect(await muse("team")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] team needs a slot name\n" })
    expect(await m.run("claude", "team", "work", "1")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] team is a muse command\n" })
    const before = m.read(slotFile(m, "work", "slot.json"))
    for (const id of ["../x", "a b", "", "1".repeat(65)]) {
      expect(await muse("team", "work", id)).toMatchObject({ code: 2, out: "", err: "[kyora-switch] a team id is letters, digits, dash or underscore, as dev.meta.ai shows it in ?team_id=\n" })
    }
    expect(m.read(slotFile(m, "work", "slot.json"))).toBe(before)
    expect((await muse("team", "work", "1".repeat(64))).code).toBe(0)
  })

  test("the team lives in slot.json: a sync, a re-save and a rename keep it, and Muse's own files never hold it", async () => {
    const team = "1234567890123456"
    await save("work", meta(LIVE, "work"))
    expect((await muse("team", "work", team)).code).toBe(0)
    expect(m.json(slotFile(m, "work", "slot.json")).teamId).toBe(team)
    expect(m.mode(slotFile(m, "work", "slot.json"))).toBe(0o600)

    const rotated = meta(LIVE, "work", { access_token: "fake-work-rotated" })
    logIntoMuse(m, rotated)
    expect((await muse("sync")).out).toBe(`muse     synced "work": ${LIVE} · pro\n`)
    expect(m.read(slotFile(m, "work"))).toBe(slotText(rotated))
    expect((await muse("save", "work")).code).toBe(0)
    expect((await muse("rename", "work", "job")).code).toBe(0)
    expect((await muse("team", "job")).out).toBe(`muse "job" reads usage for team ${team}\n`)
    expect(m.json(slotFile(m, "job", "slot.json"))).toMatchObject({ teamId: team, identity: { account: LIVE } })
    for (const path of [slotFile(m, "job"), authFile(m)]) expect(m.read(path)).not.toContain(team)

    expect((await muse("team", "job", "unset")).code).toBe(0)
    expect("teamId" in m.json(slotFile(m, "job", "slot.json"))).toBe(false)
  })

  test("a login the portal refuses, with no web session, says to run web-login", async () => {
    portal.accepts = () => false
    const refused = "dev.meta.ai does not take the CLI login for usage; "
    work()
    for (portal.refusal of [401, 403]) {
      expect(await why()).toBe(`${refused}run \`${PROGRAM} muse web-login work\``)
      expect((await muse("team", "work", "1")).code).toBe(0)
      expect(await why()).toBe(`${refused}run \`${PROGRAM} muse web-login work\``)
      expect((await muse("team", "work", "unset")).code).toBe(0)
    }
    logIntoMuse(m, meta("stranger@home.example", "stranger"))
    expect(await row()).toMatchObject({ slot: null, quota: null, unavailable: `${refused}save this login to a slot, then run \`${PROGRAM} muse web-login <slot>\`` })
  })

  test("an expired access token, an API key or a login without a token is never sent", async () => {
    work({ expires_at: Math.floor(Date.now() / 1000) - 60 })
    putMuseSlot(m, "key", apiKey("fake-key"))
    // even where Muse repeats the key as an access token
    putMuseSlot(m, "key-twice", { ...apiKey("fake-key"), access_token: "fake-key" })
    putMuseSlot(m, "tokenless", { mechanism: "oauth", user_email: "k@example.com" })
    const key = (slot: string) => `this slot is an API key, which dev.meta.ai shows no usage for; run \`${PROGRAM} muse web-login ${slot}\``
    const reasons = Object.fromEntries((await usage()).map((entry: { slot: string; quota: null; unavailable?: string }) => [entry.slot, entry.unavailable]))
    expect(reasons).toEqual({ key: key("key"), "key-twice": key("key-twice"), tokenless: undefined, work: "stored access token expired; load this slot and start muse, which renews it" })
    expect((await muse("usage")).out).toContain("  tokenless  k@example.com · api key\n             no quota reported (a login without a subscription, or an API key, has no windows)\n")

    logIntoMuse(m, apiKey("fake-other-key"))
    expect(await why()).toBe(`this login is an API key, which dev.meta.ai shows no usage for; save this login to a slot, then run \`${PROGRAM} muse web-login <slot>\``)
    expect(portal.asked()).toEqual([])
  })

  // ── a slot's browser session, where the portal does not take the login ──

  test("a slot's web session reads usage where the login is refused or is an API key", async () => {
    portal.accepts = byWebSession
    work()
    putWebSession(m, "work")
    expect((await row()).quota).toEqual(quota(10))
    expect(portal.seen.map(({ headers }) => headers["user-agent"]).slice(1)).toEqual(["FakeChrome/1.0", "FakeChrome/1.0"])
    expect(portal.asked()).toEqual([`${TEAMS} ${BEARER}`, `${TEAMS} ${COOKIES}`, `${QUOTA("1")} ${COOKIES}`])

    m.write(slotFile(m, "work"), slotText({ ...apiKey("fake-key"), access_token: "fake-key" }))
    expect((await muse("team", "work", "1")).code).toBe(0)
    expect((await row()).quota).toEqual(quota(10))
    expect(portal.asked()).toEqual([`${QUOTA("1")} ${COOKIES}`])
  })

  test("with a team set, a quota call that refuses the token falls back to the web session", async () => {
    portal.accepts = byWebSession
    work()
    putWebSession(m, "work")
    expect((await muse("team", "work", "1")).code).toBe(0)
    expect((await row()).quota).toEqual(quota(10))
    expect(portal.asked()).toEqual([`${QUOTA("1")} ${BEARER}`, `${QUOTA("1")} ${COOKIES}`])
  })

  test("a login the portal takes is used before the web session", async () => {
    work()
    putWebSession(m, "work")
    expect((await row()).quota).toEqual(quota(10))
    expect(portal.asked()).toEqual([`${TEAMS} ${BEARER}`, `${QUOTA("1")} ${BEARER}`])
  })

  test("a refused or expired web session says to log in again, and an expired one is never sent", async () => {
    const expired = `web session expired: run \`${PROGRAM} muse web-login work\``
    portal.accepts = () => false
    portal.refusal = 403
    work({ expires_at: Math.floor(Date.now() / 1000) - 60 })
    putWebSession(m, "work")
    expect(await why()).toBe(expired)
    expect(portal.asked()).toEqual([`${TEAMS} ${COOKIES}`])
    putWebSession(m, "work", webSession({ cookies: [{ ...webSession().cookies[0]!, expires: 1 }, webSession().cookies[1]] }))
    expect(await why()).toBe(expired)
    expect(portal.asked()).toEqual([])
  })

  test("the web session is no slot file: a re-save and a sync keep it and never copy it anywhere", async () => {
    await save("work", meta(LIVE, "work"))
    const session = m.read(putWebSession(m, "work"))
    expect(await muse("save", "work")).toMatchObject({ code: 0, err: "" })
    logIntoMuse(m, meta(LIVE, "work", { access_token: "fake-work-rotated" }))
    expect((await muse("sync")).out).toBe(`muse     synced "work": ${LIVE} · pro\n`)
    expect(m.read(webSessionFile(m, "work"))).toBe(session)
    expect(readdirSync(m.slot("muse", "work")).sort()).toEqual(["auth.json", "slot.json"])
    for (const path of [authFile(m), slotFile(m, "work"), slotFile(m, "work", "slot.json")]) expect(m.read(path)).not.toContain("fake-web-session")
  })

  test("saving another account over a slot drops the slot's web session", async () => {
    await save("work", meta(LIVE, "work"))
    putWebSession(m, "work")
    logIntoMuse(m, meta("other@home.example", "other", { expires_at: inAnHour() }))
    expect(await muse("save", "work")).toMatchObject({ code: 0, err: '[kyora-switch] dropped "work"\'s web session: it belonged to the slot\'s previous account\n' })
    expect(existsSync(webSessionFile(m, "work"))).toBe(false)
  })
})
