import { expect, test } from "bun:test"
import { chmodSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync } from "node:fs"
import { createHash } from "node:crypto"
import { PROGRAM } from "./support/command"
import { holdFlock, holdSlots } from "./support/flock"
import { ACCOUNT, API_KEY, apiKey, authFile, CLIENT_ID, ENTERPRISE, type Entries, expired, isLocked, LEGACY, liveLogin, liveText, loginLock, logIntoGrok, putGrokSlot, session, slotFile, slotLogin, slotText, useGrokVendor } from "./support/grok"
import { fingerprint } from "./support/login"
import { type Env, useMachine } from "./support/machine"

const m = useMachine()
const xai = useGrokVendor(m)

const NOT_LOGGED_IN = "[kyora-switch] Grok Build is not logged in: run `grok login`\n"
const PRECEDENCE = "precedence: GROK_AUTH, then the account login in auth.json, then XAI_API_KEY (else GROK_CODE_XAI_API_KEY), then the key `grok login --api-key` stored"
const GROK_AUTH_NOTE = "GROK_AUTH is set: grok uses that login instead of auth.json, so slot switches do not change what grok runs as (unset GROK_AUTH to use slots)"
const XAI_API_KEY_NOTE = "XAI_API_KEY (or GROK_CODE_XAI_API_KEY) is set and this login has no account session: grok uses the environment key, not the one stored in auth.json"
const SPENT = "the stored refresh token was already used or revoked: log in again and save"

const grok = (...args: string[]) => m.run("grok", ...args)
const saved = (name: string, who: string) => `saved grok "${name}": ${who}\n  ${m.slot("grok", name)}\n`
const meta = (name: string) => m.json(m.slot("grok", name, "slot.json"))
const live = () => m.read(authFile(m))
const refreshIn = (entries: Entries) => entries[ACCOUNT]!.refresh_token
const account = (email: string, token: string, extra?: Record<string, unknown>): Entries => ({ [ACCOUNT]: session(email, token, extra) })

/** resolves once a kyora-switch waits for the lock on the grok slots, which it does with a directory of its own beside the lock's */
async function slotsAwaited(): Promise<void> {
  while (!readdirSync(m.slot("grok")).some((name) => name.startsWith(".switch.lock.d-"))) await Bun.sleep(5)
  await Bun.sleep(100)
}

async function save(name: string, entries: Entries): Promise<void> {
  logIntoGrok(m, entries)
  expect((await grok("save", name)).code).toBe(0)
}

test("auth.json is in GROK_HOME or at GROK_AUTH_PATH, an empty one counting as unset", async () => {
  const locations = async (env: Env) => (await m.runWith(env, "doctor")).out.split("\n\n").find((section) => section.startsWith("grok:"))!
  const section = (path: string, ...more: string[]) => ["grok: Grok Build", `  ${path}`, `  ${PRECEDENCE}`, ...more.map((line) => `  ${line}`), "  status:  not logged in: run `grok login`", "  running: no", "  slots:   0"].join("\n")
  expect(await locations({ GROK_HOME: m.at("grok") })).toBe(section(m.at("grok", "auth.json")))
  expect(await locations({ GROK_AUTH_PATH: m.at("elsewhere.json") })).toBe(section(m.at("elsewhere.json")))
  expect(await locations({ GROK_AUTH_PATH: "", GROK_HOME: "" })).toBe(section(m.at("home", ".grok", "auth.json")))
  expect(await locations({ GROK_AUTH: "{}" })).toBe(section(authFile(m), GROK_AUTH_NOTE))
})

test("a running grok is looked for by its launcher's name and the versioned binary's it links to", async () => {
  m.tool("pgrep", `echo "$1 $2" >> "${m.at("pgrep.log")}"\nexit 1`)
  await save("a", account("a@acme.dev", "a"))
  expect((await grok("load", "a")).code).toBe(0)
  expect(m.read("pgrep.log")).toBe("-x grok(-[0-9].*)?\n")
  const pattern = new RegExp(`^(?:${m.read("pgrep.log").trim().slice("-x ".length)})$`)
  for (const name of ["grok", "grok-1.0.52-macos-aarch64", "grok-1.0.52-maco", "grok-1.0.52-lin"]) expect(pattern.test(name)).toBe(true)
  for (const name of ["groks", "grok-", "grok-build", "bash"]) expect(pattern.test(name)).toBe(false)
})

test("no auth.json, an empty one, an empty store, or a login grok could not sign in with is no login", async () => {
  const texts = [
    null,
    "",
    "  \n",
    "{}",
    slotText({ [ACCOUNT]: { key: "fake-stub", auth_mode: "oidc" }, [API_KEY]: { key: "fake-xai-key" } }),
    slotText({ [ENTERPRISE]: session("e@acme.dev", "e") }),
  ]
  for (const text of texts) {
    if (text !== null) m.write(authFile(m), text)
    expect(await grok("save", "a")).toMatchObject({ code: 2, out: "", err: NOT_LOGGED_IN })
  }
  expect(await grok("sync")).toMatchObject({ code: 0, out: "grok     not logged in: nothing to sync\n" })
})

test("a corrupt auth.json is reported, never skipped", async () => {
  m.write(authFile(m), "{not json")
  expect(await grok("save", "a")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${authFile(m)} is not valid JSON\n` })
  m.write(authFile(m), "[]")
  expect(await grok("save", "a")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${authFile(m)} is not a JSON object\n` })
})

