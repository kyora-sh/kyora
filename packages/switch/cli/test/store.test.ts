import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, readdirSync } from "node:fs"
import { PROGRAM } from "./support/command"
import { holdFlock, holdSlots } from "./support/flock"
import { cloudOwned, codexAuth, codexLive, codexTokens, fingerprint, logIntoCodex, putCodexSlot } from "./support/login"
import { useMachine } from "./support/machine"

const m = useMachine()

/** what a change leaves beside the slots: the file it held flock(2) on, which Windows does not have */
const LOCK_FILE = process.platform === "win32" ? [] : [".switch.lock"]

const listed = async (provider = "codex") => JSON.parse((await m.run(provider, "list", "--json")).out) as Record<string, unknown>[]

test("slots live under KYORA_SWITCH_DIR, else ~/.kyora/switch", async () => {
  expect((await m.runWith({ KYORA_SWITCH_DIR: m.at("elsewhere") }, "doctor")).out.split("\n")[0]).toBe(`slots: ${m.at("elsewhere")}`)
  expect((await m.runWith({ KYORA_SWITCH_DIR: undefined }, "doctor")).out.split("\n")[0]).toBe(`slots: ${m.at("home", ".kyora", "switch")}`)
})

test("slot names are restricted to safe path segments", async () => {
  logIntoCodex(m, "me@work.dev", "RT")
  for (const name of ["../escape", "a/b", "", ".hidden"]) {
    for (const args of [["save", name], ["load", name], ["rm", name, "--yes"]]) {
      const refused = await m.run("codex", ...args)
      expect(refused.code).toBe(2)
      expect(refused.err).toContain("invalid slot name")
      expect(refused.out).toBe("")
    }
  }
  expect((await m.run("codex", "save", "work-2.b_c")).code).toBe(0)
})

test("a save writes the login and its slot.json, private to the user, and says where", async () => {
  const auth = codexAuth("me@work.dev", "RT")
  m.write(codexLive(m), auth)
  const before = Date.now()
  expect(await m.run("codex", "save", "work")).toEqual({ code: 0, out: `saved codex "work": me@work.dev · pro\n  ${m.slot("codex", "work")}\n`, err: "", all: expect.any(String) })

  expect(m.read(m.slot("codex", "work", "auth.json"))).toBe(auth)
  const at = m.json(m.slot("codex", "work", "slot.json")).createdAt as number
  expect(at).toBeGreaterThanOrEqual(before)
  const meta = { name: "work", provider: "codex", identity: { account: "me@work.dev", plan: "pro" }, createdAt: at, updatedAt: at, live: fingerprint("RT") }
  expect(m.read(m.slot("codex", "work", "slot.json"))).toBe(`${JSON.stringify(meta, null, 2)}\n`)
  expect([m.mode(m.slot("codex", "work")), m.mode(m.slot("codex", "work", "auth.json")), m.mode(m.slot("codex", "work", "slot.json"))]).toEqual([0o700, 0o600, 0o600])
  expect(await listed()).toEqual([meta])
})

test("slots are namespaced per provider, so the same name holds two accounts", async () => {
  putCodexSlot(m, "work", "codex@work.dev", "RT")
  m.putSlot("claude", "work", { account: "claude@work.dev" }, { "credentials.json": "{}" })
  expect(await listed("codex")).toMatchObject([{ name: "work", provider: "codex", identity: { account: "codex@work.dev" } }])
  expect(await listed("claude")).toMatchObject([{ name: "work", provider: "claude", identity: { account: "claude@work.dev" } }])
})

test("a re-save keeps createdAt and drops files the login no longer has", async () => {
  putCodexSlot(m, "work", "me@work.dev", "OLD")
  m.write(m.slot("codex", "work", "stale.json"), "{}")
  logIntoCodex(m, "me@work.dev", "NEW")
  expect((await m.run("codex", "save", "work")).code).toBe(0)
  expect(readdirSync(m.slot("codex", "work")).sort()).toEqual(["auth.json", "slot.json"])
  expect(codexTokens(m, "work").refresh_token).toBe("NEW")
  const slot = m.json(m.slot("codex", "work", "slot.json"))
  expect(slot.createdAt).toBe(1)
  expect(slot.updatedAt).toBeGreaterThan(1)
})

test("a long slot name saves twice and leaves nothing beside it", async () => {
  const name = "n".repeat(218)
  for (const refresh of ["ONE", "TWO"]) {
    logIntoCodex(m, "me@work.dev", refresh)
    expect((await m.run("codex", "save", name)).code).toBe(0)
    expect(codexTokens(m, name).refresh_token).toBe(refresh)
  }
  expect(readdirSync(m.slot("codex")).sort()).toEqual([...LOCK_FILE, name])
})

