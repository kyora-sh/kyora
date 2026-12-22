import { expect } from "bun:test"
import { readdirSync, rmSync, statSync } from "node:fs"
import { fingerprint } from "./support/login"
import { keychainTest, useMachine } from "./support/machine"
import { apiKey, authFile, beforeSecurity, logIntoMuse, meta, MUSE_KEYCHAIN, putMuseSlot, slotFile, slotText } from "./support/muse"

/** Muse's login on macOS: a keychain item, which Muse reads first, beside auth.json */

const m = useMachine({ keychain: true })

const DISAGREE = "[kyora-switch] auth.json and the macOS keychain hold different Muse logins; kyora-switch follows the keychain, as Muse does on macOS\n"
const UNREADABLE = "[kyora-switch] the macOS keychain holds a Muse login kyora-switch cannot read; it follows the keychain, as Muse does on macOS, and not the login in auth.json\n"
const OPAQUE = "<opaque fake bytes>"

const muse = (...args: string[]) => m.run("muse", ...args)
const item = () => m.keychainItem(MUSE_KEYCHAIN, "meta")
const setItem = (value: string | null) => m.setKeychainItem(MUSE_KEYCHAIN, value, "meta")
const auth = () => (m.exists(authFile(m)) ? m.read(authFile(m)) : undefined)
const live = () => ({ "auth.json": auth(), "keychain.json": item() })
const filesIn = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).sort().filter((file) => file !== "slot.json").map((file) => [file, m.read(`${dir}/${file}`)]))
const backups = (kind: "backups" | "sync-backups") => (m.exists(m.slot(kind, "muse")) ? readdirSync(m.slot(kind, "muse")).sort().map((stamp) => filesIn(m.slot(kind, "muse", stamp))) : [])

/** a login in both stores, and as a slot holds the two */
function logIn(token: string): { "auth.json": string; "keychain.json": string } {
  const login = meta(`${token}@acme.dev`, token)
  logIntoMuse(m, login)
  setItem(JSON.stringify(login))
  return { "auth.json": slotText(login), "keychain.json": JSON.stringify(login) }
}

function putSlot(name: string, files: { "auth.json"?: string; "keychain.json"?: string }, account = `${name}@acme.dev`): void {
  m.putSlot("muse", name, { account, plan: "pro" }, files)
}

/** what `security` was run with since the last call */
function securityCalls(): { args: string[]; stdin?: string }[] {
  const calls = m.exists("keychain.log") ? m.read("keychain.log").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []
  m.write("keychain.log", "")
  return calls
}

const READ = { args: ["find-generic-password", "-a", "meta", "-w", "-s", MUSE_KEYCHAIN] }
const DELETE = { args: ["delete-generic-password", "-a", "meta", "-s", MUSE_KEYCHAIN] }
const write = (value: string) => ({ args: ["-i"], stdin: `add-generic-password -U -a "meta" -s "${MUSE_KEYCHAIN}" -X ${Buffer.from(value).toString("hex")}\n` })
const changes = () => securityCalls().filter((call) => call.args[0] !== "find-generic-password")

keychainTest("the keychain's login is the one that counts: its account, plan, refresh token and expiry", async () => {
  logIntoMuse(m, meta("file@acme.dev", "file"))
  setItem(JSON.stringify({ providers: { meta: meta("keychain@acme.dev", "keychain", { expires_at: 4_102_444_800, subs_tier_name: "max" }) } }))
  expect((await muse("save", "work")).code).toBe(0)
  expect(new Set(securityCalls().map((call) => JSON.stringify(call)))).toEqual(new Set([JSON.stringify(READ)]))
  expect(m.json(slotFile(m, "work", "slot.json"))).toMatchObject({ identity: { account: "keychain@acme.dev", plan: "max" }, live: fingerprint("fake-refresh-keychain") })
  expect(filesIn(m.slot("muse", "work"))).toEqual({ "auth.json": slotText(meta("file@acme.dev", "file")), "keychain.json": item()! })
  expect(JSON.parse((await muse("usage", "--json")).out).muse[0]).toMatchObject({ slot: "work", live: true, expiresAt: 4_102_444_800_000 })
  expect((await m.run("doctor")).out).toContain(`\nmuse: Muse\n  ${authFile(m)}\n  macOS keychain: ${MUSE_KEYCHAIN} (meta)\n  status:  keychain@acme.dev · max\n`)
})