test("a save keeps only grok's session and stored key, in one byte form, and names the account and its team", async () => {
  const a = session("a@acme.dev", "a", { principal_type: "Team", team_name: "Acme", principal_id: "team-1" })
  const stored = slotText({ [ACCOUNT]: a, [API_KEY]: apiKey("fake-xai-key") })
  logIntoGrok(m, { [API_KEY]: apiKey("fake-xai-key"), [ENTERPRISE]: session("e@acme.dev", "e"), [ACCOUNT]: a })
  expect(await grok("save", "a")).toMatchObject({ code: 0, out: saved("a", "a@acme.dev · Acme · team"), err: "" })
  expect(m.read(slotFile(m, "a"))).toBe(stored)
  expect(m.mode(slotFile(m, "a"))).toBe(0o600)
  expect(readdirSync(m.slot("grok", "a")).sort()).toEqual(["auth.json", "slot.json"])
  expect(meta("a")).toEqual({ name: "a", provider: "grok", identity: { account: "a@acme.dev", id: `${ACCOUNT} Team team-1`, org: "Acme", plan: "team" }, createdAt: expect.any(Number), updatedAt: meta("a").createdAt, live: fingerprint("fake-refresh-a") })

  m.write(authFile(m), { [ACCOUNT]: a, [ENTERPRISE]: session("e@acme.dev", "e"), [API_KEY]: apiKey("fake-xai-key") })
  expect((await grok("sync")).out).toBe("grok     already current: a@acme.dev · Acme · team\n")
  expect(m.read(slotFile(m, "a"))).toBe(stored)
})

test("a load swaps the session and key as a pair and keeps every other scope", async () => {
  const work = session("work@acme.dev", "w")
  const enterprise = session("e@acme.dev", "e")
  putGrokSlot(m, "work", { [ACCOUNT]: work })
  logIntoGrok(m, { [ACCOUNT]: session("home@acme.dev", "h"), [API_KEY]: apiKey("fake-home-key"), [ENTERPRISE]: enterprise })
  chmodSync(authFile(m), 0o644)
  const result = await grok("load", "work")
  const [backup] = readdirSync(m.slot("backups", "grok"))
  expect(result).toMatchObject({
    code: 0,
    out: 'grok → "work": work@acme.dev\n',
    err: `[kyora-switch] the login you just replaced (home@acme.dev) was in no slot; it is in ${m.slot("backups", "grok", backup!)}\n`,
  })
  expect(live()).toBe(liveText({ [ACCOUNT]: work, [ENTERPRISE]: enterprise }))
  expect(m.mode(authFile(m))).toBe(0o600)
  expect(m.read(m.slot("backups", "grok", backup!, "auth.json"))).toBe(slotText({ [ACCOUNT]: session("home@acme.dev", "h"), [API_KEY]: apiKey("fake-home-key") }))
})

test("a load of the login already live leaves auth.json byte for byte", async () => {
  const text = `{"${ACCOUNT}": ${JSON.stringify(session("a@acme.dev", "a"))}, "${ENTERPRISE}": ${JSON.stringify(session("e@acme.dev", "e"))}}`
  m.write(authFile(m), text)
  expect((await grok("save", "a")).code).toBe(0)
  expect((await grok("load", "a")).code).toBe(0)
  expect(live()).toBe(text)
})

test("a load writes through a symlinked auth.json to its target, and signing out empties the target and keeps the link", async () => {
  const target = m.write("dotfiles/grok-auth.json", slotText(account("home@acme.dev", "h")))
  mkdirSync(m.env.GROK_HOME!, { recursive: true })
  symlinkSync(target, authFile(m))
  putGrokSlot(m, "work", account("work@acme.dev", "w"))

  expect((await grok("load", "work")).code).toBe(0)
  expect(lstatSync(authFile(m)).isSymbolicLink()).toBe(true)
  expect(m.read(target)).toBe(liveText(account("work@acme.dev", "w")))

  expect((await grok("clear")).code).toBe(0)
  expect(lstatSync(authFile(m)).isSymbolicLink()).toBe(true)
  expect(m.read(target)).toBe("{}")
  expect((await grok("save", "a")).err).toBe(NOT_LOGGED_IN)
})

test("a load grok would refuse fails before the switch begins, so attribution stays with the live slot", async () => {
  putGrokSlot(m, "e", { [ENTERPRISE]: session("e@acme.dev", "e") })
  const text = logIntoGrok(m, { ...account("a@acme.dev", "a"), [ENTERPRISE]: session("dormant@acme.dev", "d") })
  const before = m.read(text)
  expect(await grok("load", "e")).toMatchObject({
    code: 2,
    out: "",
    err: `[kyora-switch] the slot's login is for ${ENTERPRISE}, but grok signs in with ${ACCOUNT} (GROK_OIDC_*, GROK_OAUTH2_* or config.toml); auth.json is unchanged\n`,
  })
  expect(live()).toBe(before)
  for (const file of ["switch-history.gaps.jsonl", "switch-history.jsonl", "backups"]) expect(m.exists(m.slot(file))).toBe(false)
})

test("a legacy login loads where grok would read it: not under a web login of today's scope that grok refuses first", async () => {
  const legacy = { [LEGACY]: session("l@acme.dev", "l") }
  putGrokSlot(m, "legacy", legacy)
  logIntoGrok(m, account("a@acme.dev", "a", { auth_mode: "web_login" }))
  const before = live()
  expect(await grok("load", "legacy")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] the slot's login is for ${LEGACY}, but grok signs in with ${ACCOUNT} (GROK_OIDC_*, GROK_OAUTH2_* or config.toml); auth.json is unchanged\n` })
  expect(live()).toBe(before)

  const dormant = { [ENTERPRISE]: session("dormant@acme.dev", "d") }
  logIntoGrok(m, { ...account("a@acme.dev", "a"), ...dormant })
  expect((await grok("load", "legacy")).code).toBe(0)
  expect(live()).toBe(liveText({ ...legacy, ...dormant }))
})