test.skipIf(process.getuid?.() === 0)("a save into a slot that cannot be written fails, leaving it as it was and nothing beside it", async () => {
  putCodexSlot(m, "work", "me@work.dev", "OLD")
  logIntoCodex(m, "me@work.dev", "NEW")
  chmodSync(m.slot("codex", "work"), 0o500)
  try {
    const failed = await m.run("codex", "save", "work")
    expect(failed.code).toBe(2)
    expect(failed.out).toBe("")
    expect(codexTokens(m, "work").refresh_token).toBe("OLD")
    expect(readdirSync(m.slot("codex")).sort()).toEqual([".switch.lock", "work"])
  } finally {
    chmodSync(m.slot("codex", "work"), 0o700)
  }
})

test("list is sorted, and says how to make the first slot when there is none", async () => {
  putCodexSlot(m, "work", "me@work.dev", "A")
  putCodexSlot(m, "private", "me@home.dev", "B")
  expect((await m.run("codex", "list")).out).toBe("private  me@home.dev · pro\nwork     me@work.dev · pro\n")
  expect((await listed()).map((slot) => slot.name)).toEqual(["private", "work"])
  expect((await m.run("claude", "list")).out).toBe(`no claude slots yet: run \`${PROGRAM} claude save <slot>\` while logged in\n`)
  expect(await listed("claude")).toEqual([])
})

test("an unknown slot is refused by name", async () => {
  for (const args of [["load", "nope"], ["rm", "nope", "--yes"], ["rename", "nope", "other"]]) {
    expect(await m.run("codex", ...args)).toEqual({ code: 2, out: "", err: '[kyora-switch] no codex slot "nope"\n', all: expect.any(String) })
  }
})

test("rename and rm move and delete the whole slot", async () => {
  putCodexSlot(m, "work", "me@work.dev", "A")
  putCodexSlot(m, "taken", "me@home.dev", "B")
  expect(await m.run("codex", "rename", "work", "taken")).toMatchObject({ code: 2, err: '[kyora-switch] codex slot "taken" already exists\n' })
  expect(await m.run("codex", "rename", "work", "day-job")).toMatchObject({ code: 0, out: 'renamed codex "work" to "day-job"\n', err: "" })
  expect(m.read(m.slot("codex", "day-job", "slot.json"))).toBe(`${JSON.stringify({ name: "day-job", provider: "codex", identity: { account: "me@work.dev", plan: "pro" }, createdAt: 1, updatedAt: 1 }, null, 2)}\n`)
  expect(m.exists(m.slot("codex", "work"))).toBe(false)

  expect(await m.run("codex", "rm", "day-job")).toMatchObject({ code: 2, err: '[kyora-switch] refusing to delete codex "day-job" without --yes\n' })
  expect(await m.run("codex", "rm", "day-job", "--yes")).toMatchObject({ code: 0, out: 'deleted codex "day-job"\n', err: "" })
  expect((await listed()).map((slot) => slot.name)).toEqual(["taken"])
})

test("a load backs the outgoing login up under the provider, and keeps the ten newest", async () => {
  putCodexSlot(m, "work", "me@work.dev", "SLOT")
  const outgoing = codexAuth("stranger@x.dev", "OUTGOING")
  m.write(codexLive(m), outgoing)
  for (let i = 0; i < 12; i++) m.write(m.slot("backups", "codex", `2020-01-01T00-00-${String(i).padStart(2, "0")}-000Z`, "auth.json"), `${i}`)
  const loaded = await m.run("codex", "load", "work")
  expect(loaded).toMatchObject({ code: 0, out: 'codex → "work": me@work.dev · pro\n' })
  expect(codexTokens(m, "work").refresh_token).toBe("SLOT")
  expect(m.read(codexLive(m))).toBe(codexAuth("me@work.dev", "SLOT"))
  expect(m.mode(codexLive(m))).toBe(0o600)

  const backups = readdirSync(m.slot("backups", "codex")).sort()
  expect(backups).toHaveLength(10)
  expect(backups[0]).toBe("2020-01-01T00-00-03-000Z")
  expect(backups[9]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/)
  const kept = m.slot("backups", "codex", backups[9]!)
  expect(m.read(`${kept}/auth.json`)).toBe(outgoing)
  expect(m.read(`${kept}/slot.json`)).toBe(`${JSON.stringify({ account: "stranger@x.dev", plan: "pro" }, null, 2)}\n`)
  expect(m.mode(`${kept}/auth.json`)).toBe(0o600)
  expect(loaded.err).toBe(`[kyora-switch] the login you just replaced (stranger@x.dev · pro) was in no slot; it is in ${kept}\n`)
})