keychainTest("a blob is read bare, or under meta or providers.meta; one of another shape is an unknown account, never auth.json's", async () => {
  const login = { access_token: "fake-a", user_email: "a@acme.dev" }
  for (const [blob, account] of [[login, "a@acme.dev"], [{ meta: login }, "a@acme.dev"], [{ providers: { meta: login } }, "a@acme.dev"], [{ other: login }, "unknown account"]] as const) {
    setItem(JSON.stringify(blob))
    expect(await muse("sync")).toMatchObject({ code: 0, out: `muse     ${account} is in no slot; save it first\n`, err: "" })
  }
  logIntoMuse(m, meta("file@acme.dev", "file"))
  setItem(OPAQUE)
  expect(await muse("save", "odd")).toMatchObject({ code: 0, out: `saved muse "odd": unknown account\n  ${m.slot("muse", "odd")}\n`, err: UNREADABLE })
  expect(m.json(slotFile(m, "odd", "slot.json"))).toMatchObject({ identity: {}, live: fingerprint(OPAQUE) })
  expect(JSON.parse((await muse("usage", "--json")).out).muse).toEqual([{ provider: "muse", slot: "odd", account: "unknown account", live: true, quota: null }])
})

keychainTest("two stores with different logins, or a keychain login that cannot be read beside one that can, are pointed out", async () => {
  const [a, b] = [meta("a@acme.dev", "a"), meta("a@acme.dev", "b")]
  const pairs: [object | null, string | null, string][] = [
    [a, JSON.stringify(a), ""],
    [a, JSON.stringify(b), DISAGREE],
    [a, null, ""],
    [null, JSON.stringify(a), ""],
    [a, OPAQUE, UNREADABLE],
    [null, OPAQUE, ""],
  ]
  for (const [file, blob, note] of pairs) {
    m.write(authFile(m), file ? { providers: { meta: file } } : {})
    setItem(blob)
    expect(await m.run("status")).toMatchObject({ code: 0, err: note })
  }
})

keychainTest("KYORA_SWITCH_NO_KEYCHAIN=1, or a test run of anything, keeps to auth.json and never runs security", async () => {
  logIntoMuse(m, meta("file@acme.dev", "file"))
  setItem(JSON.stringify(meta("keychain@acme.dev", "keychain")))
  for (const env of [{ KYORA_SWITCH_NO_KEYCHAIN: "1" }, { NODE_ENV: "test" }]) {
    expect((await m.runWith(env, "muse", "sync")).out).toBe("muse     file@acme.dev · pro is in no slot; save it first\n")
    expect((await m.runWith(env, "muse", "clear")).code).toBe(0)
    logIntoMuse(m, meta("file@acme.dev", "file"))
  }
  expect(securityCalls()).toEqual([])
  expect(item()).toBe(JSON.stringify(meta("keychain@acme.dev", "keychain")))
})

// ── switching both stores ──

keychainTest("a load puts back what the slot holds in both stores, a blob over stdin alone; clear empties both", async () => {
  const work = logIn("work")
  expect((await muse("save", "work")).code).toBe(0)
  expect(filesIn(m.slot("muse", "work"))).toEqual(work)
  const home = logIn("home")
  securityCalls()
  expect((await muse("load", "work")).code).toBe(0)
  expect(live()).toEqual(work)
  // the write, then a read to verify it
  const calls = securityCalls()
  expect(calls.slice(calls.findIndex((call) => call.args[0] === "-i"))).toEqual([write(work["keychain.json"]), READ])
  expect(backups("backups")).toEqual([home])

  expect((await muse("clear")).code).toBe(0)
  expect(live()).toEqual({ "auth.json": undefined, "keychain.json": undefined })
  expect(changes()).toEqual([DELETE])
})

