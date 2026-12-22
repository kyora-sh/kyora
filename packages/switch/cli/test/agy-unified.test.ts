import { afterEach, beforeEach, expect } from "bun:test"
import { readdirSync, rmSync } from "node:fs"
import { Agy, EXPIRED, login, unifiedIdentity, unifiedLogin } from "./support/agy"
import { PROGRAM } from "./support/command"
import { keychainTest, useMachine } from "./support/machine"
import { startVendor, type Vendor } from "./support/vendor"

const m = useMachine({ keychain: true })
const agy = new Agy(m)

let vendor: Vendor

beforeEach(() => {
  vendor = startVendor(() => Response.json({ access_token: "fake-renewed", expires_in: 3600 }))
  agy.install()
  agy.startUnifiedSession()
  m.env.FAKE_AGY_USAGE = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Models", buckets: [{ id: "weekly", window: "weekly", remaining_fraction: 0.6 }, { id: "short", window: "5h", remaining_fraction: 0.25 }] }] } } })
})

afterEach(() => vendor.stop())

const QUOTA = { remainingPct: 25, detail: "Models weekly 40% used · Models 5h 75% used", windows: [{ label: "Models weekly", usedPct: 40 }, { label: "Models 5h", usedPct: 75 }] }
const REFERENCE_NOTE = "[kyora-switch] This login is not in the keychain item kyora-switch can save, so the slot is an account reference only. To change accounts, sign in through agy.\n"
const WORK = unifiedIdentity("work@example.test")
const HOME = unifiedIdentity("home@example.test")
const RENEWED_WORK = unifiedLogin("work", { access: "fake-renewed-work", refresh: "fake-refresh-work-2" })

const stored = (slot: string) => agy.stored(slot, "unified.txt")
const usage = async () => JSON.parse((await m.run("agy", "usage", "--json")).out).agy

async function save(name: string, blob = unifiedLogin(name)): Promise<void> {
  agy.unified = blob
  expect((await m.run("agy", "save", name)).code).toBe(0)
}

/** slots work and home, home's login live */
async function twoSlots(): Promise<void> {
  await save("work")
  await save("home")
}

keychainTest("a login agy keeps elsewhere is saved, listed, loaded and measured as a reference to the account agy reports", async () => {
  m.env.FAKE_AGY_STATUS = "\u001b[32mSigned in as work@example.test (Google).\u001b[0m"
  expect(await m.run("agy", "save", "work")).toMatchObject({ code: 0, out: `saved agy "work": ${WORK.name}\n  ${m.slot("agy", "work")}\n`, err: REFERENCE_NOTE })
  expect(agy.calls).not.toContain("usage --json")
  expect(agy.files("work")).toEqual(["slot.json"])
  expect(m.json(m.slot("agy", "work", "slot.json")).identity).toEqual(WORK)
  expect(m.read(m.slot("agy", "work", "slot.json"))).not.toContain("@")
  expect((await m.run("agy", "list")).out).toBe(`work     ${WORK.name}  (active)\n`)
  expect((await m.run("agy", "list", "--private")).out).toBe("work     •••  (active)\n")
  expect(JSON.parse((await m.run("status", "--json")).out).at(-1)).toMatchObject({ provider: "agy", identity: WORK, slot: "work" })
  expect((await m.run("doctor")).out).toContain(`\nagy: Antigravity\n  macOS keychain: gemini (antigravity-unified)\n  status:  ${WORK.name}\n`)

  m.running("agy", 4242)
  expect(await m.run("agy", "load", "work")).toMatchObject({ code: 0, out: `agy "work" is already active: ${WORK.name}\n`, err: "" })
  expect(await usage()).toEqual([{ provider: "agy", slot: "work", account: WORK.name, live: true, quota: QUOTA }])

  m.env.FAKE_AGY_STATUS = "Signed in as home@example.test."
  expect((await m.run("agy", "list")).out).toBe(`work     ${WORK.name}\n`)
  expect(await usage()).toEqual([
    { provider: "agy", slot: null, account: HOME.name, live: true, quota: QUOTA, note: "not saved to a slot" },
    { provider: "agy", slot: "work", account: WORK.name, live: false, quota: null, unavailable: "sign in to this account in agy to see its quota" },
  ])
  expect(await m.run("agy", "load", "work", "--force")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] "work" is an Antigravity account reference. Sign in to that account in agy, then run \`${PROGRAM} agy load work\` again.\n` })
  expect(readdirSync(m.slot("agy"))).not.toContain(".switch.lock.d")
  expect([agy.live, agy.unified]).toEqual([undefined, undefined])
}, 30_000)