test("kyora session's marker is read as an object or as true, and anything falsy is no marker", async () => {
  const marker = { at: 5, by: "kyora session creds sync", fingerprint: "a".repeat(24) }
  putCodexSlot(m, "falsy", "a@x", "A", { meta: { cloudOwned: null } })
  putCodexSlot(m, "object", "b@x", "B", { meta: { cloudOwned: marker } })
  putCodexSlot(m, "true", "c@x", "C", { meta: { cloudOwned: true } })
  const [falsy, object, yes] = await listed()
  expect("cloudOwned" in falsy!).toBe(false)
  expect(object!.cloudOwned).toEqual(marker)
  expect(yes!.cloudOwned).toBe(true)
  expect((await m.run("codex", "list")).out).toBe("falsy    a@x · pro\nobject   b@x · pro  (kyora cloud)\ntrue     c@x · pro  (kyora cloud)\n")
})

test("a re-save and a rename keep the marker and any field another tool put in slot.json", async () => {
  putCodexSlot(m, "work", "me@work.dev", "RT", { meta: { ...cloudOwned("RT"), note: "kept" } })
  logIntoCodex(m, "me@work.dev", "RT", "newer-access")
  expect((await m.run("codex", "save", "work", "--force")).code).toBe(0)
  expect(m.json(m.slot("codex", "work", "slot.json"))).toMatchObject({ name: "work", createdAt: 1, ...cloudOwned("RT"), note: "kept" })
  expect(codexTokens(m, "work").access_token).toBe("newer-access")

  putCodexSlot(m, "mine", "me@home.dev", "OTHER", { meta: { note: "kept too" } })
  expect((await m.run("codex", "rename", "mine", "day-job")).code).toBe(0)
  expect(m.json(m.slot("codex", "day-job", "slot.json"))).toMatchObject({ name: "day-job", note: "kept too" })
})

// ── the slot lock: a directory naming its holder, then a flock on the file grok and older versions take ──

const waiter = async () => {
  while (!readdirSync(m.slot("codex")).some((name) => name.startsWith(".switch.lock.d-"))) await Bun.sleep(5)
  await Bun.sleep(100)
}

test("a change leaves only the lock file behind, stamped with its pid and time", async () => {
  logIntoCodex(m, "me@work.dev", "RT")
  const run = m.spawn(["codex", "save", "work"])
  expect((await run.done).code).toBe(0)
  expect(readdirSync(m.slot("codex")).sort()).toEqual([".switch.lock", "work"])
  const [pid, seconds] = m.read(m.slot("codex", ".switch.lock")).split(":")
  expect(Number(pid)).toBe(run.proc.pid)
  expect(Math.abs(Number(seconds) - Date.now() / 1000)).toBeLessThan(30)
})

test("a change waits for the one holding the lock; other providers do not", async () => {
  logIntoCodex(m, "me@work.dev", "RT")
  const release = holdSlots(m, "codex")
  const waiting = m.spawn(["codex", "save", "work"])
  m.putSlot("claude", "old", { account: "claude@work.dev" })
  expect((await m.run("claude", "rm", "old", "--yes")).code).toBe(0)
  // a waiter shows as its own lock directory, ready to be renamed into place
  await waiter()
  expect(waiting.proc.exitCode).toBeNull()
  expect(m.exists(m.slot("codex", "work"))).toBe(false)
  release()
  expect((await waiting.done).code).toBe(0)
  expect(m.exists(m.slot("codex", "work", "auth.json"))).toBe(true)
})

test("a lock whose holder is gone is taken over", async () => {
  const gone = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" })
  await gone.exited
  logIntoCodex(m, "me@work.dev", "RT")
  holdSlots(m, "codex", gone.pid)
  expect((await m.run("codex", "save", "work")).code).toBe(0)
  expect(readdirSync(m.slot("codex")).sort()).toEqual([...LOCK_FILE, "work"])
})

test("reading gives up on a held lock after two seconds and shows the slots unsynced", async () => {
  putCodexSlot(m, "work", "me@work.dev", "OLD")
  logIntoCodex(m, "me@work.dev", "NEW")
  const releaseDirectory = holdSlots(m, "codex")
  const started = Date.now()
  const byDirectory = await m.run("codex", "list")
  expect(Date.now() - started).toBeGreaterThanOrEqual(1_900)
  expect(byDirectory).toMatchObject({ code: 0, out: "work     me@work.dev · pro  (active)\n" })
  releaseDirectory()
  mkdirSync(m.slot("codex"), { recursive: true })
  const release = holdFlock(m.slot("codex", ".switch.lock"))
  const again = Date.now()
  const byFlock = await m.run("codex", "list")
  expect(Date.now() - again).toBeGreaterThanOrEqual(1_900)
  expect(byFlock).toMatchObject({ code: 0, out: byDirectory.out })
  expect(codexTokens(m, "work").refresh_token).toBe("OLD")
  release()
  expect((await m.run("codex", "list")).code).toBe(0)
  expect(codexTokens(m, "work").refresh_token).toBe("NEW")
}, 15_000)