keychainTest("a load of a slot with one store's login takes the other store's out", async () => {
  const work = logIn("work")
  putSlot("file", { "auth.json": work["auth.json"] })
  putSlot("blob", { "keychain.json": work["keychain.json"] })
  logIn("home")
  expect((await muse("load", "file")).code).toBe(0)
  expect(live()).toEqual({ "auth.json": work["auth.json"], "keychain.json": undefined })

  const other = { api_key: "other-fake-key" }
  m.write(authFile(m), { credential_backend: "keychain", providers: { other, meta: meta("home@acme.dev", "home") } })
  expect((await muse("load", "blob")).code).toBe(0)
  expect(live()).toEqual({ "auth.json": `${JSON.stringify({ credential_backend: "keychain", providers: { other } }, null, 2)}\n`, "keychain.json": work["keychain.json"] })
})

keychainTest("a keychain write that fails during a load puts both stores back", async () => {
  putSlot("work", logIn("work"))
  logIn("home")
  const before = live()
  beforeSecurity(m, "-i", "[ $n -eq 1 ] && exit 5")
  const loaded = await muse("load", "work")
  expect(loaded).toMatchObject({ code: 2, out: "" })
  expect(loaded.err).toEndWith("\n[kyora-switch] keychain write failed (exit 5)\n")
  expect(live()).toEqual(before)
  expect(changes()).toEqual([write(before["keychain.json"]!)])
})

keychainTest("a keychain delete that fails during a clear puts both stores back", async () => {
  logIn("home")
  const before = live()
  beforeSecurity(m, "delete-generic-password", "[ $n -eq 1 ] && exit 5")
  const cleared = await muse("clear")
  expect(cleared).toMatchObject({ code: 2, out: "" })
  expect(cleared.err).toEndWith("\n[kyora-switch] keychain delete failed: exit 5\n")
  expect(live()).toEqual(before)
  expect(changes()).toEqual([write(before["keychain.json"]!)])
})

keychainTest("when putting them back fails too, the error says the login may be split and where the outgoing one is, without any secret", async () => {
  putSlot("work", logIn("work"))
  const home = logIn("home")
  const split = (outgoing: string) => `[kyora-switch] Muse login may be split between auth.json and the keychain; ${outgoing} is backed up in ${m.slot("backups", "muse")}\n`
  const loaded = await m.runWith({ FAKE_SECURITY_WRITE_EXIT: "5" }, "muse", "load", "work")
  const cleared = await m.runWith({ FAKE_SECURITY_WRITE_EXIT: "5", FAKE_SECURITY_DELETE_EXIT: "5" }, "muse", "clear")
  for (const [result, outgoing] of [[loaded, "the login you switched away from"], [cleared, "the login you signed out"]] as const) {
    expect(result).toMatchObject({ code: 2, out: "" })
    expect(result.err).toEndWith(`\n${split(outgoing)}`)
    expect(result.err).not.toContain("fake-")
  }
  expect(backups("backups")).toEqual([home, home])
})

keychainTest("only the stores a failed switch touched are put back", async () => {
  putSlot("work", logIn("work"))
  putSlot("blob", { "keychain.json": JSON.stringify(meta("work@acme.dev", "work")) })
  setItem(JSON.stringify(meta("home@acme.dev", "home")))
  const text = m.read(m.write(authFile(m), { providers: "oops" }))
  const { ino } = statSync(authFile(m))
  for (const args of [["load", "work"], ["clear"]]) {
    expect((await muse(...args)).err).toEndWith('\n[kyora-switch] auth.json has a "providers" entry that is not an object; kyora-switch leaves it as it is\n')
    expect(live()).toEqual({ "auth.json": text, "keychain.json": JSON.stringify(meta("home@acme.dev", "home")) })
  }
  expect(changes()).toEqual([])
  // a write would have replaced the file
  expect(statSync(authFile(m)).ino).toBe(ino)

  rmSync(authFile(m))
  const before = live()
  beforeSecurity(m, "-i", "[ $n -eq 1 ] && exit 5")
  expect((await muse("load", "blob")).err).toEndWith("\n[kyora-switch] keychain write failed (exit 5)\n")
  expect(live()).toEqual(before)
})

// ── reading two stores Muse may be rewriting ──

keychainTest("the two stores are read twice, and once more only when they changed", async () => {
  logIn("work")
  expect((await muse("sync")).code).toBe(0)
  expect(securityCalls()).toEqual([READ, READ])
})