keychainTest("the live quota is reported once when two slots refer to the same account", async () => {
  m.env.FAKE_AGY_STATUS = "Signed in as work@example.test (Google)."
  for (const name of ["first", "second"]) expect((await m.run("agy", "save", name)).code).toBe(0)
  expect(await usage()).toEqual([
    { provider: "agy", slot: "first", account: WORK.name, live: true, quota: QUOTA },
    { provider: "agy", slot: "second", account: WORK.name, live: false, quota: null, unavailable: 'same account as "first"' },
  ])
  expect(agy.calls.filter((call) => call === "usage --json")).toHaveLength(1)
})

keychainTest("quota is discarded when the login changes during the call", async () => {
  m.env.FAKE_AGY_STATUS = "Signed in as work@example.test (Google)."
  m.env.FAKE_AGY_STATUS_AFTER_USAGE = "Signed in as another@example.test."
  expect(await usage()).toEqual([{ provider: "agy", slot: null, account: WORK.name, live: true, quota: null, unavailable: "Antigravity account changed while reading quota", note: "not saved to a slot" }])
})

keychainTest("bad quota output is never relayed, and a failed answer never used", async () => {
  m.env.FAKE_AGY_STATUS = "Signed in as work@example.test (Google)."
  const answers = [[m.env.FAKE_AGY_USAGE!.replace("SUCCESS", "ERROR")], ["unexpected private diagnostic"], [m.env.FAKE_AGY_USAGE!, "1"]] as const
  for (const [FAKE_AGY_USAGE, FAKE_AGY_USAGE_EXIT] of answers) {
    const shown = await m.runWith({ FAKE_AGY_USAGE, FAKE_AGY_USAGE_EXIT }, "agy", "usage")
    expect(shown).toMatchObject({ code: 0, out: `* live  ${WORK.name}\n        could not read quota with \`agy usage --json\`\n        not saved to a slot\n`, err: "" })
  }
})