test("a load follows GROK_AUTH_PATH, its lock beside it, and refuses a slot with no credentials or unreadable ones", async () => {
  m.env.GROK_AUTH_PATH = m.at("custom", "auth.json")
  putGrokSlot(m, "a", account("a@acme.dev", "a"))
  expect((await grok("load", "a")).code).toBe(0)
  const loaded = liveText(account("a@acme.dev", "a"))
  expect(m.read("custom/auth.json")).toBe(loaded)
  expect(m.mode("custom")).toBe(0o700)
  expect(readdirSync(m.at("custom")).sort()).toEqual(["auth.json", "auth.json.lock"])
  expect(m.exists(authFile(m))).toBe(false)

  m.putSlot("grok", "none", { account: "n@acme.dev" })
  m.putSlot("grok", "empty", { account: "n@acme.dev" }, { "auth.json": "{}" })
  m.putSlot("grok", "broken", { account: "n@acme.dev" }, { "auth.json": "{not json" })
  for (const [name, why] of [["none", "slot has no Grok Build credentials"], ["empty", "slot has no Grok Build credentials"], ["broken", "the slot's auth.json is not valid JSON"]] as const) {
    expect(await grok("load", name)).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${why}\n` })
  }
  expect(m.read("custom/auth.json")).toBe(loaded)
})

test("clear signs out the active scope alone, as grok's logout does, then the key, and deletes the file with the last one", async () => {
  const enterprise = session("e@acme.dev", "e")
  const signedOut = (who: string) => `grok signed out locally: ${who}\n  the account keeps its session, so a saved slot still loads; run \`grok login\` for another one\n`
  logIntoGrok(m, { ...account("a@acme.dev", "a"), [API_KEY]: apiKey("fake-xai-key"), [ENTERPRISE]: enterprise })
  expect(await grok("clear")).toMatchObject({ code: 0, out: signedOut("a@acme.dev") })
  expect(live()).toBe(liveText({ [ENTERPRISE]: enterprise, [API_KEY]: apiKey("fake-xai-key") }))
  expect((await grok("clear")).code).toBe(0)
  expect(live()).toBe(liveText({ [ENTERPRISE]: enterprise }))

  logIntoGrok(m, account("a@acme.dev", "a"))
  expect((await grok("clear")).code).toBe(0)
  expect(m.exists(authFile(m))).toBe(false)
  expect(await grok("clear")).toMatchObject({ code: 0, out: "grok is already signed out: run `grok login`\n", err: "" })
  expect(m.exists(authFile(m))).toBe(false)
})

test("the login is the active scope's entry, else the legacy scope's; a web login is none, and hides a legacy one", async () => {
  const a = session("a@acme.dev", "a")
  const b = session("b@acme.dev", "b")
  for (const [entries, expected] of [
    [{ [ACCOUNT]: a, [LEGACY]: b }, { [ACCOUNT]: a }],
    [{ [LEGACY]: b }, { [LEGACY]: b }],
    [{ [ACCOUNT]: { ...a, key: undefined }, [LEGACY]: b }, { [LEGACY]: b }],
    [{ [ACCOUNT]: { ...a, auth_mode: "web_login" }, [LEGACY]: b }, null],
    [{ [ACCOUNT]: { ...a, auth_mode: "grok" }, [LEGACY]: b }, null],
  ] as [Entries, Entries | null][]) {
    logIntoGrok(m, entries)
    const result = await grok("save", "s")
    if (expected === null) expect(result).toMatchObject({ code: 2, err: NOT_LOGGED_IN })
    else {
      expect(result.code).toBe(0)
      expect(m.read(slotFile(m, "s"))).toBe(slotText(expected))
    }
  }
})

test("the scope comes from the OIDC or OAuth2 env, else config.toml, as grok keys it; an empty variable is set", async () => {
  const scopes = [ACCOUNT, ENTERPRISE, "https://auth.acme.example::c2", "::", "https://idp.acme.example::", "::c2", "https://auth.x.ai::c3"]
  logIntoGrok(m, Object.fromEntries(scopes.map((scope, index) => [scope, session(`scope-${index}@acme.dev`, `s${index}`)])))
  const used = async (env: Env) => {
    const { out } = await m.runWith(env, "grok", "save", "s")
    return scopes[Number(out.match(/^saved grok "s": scope-(\d)@acme\.dev\n/)![1])]
  }
  const oidc = { GROK_OIDC_ISSUER: "https://idp.acme.example", GROK_OIDC_CLIENT_ID: "cli" }
  const oauth2 = { GROK_OAUTH2_ISSUER: "https://auth.acme.example", GROK_OAUTH2_CLIENT_ID: "c2" }
  expect(await used({})).toBe(ACCOUNT)
  expect(await used({ ...oidc, GROK_OIDC_ISSUER: "https://idp.acme.example/" })).toBe(ENTERPRISE)
  expect(await used(oauth2)).toBe("https://auth.acme.example::c2")
  expect(await used({ ...oidc, ...oauth2 })).toBe(ENTERPRISE)
  expect(await used({ GROK_OIDC_ISSUER: "https://idp.acme.example" })).toBe(ACCOUNT)
  expect(await used({ GROK_OIDC_ISSUER: "", GROK_OIDC_CLIENT_ID: "" })).toBe("::")
  expect(await used({ ...oidc, GROK_OIDC_CLIENT_ID: "" })).toBe("https://idp.acme.example::")
  expect(await used({ ...oauth2, GROK_OAUTH2_ISSUER: "" })).toBe("::c2")
  expect(await used({ ...oauth2, GROK_OIDC_ISSUER: "" })).toBe("https://auth.acme.example::c2")

  const config = `${m.env.GROK_HOME}/config.toml`
  m.write(config, '[grok_com_config.oidc]\nissuer = "https://idp.acme.example/"\nclient_id = "cli"\n')
  expect(await used({})).toBe(ENTERPRISE)
  m.write(config, '[auth.oauth2]\nclient_id = "c3"\n')
  expect(await used({})).toBe("https://auth.x.ai::c3")
  expect(await used(oidc)).toBe(ENTERPRISE)
  m.write(config, "[auth.oauth2\n")
  expect(await used({})).toBe(ACCOUNT)
})

test("a stored API key alone is named by the key and never shows it whole", async () => {
  const key = "fake-xai-key-1234"
  const name = `key …1234 #${createHash("sha256").update(key).digest("hex").slice(0, 8)}`
  logIntoGrok(m, { [API_KEY]: apiKey(key) })
  const result = await grok("save", "k")
  expect(result).toMatchObject({ code: 0, out: saved("k", `${name} · api key`), err: "" })
  expect(meta("k")).toMatchObject({ identity: { account: name, plan: "api key" }, live: fingerprint(key) })
  // a key never expires, and has no account to ask a quota for
  const usage = await grok("usage", "--json")
  expect(JSON.parse(usage.out)).toEqual({ grok: [{ provider: "grok", slot: "k", account: `${name} · api key`, live: true, quota: null }] })
  expect(result.all + usage.all).not.toContain("fake-xai-key")
  expect(xai.seen).toEqual([])
})

test("a login with no email shows the full name, which is never its account, and is matched by its user id", async () => {
  logIntoGrok(m, account("", "a"))
  expect((await grok("save", "a")).out).toBe(saved("a", "Fixture User"))
  expect(meta("a").identity).toEqual({ name: "Fixture User", id: `${ACCOUNT} user-a` })
  logIntoGrok(m, account("", "a", { principal_type: "Team" }))
  expect((await grok("save", "team")).out).toBe(saved("team", "Fixture User · team"))
  expect(meta("team").identity).toEqual({ name: "Fixture User", plan: "team" })
})

test("a team login without email follows its slot through a token rotation and grok's user lookup, and never into another team's", async () => {
  // grok signs a team in with the team as its user id, then rewrites it to the user's once it looks the user up
  const team = (refresh: string, principal: string, user = principal) =>
    account("", refresh, { user_id: user, principal_type: "Team", principal_id: principal, team_name: "Acme" })
  const who = "Fixture User · Acme · team"
  await save("acme", team("t1", "team-1"))
  await save("other", team("o1", "team-2"))
  expect(meta("acme").identity.id).toBe(`${ACCOUNT} Team team-1`)

  logIntoGrok(m, team("t2", "team-1", "user-t"))
  expect((await grok("sync")).out).toBe(`grok     synced "acme": ${who}\n`)
  expect(refreshIn(slotLogin(m, "acme"))).toBe("fake-refresh-t2")
  expect(refreshIn(slotLogin(m, "other"))).toBe("fake-refresh-o1")

  logIntoGrok(m, team("n1", "team-3"))
  expect((await grok("sync")).out).toBe(`grok     ${who} is in no slot; save it first\n`)

  // two users' slots of one team share its id: a rotation of either matches both, so neither is written
  await save("acme2", team("u1", "team-1", "user-u"))
  logIntoGrok(m, team("t3", "team-1", "user-t"))
  expect((await grok("sync")).out).toBe(`grok     ${who} has the email of "acme", "acme2" and the token of none: not synced; \`${PROGRAM} grok save <slot>\` picks one\n`)
  expect(refreshIn(slotLogin(m, "acme"))).toBe("fake-refresh-t2")
  expect(refreshIn(slotLogin(m, "acme2"))).toBe("fake-refresh-u1")
})

test("an organization login without email is matched by the organization, one with an email by the email", async () => {
  const org = (email: string, user: string) => account(email, "o", { user_id: user, principal_type: "Organization", principal_id: "org-1" })
  await save("o", org("", "org-1"))
  expect(meta("o").identity).toEqual({ name: "Fixture User", id: `${ACCOUNT} Organization org-1` })
  await save("o", org("", "user-o"))
  expect(meta("o").identity.id).toBe(`${ACCOUNT} Organization org-1`)
  await save("o", org("o@acme.dev", "user-o"))
  expect(meta("o").identity).toEqual({ account: "o@acme.dev" })
})

test("a login is told from another by its refresh token, else its session token", async () => {
  await save("a", account("a@acme.dev", "a"))
  expect(meta("a").live).toBe(fingerprint("fake-refresh-a"))
  await save("a", account("a@acme.dev", "a", { refresh_token: undefined }))
  expect(meta("a").live).toBe(fingerprint("fake-session-a"))
})

test("a slot is backed up when its stored key changes, not on a routine refresh", async () => {
  await save("work", { ...account("a@acme.dev", "a"), [API_KEY]: apiKey("fake-key-1") })
  const rotated = account("a@acme.dev", "a", { key: "fake-session-a2" })
  const backups = () => (m.exists(m.slot("sync-backups", "grok")) ? readdirSync(m.slot("sync-backups", "grok")) : [])

  logIntoGrok(m, { ...rotated, [API_KEY]: apiKey("fake-key-1") })
  expect((await grok("sync")).out).toBe('grok     synced "work": a@acme.dev\n')
  expect(backups()).toEqual([])

  logIntoGrok(m, { ...rotated, [API_KEY]: apiKey("fake-key-2") })
  expect((await grok("sync")).out).toBe('grok     synced "work": a@acme.dev\n')
  expect(m.read(slotFile(m, "work"))).toBe(slotText({ ...rotated, [API_KEY]: apiKey("fake-key-2") }))
  expect(backups()).toHaveLength(1)
  expect(m.read(m.slot("sync-backups", "grok", backups()[0]!, "auth.json"))).toBe(slotText({ ...rotated, [API_KEY]: apiKey("fake-key-1") }))
})

test("a slot holding another scope's login as well is backed up before sync narrows it to grok's own", async () => {
  const both = { ...account("a@acme.dev", "a"), [ENTERPRISE]: session("e@acme.dev", "e") }
  putGrokSlot(m, "work", both)
  logIntoGrok(m, account("a@acme.dev", "a"))
  expect((await grok("sync")).out).toBe('grok     synced "work": a@acme.dev\n')
  expect(m.read(slotFile(m, "work"))).toBe(slotText(account("a@acme.dev", "a")))
  const [backup] = readdirSync(m.slot("sync-backups", "grok"))
  expect(m.read(m.slot("sync-backups", "grok", backup!, "auth.json"))).toBe(slotText(both))
})

test("an access token expires at expires_at, else 30 days after create_time, grok's own TTL", async () => {
  putGrokSlot(m, "a", account("a@acme.dev", "a"))
  putGrokSlot(m, "b", account("b@acme.dev", "b", { expires_at: undefined }))
  const rows = JSON.parse((await grok("usage", "--json")).out).grok as { expiresAt: number }[]
  expect(rows.map((row) => row.expiresAt)).toEqual([Date.parse("2099-01-01T00:00:00Z"), Date.parse("2026-10-31T00:00:00Z")])
})

test("GROK_AUTH beats every slot and an environment key beats a stored one; neither value is read into a slot", async () => {
  const keyOnly = { [API_KEY]: apiKey("fake-xai-key") }
  const signedIn = account("a@acme.dev", "a")
  const notes = async (entries: Entries, env: Env) => {
    logIntoGrok(m, entries)
    const result = await m.runWith(env, "grok", "save", "s")
    expect(result.code).toBe(0)
    expect(m.read(slotFile(m, "s"))).toBe(slotText(entries))
    return result.err
  }
  expect(await notes(keyOnly, {})).toBe("")
  expect(await notes(keyOnly, { XAI_API_KEY: "fake-env-key" })).toBe(`[kyora-switch] ${XAI_API_KEY_NOTE}\n`)
  expect(await notes(signedIn, { XAI_API_KEY: "fake-env-key" })).toBe("")
  expect(await notes(keyOnly, { GROK_CODE_XAI_API_KEY: "fake-legacy-key" })).toBe(`[kyora-switch] ${XAI_API_KEY_NOTE}\n`)
  const GROK_AUTH = JSON.stringify(session("env@acme.dev", "env"))
  expect(await notes(signedIn, { GROK_AUTH })).toBe(`[kyora-switch] ${GROK_AUTH_NOTE}\n`)
  expect((await m.runWith({ GROK_AUTH }, "grok", "load", "s")).err).toBe(`[kyora-switch] ${GROK_AUTH_NOTE}\n`)

  // signed out, status still says it
  expect((await grok("clear")).code).toBe(0)
  const status = await m.runWith({ GROK_AUTH }, "status")
  expect(status).toMatchObject({ code: 0, err: `[kyora-switch] ${GROK_AUTH_NOTE}\n` })
  expect(status.out).toContain("\ngrok     not logged in: run `grok login`\n")
})

test("a renewal trades the refresh token at xAI's token endpoint and keeps the stored key", async () => {
  const entry = session("a@acme.dev", "a", { ...expired(), principal_type: "Team", principal_id: "team-1" })
  putGrokSlot(m, "a", { [ACCOUNT]: entry, [API_KEY]: apiKey("fake-xai-key") }, { account: "a@acme.dev", plan: "team" })
  putGrokSlot(m, "spent", account("s@acme.dev", "spent", expired()))
  xai.valid = new Set(["fake-refresh-a"])
  const before = Date.now()
  expect(await grok("refresh")).toMatchObject({
    code: 0,
    out: `  a      a@acme.dev · team\n         75% left   monthly 25% used\n  spent  s@acme.dev\n         access token expired 1h ago; not renewed: ${SPENT}\n`,
    err: `[kyora-switch] grok "spent": login not renewed: ${SPENT}\n`,
  })
  expect(xai.seen[0]).toMatchObject({
    method: "POST",
    path: "/token",
    body: `grant_type=refresh_token&refresh_token=fake-refresh-a&client_id=${CLIENT_ID}&principal_type=Team&principal_id=team-1`,
  })
  expect(xai.seen[0]!.headers["content-type"]).toStartWith("application/x-www-form-urlencoded")

  const { create_time, expires_at } = slotLogin(m, "a")[ACCOUNT] as { create_time: string; expires_at: string }
  const created = Date.parse(create_time)
  expect(created).toBeGreaterThanOrEqual(before)
  expect(created).toBeLessThanOrEqual(Date.now())
  expect(create_time).toBe(new Date(created).toISOString())
  expect(expires_at).toBe(new Date(created + 3_600_000).toISOString())
  expect(m.read(slotFile(m, "a"))).toBe(slotText({ [ACCOUNT]: { ...entry, key: "fake-session-a-2", create_time, refresh_token: "fake-refresh-a-2", expires_at }, [API_KEY]: apiKey("fake-xai-key") }))
  expect(meta("a")).toMatchObject({ identity: { account: "a@acme.dev", plan: "team" }, createdAt: 1, renewedFrom: fingerprint("fake-refresh-a") })
})

test("a renewal is not sent on to where a token server redirects", async () => {
  putGrokSlot(m, "a", account("a@acme.dev", "a", expired()))
  xai.reply = () => new Response(null, { status: 307, headers: { location: `${xai.url}/elsewhere` } })
  expect((await grok("refresh")).err).toBe('[kyora-switch] grok "a": login not renewed: network error: could not reach the token server\n')
  expect(xai.seen.map(({ path }) => path)).not.toContain("/elsewhere")
})

test("a renewal keeps the refresh token it sent and drops the expiry when the answer has neither", async () => {
  putGrokSlot(m, "a", account("a@acme.dev", "a", expired()))
  xai.reply = () => Response.json({ access_token: "fake-session-new" })
  expect((await grok("refresh")).code).toBe(0)
  const { expires_at: _, ...entry } = session("a@acme.dev", "a")
  const { create_time } = slotLogin(m, "a")[ACCOUNT]!
  expect(m.read(slotFile(m, "a"))).toBe(slotText({ [ACCOUNT]: { ...entry, key: "fake-session-new", create_time } }))
})

test("refresh leaves alone what grok does not renew through xAI: other issuers, external providers, stored keys", async () => {
  putGrokSlot(m, "external", account("x@acme.dev", "x", { ...expired(), auth_mode: "external" }))
  putGrokSlot(m, "issuer", account("i@acme.dev", "i", { ...expired(), oidc_issuer: "https://idp.acme.example" }))
  putGrokSlot(m, "key", { [API_KEY]: apiKey("fake-xai-key") }, { account: "key …-key #00000000", plan: "api key" })
  putGrokSlot(m, "none", account("n@acme.dev", "n", { ...expired(), refresh_token: undefined }))
  m.putSlot("grok", "broken", { account: "b@acme.dev" }, { "auth.json": "{not json" })
  const files = ["broken", "external", "issuer", "key", "none"].map((name) => slotFile(m, name))
  const before = files.map((file) => m.read(file))
  const itself = (name: string) => `[kyora-switch] grok "${name}": Grok Build renews this login itself; load the slot to renew it\n`
  expect(await grok("refresh")).toMatchObject({
    code: 0,
    err: `${itself("external")}${itself("issuer")}[kyora-switch] grok "none": login not renewed: no refresh token is stored: log in again and save\n`,
  })
  expect(xai.spent()).toEqual([])
  expect(files.map((file) => m.read(file))).toEqual(before)
})

test("usage asks the CLI proxy with the session token and user id, never with an API key", async () => {
  putGrokSlot(m, "a", account("a@acme.dev", "a-2"))
  putGrokSlot(m, "issuer", account("b@acme.dev", "b-2", { oidc_issuer: "https://idp.acme.example" }))
  putGrokSlot(m, "key", { [API_KEY]: apiKey("fake-xai-key-2") }, { account: "a key", plan: "api key" })
  expect(await grok("usage")).toMatchObject({
    code: 0,
    out: "  a       a@acme.dev\n          75% left   monthly 25% used\n  issuer  b@acme.dev\n          no quota reported\n  key     a key · api key\n          no quota reported\n",
    err: "",
  })
  expect(xai.seen).toHaveLength(1)
  expect(xai.seen[0]).toMatchObject({
    method: "GET",
    path: "/usage",
    headers: { accept: "application/json", authorization: "Bearer fake-session-a-2", "x-xai-token-auth": "xai-grok-cli", "x-userid": "user-a-2", "x-grok-client-version": "1.0.52", "x-grok-client-mode": "headless" },
  })
})

// ── the login lock: an flock on auth.json.lock, stamped `pid:unix seconds`, a file Grok Build shares and never deletes ──

const OLD_STAMP = "4242:1700000000 and what a longer stamp left behind"

test("a load and a clear take grok's login lock, stamp it as grok does and leave the file in place", async () => {
  putGrokSlot(m, "b", account("b@acme.dev", "b"))
  logIntoGrok(m, account("a@acme.dev", "a"))
  for (const args of [["load", "b"], ["clear"]]) {
    const inode = m.exists(loginLock(m)) ? statSync(loginLock(m)).ino : undefined
    if (inode !== undefined) m.write(loginLock(m), OLD_STAMP)
    const before = Math.floor(Date.now() / 1000)
    const { proc, done } = m.spawn(["grok", ...args])
    expect((await done).code).toBe(0)
    const stamp = m.read(loginLock(m))
    expect(stamp).toMatch(/^\d+:\d+$/)
    const [pid, seconds] = stamp.split(":").map(Number)
    expect(pid).toBe(proc.pid)
    expect(seconds).toBeGreaterThanOrEqual(before)
    expect(seconds).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
    expect(m.mode(loginLock(m))).toBe(0o600)
    expect(isLocked(loginLock(m))).toBe(false)
    if (inode !== undefined) expect(statSync(loginLock(m)).ino).toBe(inode)
  }
})

test("while grok holds its login lock past ten seconds, load, clear and refresh leave auth.json and the lock file as they are", async () => {
  const entries = account("a@acme.dev", "a", expired())
  xai.valid = new Set(["fake-refresh-a"])
  logIntoGrok(m, entries)
  const before = live()
  m.write(loginLock(m), "4242:1700000000")
  // each in its own slot store, so they wait for grok alone and not for one another
  const start = async (command: string, ...args: string[]) => {
    m.env.KYORA_SWITCH_DIR = m.at(command)
    putGrokSlot(m, "a", entries)
    const started = Date.now()
    const result = await m.spawn(["grok", command, ...args]).done
    return { ...result, took: Date.now() - started }
  }
  const release = holdFlock(loginLock(m))
  const [load, clear, refresh] = await Promise.all([start("load", "a"), start("clear"), start("refresh")]).finally(release)
  for (const { took } of [load, clear, refresh]) expect(took).toBeGreaterThanOrEqual(10_000)

  const busy = { code: 2, out: "", err: `[kyora-switch] grok holds ${loginLock(m)} (pid 4242); kyora-switch left auth.json unchanged, try again once grok is idle\n` }
  expect(load).toMatchObject(busy)
  expect(clear).toMatchObject(busy)
  const why = "Grok Build held its login lock, it may be renewing the login itself; try again"
  expect(refresh).toMatchObject({ code: 0, out: `* a  a@acme.dev\n     access token expired 1h ago; not renewed: ${why}\n`, err: `[kyora-switch] grok "a": live login not renewed: ${why}\n` })
  expect(xai.spent()).toEqual([])
  expect(live()).toBe(before)
  expect(m.read(loginLock(m))).toBe("4242:1700000000")
}, 20_000)

test("a grok holding its login lock makes refresh wait, and a renewal grok made meanwhile is kept, not spent again", async () => {
  xai.valid = new Set(["fake-refresh-a"])
  await save("adv", account("a@acme.dev", "a", expired()))
  const own = account("a@acme.dev", "a-grok")
  const release = holdFlock(loginLock(m))
  const refresh = m.spawn(["grok", "refresh"])
  try {
    // the slots are locked right before grok's lock is asked for; nothing shows the wait for that one
    while (!m.exists(m.slot("grok", ".switch.lock.d"))) await Bun.sleep(5)
    await Bun.sleep(500)
    expect(refresh.proc.exitCode).toBeNull()
    logIntoGrok(m, own)
  } finally {
    release()
  }
  expect(await refresh.done).toMatchObject({ code: 0, out: "* adv  a@acme.dev\n       75% left   monthly 25% used\n", err: "" })
  expect(xai.spent()).toEqual([])
  expect(live()).toBe(slotText(own))
  expect(m.read(slotFile(m, "adv"))).toBe(slotText(own))
})

// ── kyora-switch against itself, and renewals ──

test("save, switch and load back round-trips both accounts, and the live login syncs into its slot", async () => {
  await save("a", account("a@acme.dev", "a"))
  await save("b", account("b@acme.dev", "b"))
  expect(await grok("load", "a")).toMatchObject({ code: 0, out: 'grok → "a": a@acme.dev\n', err: "" })
  expect(live()).toBe(liveText(account("a@acme.dev", "a")))
  expect((await grok("list")).out).toBe("a        a@acme.dev  (active)  training opted out\nb        b@acme.dev  training opted out\n")

  const rotated = account("a@acme.dev", "a", { key: "fake-session-a2" })
  logIntoGrok(m, rotated)
  expect((await grok("sync")).out).toBe('grok     synced "a": a@acme.dev\n')
  expect(m.read(slotFile(m, "a"))).toBe(slotText(rotated))
  expect(m.read(slotFile(m, "b"))).toBe(slotText(account("b@acme.dev", "b")))
})

test("refresh never spends the live grant, spends a shared one once for every slot, and leaves grok's own renewals to grok", async () => {
  const past = expired()
  putGrokSlot(m, "a", account("live@acme.dev", "live"))
  putGrokSlot(m, "b", account("renamed@acme.dev", "live", past))
  putGrokSlot(m, "c", account("s@acme.dev", "shared", past))
  putGrokSlot(m, "d", { ...account("s@acme.dev", "shared", past), [API_KEY]: apiKey("fake-key-d") })
  putGrokSlot(m, "e", account("e@acme.dev", "e", { ...past, oidc_issuer: "https://idp.acme.example" }))
  logIntoGrok(m, account("live@acme.dev", "live"))
  xai.valid = new Set(["fake-refresh-shared", "fake-refresh-live", "fake-refresh-e"])

  expect(await grok("refresh")).toMatchObject({ code: 0, err: '[kyora-switch] grok "e": Grok Build renews this login itself; load the slot to renew it\n' })
  expect(xai.spent()).toEqual(["fake-refresh-shared"])
  expect(refreshIn(slotLogin(m, "b"))).toBe("fake-refresh-live")
  const renewed = slotLogin(m, "c")
  expect(refreshIn(renewed)).toBe("fake-refresh-shared-2")
  expect(Object.keys(renewed)).toEqual([ACCOUNT])
  expect(m.read(slotFile(m, "d"))).toBe(slotText({ ...renewed, [API_KEY]: apiKey("fake-key-d") }))
  for (const name of ["c", "d"]) expect(meta(name).renewedFrom).toBe(fingerprint("fake-refresh-shared"))
})

/** a refresh stopped in its token call: resolves once the call came in, and `release` lets it be answered */
async function slowRefresh() {
  const asked = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  xai.during = () => {
    asked.resolve()
    return answered.promise
  }
  const { done } = m.spawn(["grok", "refresh"])
  await asked.promise
  return { done, release: () => answered.resolve() }
}

test("a load during a slow refresh of its slot waits for it, and puts the rotated token live and in the slot", async () => {
  xai.valid = new Set(["fake-refresh-b"])
  putGrokSlot(m, "b", account("b@acme.dev", "b", expired()))
  await save("a", account("a@acme.dev", "a"))
  const before = live()

  const refresh = await slowRefresh()
  const load = m.spawn(["grok", "load", "b"])
  await slotsAwaited()
  expect(load.proc.exitCode).toBeNull()
  expect(live()).toBe(before)
  refresh.release()
  expect((await refresh.done).code).toBe(0)
  expect(await load.done).toMatchObject({ code: 0, out: 'grok → "b": b@acme.dev\n', err: "" })

  expect(xai.spent()).toEqual(["fake-refresh-b"])
  expect(refreshIn(slotLogin(m, "b"))).toBe("fake-refresh-b-2")
  expect(live()).toBe(liveText(slotLogin(m, "b")))
})

test("a load of a slot sharing a grant being renewed gets the renewal, not the spent token", async () => {
  xai.valid = new Set(["fake-refresh-shared"])
  const past = expired()
  putGrokSlot(m, "c", account("s@acme.dev", "shared", past))
  putGrokSlot(m, "d", { ...account("s@acme.dev", "shared", past), [API_KEY]: apiKey("fake-key-d") })
  await save("a", account("a@acme.dev", "a"))

  const refresh = await slowRefresh()
  const load = m.spawn(["grok", "load", "d"])
  await slotsAwaited()
  expect(load.proc.exitCode).toBeNull()
  refresh.release()
  expect((await refresh.done).code).toBe(0)
  expect(await load.done).toMatchObject({ code: 0, out: 'grok → "d": s@acme.dev\n', err: "" })

  expect(xai.spent()).toEqual(["fake-refresh-shared"])
  expect(refreshIn(slotLogin(m, "c"))).toBe("fake-refresh-shared-2")
  expect(live()).toBe(liveText({ ...slotLogin(m, "c"), [API_KEY]: apiKey("fake-key-d") }))
})

test("a refresh that waited for a load never spends the grant the load put live", async () => {
  const b = account("b@acme.dev", "b", expired())
  putGrokSlot(m, "b", b)
  await save("a", account("a@acme.dev", "a-2"))
  // the refresh reads slot "a", the live login, then waits for the load that holds the slots before it gets to "b"
  const release = holdSlots(m, "grok")
  const refresh = m.spawn(["grok", "refresh"])
  while (xai.seen.length === 0) await Bun.sleep(10)
  await Bun.sleep(300)
  expect(refresh.proc.exitCode).toBeNull()
  logIntoGrok(m, b)
  release()
  expect(await refresh.done).toMatchObject({ code: 0, err: "" })
  expect(xai.spent()).toEqual([])
  expect(live()).toBe(slotText(b))
  expect(m.read(slotFile(m, "b"))).toBe(slotText(b))
})

test("clear copies a token grok rotated since the last sync into its slot before signing out", async () => {
  await save("a", account("a@acme.dev", "a"))
  const enterprise = { [ENTERPRISE]: session("e@acme.dev", "e") }
  logIntoGrok(m, { ...account("a@acme.dev", "a2"), ...enterprise })
  expect((await grok("clear")).out).toStartWith("grok signed out locally: a@acme.dev\n")
  expect(m.read(slotFile(m, "a"))).toBe(slotText(account("a@acme.dev", "a2")))
  expect(live()).toBe(liveText(enterprise))
})

test("list and usage leave the live login's copy to the next run while the slots are busy", async () => {
  await save("a", account("a@acme.dev", "a"))
  logIntoGrok(m, account("a@acme.dev", "a2"))
  const release = holdSlots(m, "grok")
  const [list, usage] = await Promise.all([grok("list"), grok("usage")]).finally(release)
  expect(list).toMatchObject({ code: 0, out: "a        a@acme.dev  (active)  training opted out\n", err: "" })
  expect(usage).toMatchObject({ code: 0, out: "* a  a@acme.dev\n     no quota reported\n", err: "" })
  expect(refreshIn(slotLogin(m, "a"))).toBe("fake-refresh-a")
  expect((await grok("sync")).out).toBe('grok     synced "a": a@acme.dev\n')
  expect(refreshIn(slotLogin(m, "a"))).toBe("fake-refresh-a2")
}, 15_000)

test("refresh renews an idle grok's expired live login under its lock, live and in its slot, keeping every other scope", async () => {
  const entry = session("a@acme.dev", "a", expired())
  const key = { [API_KEY]: apiKey("fake-key-a") }
  const enterprise = { [ENTERPRISE]: session("e@acme.dev", "e") }
  xai.valid = new Set(["fake-refresh-a"])
  putGrokSlot(m, "adv", { [ACCOUNT]: entry, ...key })
  putGrokSlot(m, "b", account("b@acme.dev", "b"))
  logIntoGrok(m, { [ACCOUNT]: entry, ...key, ...enterprise })
  let held: { locked: boolean; stamp: string } | undefined
  xai.during = () => void (held = { locked: isLocked(loginLock(m)), stamp: m.read(loginLock(m)) })

  const first = m.spawn(["grok", "refresh"])
  expect(await first.done).toMatchObject({
    code: 0,
    out: "* adv  a@acme.dev\n       75% left   monthly 25% used\n  b    b@acme.dev\n       no quota reported\n",
    err: '[kyora-switch] grok "adv": renewed the live login\n',
  })
  expect(held).toEqual({ locked: true, stamp: expect.stringMatching(new RegExp(`^${first.proc.pid}:\\d+$`)) })
  expect(isLocked(loginLock(m))).toBe(false)

  expect(xai.spent()).toEqual(["fake-refresh-a"])
  const { create_time, expires_at } = liveLogin(m)[ACCOUNT] as { create_time: string; expires_at: string }
  expect(Date.parse(expires_at)).toBeGreaterThan(Date.now())
  const renewed = { ...entry, key: "fake-session-a-2", create_time, refresh_token: "fake-refresh-a-2", expires_at }
  expect(live()).toBe(liveText({ [ACCOUNT]: renewed, ...key, ...enterprise }))
  expect(m.mode(authFile(m))).toBe(0o600)
  expect(m.read(slotFile(m, "adv"))).toBe(slotText({ [ACCOUNT]: renewed, ...key }))
  expect(refreshIn(slotLogin(m, "b"))).toBe("fake-refresh-b")

  expect((await grok("refresh")).err).toBe("")
  expect(xai.spent()).toEqual(["fake-refresh-a"])
})

test("a live login is due five minutes before it expires, or GROK_AUTH_EARLY_INVALIDATION_SECS before", async () => {
  xai.valid = new Set(["fake-refresh-a"])
  await save("a", account("a@acme.dev", "a", { expires_at: new Date(Date.now() + 120_000).toISOString() }))
  expect((await m.runWith({ GROK_AUTH_EARLY_INVALIDATION_SECS: "30" }, "grok", "refresh")).err).toBe("")
  expect(xai.spent()).toEqual([])
  expect((await grok("refresh")).err).toBe('[kyora-switch] grok "a": renewed the live login\n')
  expect(xai.spent()).toEqual(["fake-refresh-a"])
})

test("while grok runs, refresh and usage leave its live login to it, and no hint says to load the slot already live; idle, only refresh renews it", async () => {
  xai.valid = new Set(["fake-refresh-a"])
  await save("adv", account("a@acme.dev", "a", expired()))
  const before = live()
  const row = (hint: string) => ({ code: 0, out: `* adv  a@acme.dev\n       access token expired 1h ago; ${hint}\n`, err: "" })
  const running = row("Grok Build is running and renews it itself")
  const idle = row(`Grok Build renews it when it next runs; \`${PROGRAM} refresh\` renews it now`)

  m.running("grok", 4242)
  expect(await grok("refresh")).toMatchObject(running)
  expect(await grok("usage")).toMatchObject(running)
  m.running("grok")
  expect(await grok("usage", "--no-renew")).toMatchObject(idle)
  expect(await grok("usage")).toMatchObject(idle)
  expect(xai.spent()).toEqual([])
  expect(live()).toBe(before)

  expect((await grok("refresh")).err).toBe('[kyora-switch] grok "adv": renewed the live login\n')
  expect(xai.spent()).toEqual(["fake-refresh-a"])
  expect(refreshIn(liveLogin(m))).toBe("fake-refresh-a-2")
})

test("a renewal that fails says why, live or not, never with a token", async () => {
  putGrokSlot(m, "old", account("o@acme.dev", "old", expired()))
  await save("adv", account("a@acme.dev", "a", expired()))
  const result = await grok("refresh")
  expect(result).toMatchObject({
    code: 0,
    out: `* adv  a@acme.dev\n       access token expired 1h ago; not renewed: ${SPENT}\n  old  o@acme.dev\n       access token expired 1h ago; not renewed: ${SPENT}\n`,
    err: `[kyora-switch] grok "adv": live login not renewed: ${SPENT}\n[kyora-switch] grok "old": login not renewed: ${SPENT}\n`,
  })
  expect(xai.spent()).toEqual(["fake-refresh-a", "fake-refresh-old"])
  expect(result.all).not.toContain("fake-refresh")
})

test.skipIf(process.getuid?.() === 0)("a renewal that cannot be written live fails loudly and keeps the rotated token in the slot", async () => {
  xai.valid = new Set(["fake-refresh-a"])
  await save("adv", account("a@acme.dev", "a", expired()))
  const before = live()
  m.write(loginLock(m), "")
  chmodSync(m.env.GROK_HOME!, 0o500)
  const result = await grok("refresh").finally(() => chmodSync(m.env.GROK_HOME!, 0o700))
  expect(result).toMatchObject({ code: 2, out: "" })
  const [, backup] = result.err.match(/^\[kyora-switch\] renewed the live Grok Build login but could not write it live \(.+\); the live login still holds the spent token\. The renewal is in (\S+): put its credentials back live, or run `grok login`\n$/)!
  expect(result.err).not.toContain("fake-refresh")
  expect(xai.spent()).toEqual(["fake-refresh-a"])
  expect(live()).toBe(before)
  expect(refreshIn(m.json(`${backup}/auth.json`))).toBe("fake-refresh-a-2")
  expect(refreshIn(slotLogin(m, "adv"))).toBe("fake-refresh-a-2")
})