keychainTest("a login that changes between the reads of its two stores is read again, never taken for two logins", async () => {
  const next = logIn("next")
  m.write("next.json", m.json("keychain.json"))
  m.write("next-auth.json", next["auth.json"])
  logIn("old")
  beforeSecurity(m, "find-generic-password", `[ $n -eq 1 ] && /bin/cp "${m.at("next-auth.json")}" "${authFile(m)}" && /bin/cp "${m.at("next.json")}" "${m.at("keychain.json")}"`)
  const status = await m.run("status")
  expect(status).toMatchObject({ code: 0, err: "" })
  expect(status.out).toContain("\nmuse     next@acme.dev · pro  (no slot)\n")
  expect(securityCalls().filter((call) => call.args.includes(MUSE_KEYCHAIN))).toEqual(Array(4).fill(READ))
})

keychainTest("a keychain login that changes after auth.json was read twice is read again, and believed once two reads agree", async () => {
  const next = JSON.stringify(meta("next@acme.dev", "next"))
  setItem(next)
  m.write("next.json", m.json("keychain.json"))
  setItem(JSON.stringify(meta("old@acme.dev", "old")))
  beforeSecurity(m, "find-generic-password", `[ $n -eq 2 ] && /bin/cp "${m.at("next.json")}" "${m.at("keychain.json")}"`)
  expect(await muse("sync")).toMatchObject({ code: 0, out: "muse     next@acme.dev · pro is in no slot; save it first\n", err: "" })
  expect(securityCalls()).toEqual(Array(4).fill(READ))
})

keychainTest("a login that keeps changing is given up on after three tries", async () => {
  logIn("work")
  beforeSecurity(m, "find-generic-password", `echo "{\\"n\\": $n}" > "${authFile(m)}"`)
  expect(await muse("sync")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Muse's login changed while it was being read; try again\n" })
  expect(securityCalls()).toEqual(Array(6).fill(READ))
})

// ── the live login and its slot ──

keychainTest("an unrecognised blob is not filed into an API key slot with no account", async () => {
  putMuseSlot(m, "keyslot", apiKey("stored-fake-key"))
  const before = filesIn(m.slot("muse", "keyslot"))
  setItem(OPAQUE)
  expect(await muse("sync")).toMatchObject({ code: 0, out: "muse     unknown account is in no slot; save it first\n", err: "" })
  expect(filesIn(m.slot("muse", "keyslot"))).toEqual(before)
})

keychainTest("a new login in an unreadable blob never matches a slot through the stale auth.json", async () => {
  const work = logIn("work")
  putSlot("work", work)
  setItem(OPAQUE)
  expect((await muse("sync")).out).toBe("muse     unknown account is in no slot; save it first\n")
  expect(filesIn(m.slot("muse", "work"))).toEqual(work)
})

const file = (access: string, refresh: string) => slotText({ mechanism: "oauth", access_token: access, refresh_token: refresh, user_email: "a@acme.dev" })
const blob = (access: string) => JSON.stringify({ mechanism: "oauth", access_token: access, refresh_token: "fake-keychain-refresh", user_email: "a@acme.dev" })

keychainTest("an auth.json login replaced under the same keychain one is backed up before the sync, and a dozen token refreshes never push that out", async () => {
  const replaced = { "auth.json": file("OLDER-access", "OLDER-refresh"), "keychain.json": blob("fake-0") }
  putSlot("a", replaced, "a@acme.dev")
  for (let refresh = 0; refresh <= 12; refresh++) {
    const now = { "auth.json": file(`fake-file-${refresh}`, "fake-file-refresh"), "keychain.json": blob(`fake-${refresh}`) }
    m.write(authFile(m), now["auth.json"])
    setItem(now["keychain.json"])
    expect((await muse("sync")).out).toBe('muse     synced "a": a@acme.dev\n')
    expect(filesIn(m.slot("muse", "a"))).toEqual(now)
    expect(backups("sync-backups")).toEqual([replaced])
  }
  expect((await muse("sync")).out).toBe("muse     already current: a@acme.dev\n")
}, 20_000)