keychainTest("slots of the older form and the older keychain item are left alone", async () => {
  rmSync(agy.marker)
  agy.live = login("work")
  expect((await m.run("agy", "save", "old")).code).toBe(0)
  agy.startUnifiedSession()
  m.env.FAKE_AGY_STATUS = "Signed in as work@example.test (Google)."
  expect((await m.run("agy", "list")).out).toBe("old      work@example.test\n")
  expect(await m.run("agy", "load", "old")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] agy uses a unified login now and this slot holds the older form. Sign in to the account in agy and save it under a new slot name.\n" })
  expect(await m.run("agy", "save", "old")).toMatchObject({ code: 2, out: "", err: '[kyora-switch] "old" uses a different Antigravity login format. Save under a new slot name to keep both.\n' })
  expect(await m.run("agy", "clear")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Antigravity shares this login across apps. Manage sign-out in agy.\n" })
  expect(agy.live).toBe(login("work"))
  expect(agy.stored("old", "keychain.txt")).toBe(login("work"))
})

keychainTest("an ambiguous status is refused without echoing it, and a signed-out one is no login", async () => {
  for (const status of ["unexpected private diagnostic", "Signed in as work@example.test.\nSigned in as home@example.test."]) {
    m.env.FAKE_AGY_STATUS = status
    expect(await m.run("agy", "save", "work")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] could not identify the unified Antigravity account with `agy login --status`\n" })
  }
  m.env.FAKE_AGY_STATUS_EXIT = "1"
  expect(await m.run("agy", "save", "work")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Antigravity is not logged in: run `agy` and sign in\n" })
  expect((await m.run("agy", "list", "--json")).out).toBe("[]\n")
})

keychainTest("logins save, load and list byte for byte, in private files, backing the outgoing one up", async () => {
  agy.unified = unifiedLogin("work")
  expect(await m.run("agy", "save", "work")).toMatchObject({ code: 0, out: `saved agy "work": work@example.test\n  ${m.slot("agy", "work")}\n`, err: "" })
  expect(m.json(m.slot("agy", "work", "slot.json")).identity).toEqual({ account: "work@example.test", id: WORK.id })
  expect([m.mode(m.slot("agy", "work")), m.mode(m.slot("agy", "work", "unified.txt"))]).toEqual([0o700, 0o600])
  await save("home")
  expect(await m.run("agy", "load", "work")).toMatchObject({ code: 0, out: 'agy → "work": work@example.test\n', err: "" })
  expect(agy.unified).toBe(unifiedLogin("work"))
  expect(stored("work")).toBe(unifiedLogin("work"))
  expect((await m.run("agy", "list")).out).toBe("home     home@example.test\nwork     work@example.test  (active)\n")
  expect(agy.backups("unified.txt")).toEqual([unifiedLogin("home")])
  expect(agy.live).toBeUndefined()
})

keychainTest("a load while agy runs changes nothing", async () => {
  await twoSlots()
  m.running("agy", 4242)
  expect(await m.run("agy", "load", "work")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Antigravity is running and would keep or overwrite its login: quit it first, or --force loads anyway\n" })
  expect(agy.unified).toBe(unifiedLogin("home"))
  expect(agy.backups("unified.txt")).toEqual([])
})

keychainTest("a load keeps what agy renewed while the outgoing login was live", async () => {
  await twoSlots()
  const renewed = unifiedLogin("home", { access: "fake-agy-own", refresh: "fake-refresh-home-2" })
  agy.unified = renewed
  expect(await m.run("agy", "load", "work")).toMatchObject({ code: 0, err: '[kyora-switch] synced agy "home" from the live login before switching away\n' })
  expect(stored("home")).toBe(renewed)
  expect((await m.run("agy", "load", "home")).code).toBe(0)
  expect(agy.unified).toBe(renewed)
})

keychainTest("a login agy refuses is rolled back, its session marker included", async () => {
  await twoSlots()
  agy.unified = unifiedLogin("revoked")
  expect((await m.run("agy", "save", "revoked")).code).toBe(0)
  agy.unified = unifiedLogin("home")
  expect(await m.run("agy", "load", "revoked")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] agy does not accept the login in this slot: sign in to that account in agy and save it again; the previous login is back in place\n" })
  expect(agy.unified).toBe(unifiedLogin("home"))
  expect(m.mode(agy.marker)).toBe(0o600)
  expect((await m.run("agy", "list")).out).toBe("home     home@example.test  (active)\nrevoked  revoked@example.test\nwork     work@example.test\n")
})

keychainTest("a load that leaves agy on another account is rolled back, keeping a renewal agy made meanwhile", async () => {
  await twoSlots()
  Object.assign(m.env, { FAKE_AGY_ACCOUNT: "other@example.test", FAKE_AGY_RENEW: "work" })
  const failed = await m.run("agy", "load", "work")
  expect(failed.code).toBe(2)
  expect(failed.err).toStartWith(`[kyora-switch] agy is signed in to another account after the load, so it may keep its login outside the keychain; the previous login is back in place; the login agy wrote meanwhile is in ${m.slot("backups", "agy")}/`)
  expect(agy.unified).toBe(unifiedLogin("home"))
  expect(agy.backups("unified.txt")).toEqual([unifiedLogin("home"), RENEWED_WORK])
  expect(stored("work")).toBe(unifiedLogin("work"))
})

keychainTest("clear syncs and backs up the login, and a failed load from a signed-out agy leaves it signed out", async () => {
  await twoSlots()
  const rotated = unifiedLogin("home", { refresh: "fake-refresh-home-2" })
  agy.unified = rotated
  expect(await m.run("agy", "clear")).toMatchObject({ code: 0, out: "agy signed out locally: home@example.test\n  the account keeps its session, so a saved slot still loads; run `agy` and sign in for another one\n" })
  expect(agy.unified).toBeUndefined()
  expect(stored("home")).toBe(rotated)
  expect(agy.backups("unified.txt")).toEqual([rotated])

  m.env.FAKE_AGY_ACCOUNT = "other@example.test"
  expect((await m.run("agy", "load", "work")).code).toBe(2)
  expect(agy.unified).toBeUndefined()
  m.env.FAKE_AGY_ACCOUNT = undefined
  expect((await m.run("agy", "load", "work")).code).toBe(0)
  expect(agy.unified).toBe(unifiedLogin("work"))
})

keychainTest("a load is refused before any write once agy has left its unified session", async () => {
  await twoSlots()
  rmSync(agy.marker)
  expect(await m.run("agy", "load", "work")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] agy is not using a unified login now: sign in through agy once, then load this slot\n" })
  expect(agy.unified).toBe(unifiedLogin("home"))
  expect(agy.backups("unified.txt")).toEqual([])
})

keychainTest("kyora-switch never renews a login agy shares, live or stored", async () => {
  await save("work", unifiedLogin("work", { expiry: EXPIRED }))
  await save("home", unifiedLogin("home", { expiry: EXPIRED }))
  Object.assign(m.env, { KYORA_AGY_TOKEN_URL: vendor.url, KYORA_AGY_USAGE_URL: vendor.url })
  expect(await usage()).toMatchObject([{ slot: "home", live: true, quota: QUOTA, renewal: "Antigravity renews it when it next runs" }, { slot: "work", live: false, quota: null }])
  expect((await m.run("agy", "refresh")).err).toBe('[kyora-switch] agy "work": Antigravity renews this login itself; load the slot to renew it\n')
  expect(vendor.seen).toEqual([])
  expect([agy.unified, stored("work")]).toEqual([unifiedLogin("home", { expiry: EXPIRED }), unifiedLogin("work", { expiry: EXPIRED })])
})

keychainTest("a unified slot, an older slot and a reference never replace each other by a sync, even for one account", async () => {
  rmSync(agy.marker)
  agy.live = login("work")
  await m.run("agy", "save", "old")
  agy.startUnifiedSession()
  agy.unified = "unknown encoding"
  m.env.FAKE_AGY_STATUS = "Signed in as work@example.test."
  expect((await m.run("agy", "save", "ref")).err).toBe(REFERENCE_NOTE)
  agy.unified = unifiedLogin("work")
  expect((await m.run("agy", "sync")).out).toBe("agy      work@example.test is in no slot; save it first\n")
  expect((await m.run("agy", "usage")).out).toContain(`same account as the live login; \`${PROGRAM} agy save ref\` stores it\n`)
  expect(agy.files("ref")).toEqual(["slot.json"])
  expect(agy.files("old")).toEqual(["keychain.txt", "slot.json"])
  const refused = (name: string) => ({ code: 2, err: `[kyora-switch] "${name}" uses a different Antigravity login format. Save under a new slot name to keep both.\n` })
  expect(await m.run("agy", "save", "old")).toMatchObject(refused("old"))
  expect((await m.run("agy", "save", "ref")).code).toBe(0)
  expect(stored("ref")).toBe(unifiedLogin("work"))
  agy.unified = "unknown encoding"
  expect(await m.run("agy", "save", "ref")).toMatchObject(refused("ref"))
  expect(stored("ref")).toBe(unifiedLogin("work"))
})

keychainTest("a login agy holds in a form that could not be put back is never replaced", async () => {
  await twoSlots()
  m.env.FAKE_AGY_STATUS = "Signed in as home@example.test."
  for (const held of ["unknown-encoding", unifiedLogin("big", { padding: "x".repeat(4096) })]) {
    agy.unified = held
    const refused = await m.run("agy", "load", "work", "--force")
    expect(refused).toMatchObject({ code: 2, out: "" })
    expect(refused.err).toEndWith("[kyora-switch] the login agy holds now is in a form kyora-switch cannot back up, so it was left alone: to change accounts, sign in through agy\n")
    expect((await m.run("agy", "clear")).err).toBe("[kyora-switch] Antigravity shares this login across apps. Manage sign-out in agy.\n")
    expect(agy.unified).toBe(held)
  }
})

keychainTest("a token agy rotated stays live when a failed load cannot back it up", async () => {
  await save("work")
  await m.run("agy", "clear")
  rmSync(m.slot("backups"), { recursive: true })
  m.write(m.slot("backups"), "in the way")
  Object.assign(m.env, { FAKE_AGY_ACCOUNT: "other@example.test", FAKE_AGY_RENEW: "work" })
  const failed = await m.run("agy", "load", "work")
  expect(failed.code).toBe(2)
  expect(failed.err).toMatch(/^\[kyora-switch\] agy is signed in to another account after the load, so it may keep its login outside the keychain; agy wrote a new login meanwhile that could not be backed up \(.+\), so it was left live\n$/)
  expect(agy.unified).toBe(RENEWED_WORK)
  expect(stored("work")).toBe(unifiedLogin("work"))
})

keychainTest("a token agy rotates while confirming a load goes into the loaded slot, even with two slots of one account", async () => {
  await twoSlots()
  const second = unifiedLogin("work", { refresh: "fake-refresh-work-1" })
  await save("work-b", second)
  agy.unified = unifiedLogin("home")
  m.env.FAKE_AGY_RENEW = "work"
  expect((await m.run("agy", "load", "work")).code).toBe(0)
  expect([agy.unified, stored("work"), stored("work-b")]).toEqual([RENEWED_WORK, RENEWED_WORK, second])
})

keychainTest("a token agy rotates while usage is read goes into the slot that was live, what it held into the sync backups", async () => {
  await twoSlots()
  const second = unifiedLogin("work", { refresh: "fake-refresh-work-1" })
  await save("work-b", second)
  m.env.FAKE_AGY_RENEW = "work"
  expect((await m.run("agy", "usage")).out).toContain("25% left   Models weekly 40% used · Models 5h 75% used\n")
  expect([agy.unified, stored("work-b"), stored("work")]).toEqual([RENEWED_WORK, RENEWED_WORK, unifiedLogin("work")])
  expect(agy.backups("unified.txt", "sync-backups").at(-1)).toBe(second)
})

keychainTest("a rotation is kept even when agy's answer about the account is unusable", async () => {
  await twoSlots()
  await save("work-b", unifiedLogin("work", { refresh: "fake-refresh-work-1" }))
  Object.assign(m.env, { FAKE_AGY_RENEW: "work", FAKE_AGY_ACCOUNT: "not an email" })
  expect((await m.run("agy", "usage")).out).toContain("could not confirm the account with `agy login --status`\n")
  expect([agy.unified, stored("work-b")]).toEqual([RENEWED_WORK, RENEWED_WORK])
})

keychainTest("a login another app writes during a load is backed up, never put in the loaded slot", async () => {
  await twoSlots()
  m.env.FAKE_AGY_WRITES = unifiedLogin("other")
  m.env.FAKE_AGY_ACCOUNT = "work@example.test"
  const failed = await m.run("agy", "load", "work")
  expect(failed.code).toBe(2)
  expect(failed.err).toStartWith(`[kyora-switch] the Antigravity login changed while it was being loaded; the previous login is back in place; the login agy wrote meanwhile is in ${m.slot("backups", "agy")}/`)
  expect(stored("work")).toBe(unifiedLogin("work"))
  expect(agy.unified).toBe(unifiedLogin("home"))
  expect(agy.backups("unified.txt")).toEqual([unifiedLogin("home"), unifiedLogin("other")])
})

keychainTest("clear is refused while agy runs", async () => {
  await twoSlots()
  m.running("agy", 4242)
  expect(await m.run("agy", "clear")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Antigravity is running and would write its login back: quit it first, or --force signs out anyway\n" })
  expect(agy.unified).toBe(unifiedLogin("home"))
})

keychainTest("clear leaves a login another app wrote after the backup", async () => {
  await save("work")
  m.write("other.json", { "gemini/antigravity-unified": unifiedLogin("home") })
  const security = m.read(m.at("bin", "security")).split("\n").slice(1).join("\n")
  m.tool("security", `if [ -e "${m.slot("backups", "agy")}" ] && [ -e "${m.at("other.json")}" ]; then /bin/mv "${m.at("other.json")}" "${m.at("keychain.json")}"; fi\n${security}`)
  expect(await m.run("agy", "clear")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] the Antigravity login changed meanwhile, so it was left as it is: try again\n" })
  expect(m.exists("other.json")).toBe(false)
  expect(agy.unified).toBe(unifiedLogin("home"))
  expect(agy.backups("unified.txt")).toEqual([unifiedLogin("work")])
})

keychainTest("an older slot is not renewed while agy uses a unified login", async () => {
  rmSync(agy.marker)
  agy.live = login("old", { expiry: EXPIRED })
  await m.run("agy", "save", "old")
  agy.startUnifiedSession()
  agy.unified = unifiedLogin("old", { padding: "x".repeat(4096) })
  m.env.KYORA_AGY_TOKEN_URL = vendor.url
  expect((await m.run("agy", "refresh")).err).toBe('[kyora-switch] agy "old": login not renewed: agy uses a unified login now, so a login of the older form is left as it is\n')
  expect(vendor.seen).toEqual([])
  expect(agy.stored("old", "keychain.txt")).toBe(login("old", { expiry: EXPIRED }))
})

keychainTest("an older slot sharing a unified slot's refresh token is never renewed", async () => {
  rmSync(agy.marker)
  agy.live = login("work", { expiry: EXPIRED })
  await m.run("agy", "save", "old")
  agy.startUnifiedSession()
  await twoSlots()
  m.env.KYORA_AGY_TOKEN_URL = vendor.url
  expect((await m.run("agy", "refresh")).err).toBe('[kyora-switch] agy "old": login not renewed: "work" holds the same token in Antigravity\'s other login form\n')
  expect(vendor.seen).toEqual([])
  expect(stored("work")).toBe(unifiedLogin("work"))
})

keychainTest("a reference load and the live quota follow the account agy reports, not the one in the keychain", async () => {
  m.env.FAKE_AGY_STATUS = "Signed in as work@example.test."
  await save("ref", "unknown-encoding")
  m.env.FAKE_AGY_STATUS = undefined
  agy.unified = unifiedLogin("work")
  m.env.FAKE_AGY_ACCOUNT = "other@example.test"
  expect((await m.run("agy", "load", "ref")).err).toBe(`[kyora-switch] "ref" is an Antigravity account reference. Sign in to that account in agy, then run \`${PROGRAM} agy load ref\` again.\n`)
  expect((await m.run("agy", "usage")).out).toContain("Antigravity account changed while reading quota\n")
})

keychainTest("a login that names no account is named by agy", async () => {
  agy.unified = unifiedLogin("work", { email: null })
  expect((await m.run("agy", "save", "work")).out).toStartWith('saved agy "work": work@example.test\n')
  expect(stored("work")).toBe(unifiedLogin("work", { email: null }))
})
