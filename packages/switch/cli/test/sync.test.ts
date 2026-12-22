import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { cloudOwned, codexAuth, codexTokens, fingerprint, logIntoCodex, putCodexSlot } from "./support/login"
import { useMachine } from "./support/machine"

const m = useMachine()

const sync = () => m.run("codex", "sync")
const backups = () => (m.exists(m.slot("sync-backups", "codex")) ? readdirSync(m.slot("sync-backups", "codex")).sort() : [])

test("a slot holding the live account picks up the CLI's newer token; other accounts' slots are never touched", async () => {
  putCodexSlot(m, "work", "me@work.dev", "RT", { access: "stale" })
  putCodexSlot(m, "private", "me@home.dev", "HOME")
  logIntoCodex(m, "me@work.dev", "RT", "fresh")
  const other = m.read(m.slot("codex", "private", "auth.json"))
  expect(await sync()).toMatchObject({ code: 0, out: 'codex    synced "work": me@work.dev · pro\n', err: "" })
  expect(m.read(m.slot("codex", "work", "auth.json"))).toBe(codexAuth("me@work.dev", "RT", "fresh"))
  expect(m.json(m.slot("codex", "work", "slot.json"))).toMatchObject({ createdAt: 1, live: fingerprint("RT") })
  expect(m.read(m.slot("codex", "private", "auth.json"))).toBe(other)
  expect(backups()).toEqual([])
})

test("status, list and usage sync the live login too", async () => {
  for (const [index, args] of [["status"], ["codex", "list"], ["codex", "usage"]].entries()) {
    putCodexSlot(m, "work", "me@work.dev", "RT", { access: "stale" })
    logIntoCodex(m, "me@work.dev", "RT", `fresh-${index}`)
    expect((await m.run(...args)).code).toBe(0)
    expect(codexTokens(m, "work").access_token).toBe(`fresh-${index}`)
  }
})

test("an already-current slot keeps its files and timestamps", async () => {
  putCodexSlot(m, "work", "me@work.dev", "RT")
  logIntoCodex(m, "me@work.dev", "RT")
  expect(await sync()).toMatchObject({ code: 0, out: "codex    already current: me@work.dev · pro\n", err: "" })
  expect(m.json(m.slot("codex", "work", "slot.json")).updatedAt).toBe(1)
})

test("nothing is written when the live account is in no slot, or nothing is logged in", async () => {
  putCodexSlot(m, "work", "me@work.dev", "RT")
  expect(await sync()).toMatchObject({ code: 0, out: "codex    not logged in: nothing to sync\n", err: "" })
  logIntoCodex(m, "stranger@x.dev", "OTHER")
  expect(await sync()).toMatchObject({ code: 0, out: "codex    stranger@x.dev · pro is in no slot; save it first\n", err: "" })
  expect(m.read(m.slot("codex", "work", "auth.json"))).toBe(codexAuth("me@work.dev", "RT"))
})

// ── slots kyora cloud's broker owns (`kyora session creds sync` marks them in slot.json) ──

test("a slot kyora cloud owns is never synced into by email, even when it sorts first", async () => {
  putCodexSlot(m, "cloud-work", "me@work.dev", "CLOUD", { meta: cloudOwned("CLOUD") })
  putCodexSlot(m, "work", "me@work.dev", "LIVE")
  // the CLI refreshed since: a new refresh token, so only the email still matches
  logIntoCodex(m, "me@work.dev", "LIVE-2")
  expect((await sync()).out).toBe('codex    synced "work": me@work.dev · pro\n')
  expect(codexTokens(m, "cloud-work").refresh_token).toBe("CLOUD")
  expect(codexTokens(m, "work").refresh_token).toBe("LIVE-2")
  expect(m.json(m.slot("codex", "cloud-work", "slot.json"))).toMatchObject(cloudOwned("CLOUD"))
})

test("the live login being the broker's own grant is skipped and said so, never written", async () => {
  putCodexSlot(m, "cloud-work", "me@work.dev", "CLOUD", { access: "old-access", meta: cloudOwned("CLOUD") })
  logIntoCodex(m, "me@work.dev", "CLOUD", "new-access")
  expect(await sync()).toMatchObject({
    code: 0,
    out: 'codex    skipped "cloud-work": in use by kyora cloud; `kyora session creds return --slot cloud-work` takes it back\n',
    err: "[kyora-switch] Codex uses the same login locally and may be signed out\n",
  })
  expect(codexTokens(m, "cloud-work").access_token).toBe("old-access")
})

test("the marker's own fingerprint names the grant even when the slot's files moved on", async () => {
  putCodexSlot(m, "cloud-work", "me@work.dev", "CHANGED-HERE", { meta: cloudOwned("UPLOADED") })
  logIntoCodex(m, "me@work.dev", "UPLOADED")
  expect((await sync()).out).toStartWith('codex    skipped "cloud-work": in use by kyora cloud')
  expect(codexTokens(m, "cloud-work").refresh_token).toBe("CHANGED-HERE")
})

test("by grant first: two logins of one account each keep to their own slot", async () => {
  putCodexSlot(m, "work", "me@work.dev", "A")
  putCodexSlot(m, "work2", "me@work.dev", "B")
  logIntoCodex(m, "me@work.dev", "B", "B-newer-access")
  expect((await sync()).out).toBe('codex    synced "work2": me@work.dev · pro\n')
  expect(codexTokens(m, "work").refresh_token).toBe("A")
  expect(codexTokens(m, "work2").access_token).toBe("B-newer-access")
})

test("a live login whose only same-email slot is kyora cloud's is in no slot", async () => {
  putCodexSlot(m, "cloud-work", "me@work.dev", "CLOUD", { meta: cloudOwned("CLOUD") })
  logIntoCodex(m, "me@work.dev", "OTHER")
  expect(await sync()).toMatchObject({ code: 0, out: "codex    me@work.dev · pro is in no slot; save it first\n", err: "" })
  expect(codexTokens(m, "cloud-work").refresh_token).toBe("CLOUD")
})

// ── what a sync replaces ──

test("a sync that overwrites another grant backs it up, apart from load's backups and with its own cap", async () => {
  putCodexSlot(m, "home", "me@home.dev", "HOME")
  logIntoCodex(m, "stranger@x.dev", "ONLY-COPY")
  // load replaced a login that was in no slot: this backup is its only copy
  expect((await m.run("codex", "load", "home")).code).toBe(0)
  const [only] = readdirSync(m.slot("backups", "codex"))

  putCodexSlot(m, "work", "me@work.dev", "RT-1", { meta: { live: fingerprint("SOMETHING-ELSE") } })
  // a fresh login of the same email: the slot's own grant is kept, in the sync backups
  logIntoCodex(m, "me@work.dev", "RT-TEAM")
  expect((await sync()).out).toBe('codex    synced "work": me@work.dev · pro\n')
  expect(backups()).toHaveLength(1)
  expect(m.read(m.slot("sync-backups", "codex", backups()[0]!, "auth.json"))).toBe(codexAuth("me@work.dev", "RT-1"))
  expect(m.json(m.slot("sync-backups", "codex", backups()[0]!, "slot.json"))).toEqual({ account: "me@work.dev", plan: "pro" })

  for (let i = 0; i < 12; i++) m.write(m.slot("sync-backups", "codex", `2020-01-01T00-00-${String(i).padStart(2, "0")}-000Z`, "auth.json"), `${i}`)
  putCodexSlot(m, "work", "me@work.dev", "RT-2")
  logIntoCodex(m, "me@work.dev", "RT-3")
  await sync()
  expect(backups()).toHaveLength(10)
  expect(m.read(m.slot("sync-backups", "codex", backups()[9]!, "auth.json"))).toBe(codexAuth("me@work.dev", "RT-2"))
  expect(m.read(m.slot("backups", "codex", only!, "auth.json"))).toBe(codexAuth("stranger@x.dev", "ONLY-COPY"))
})

test("a new access token syncs without a backup; a new refresh token keeps the one it replaced", async () => {
  logIntoCodex(m, "me@work.dev", "RT-1")
  expect((await m.run("codex", "save", "work")).code).toBe(0)
  logIntoCodex(m, "me@work.dev", "RT-1", "newer-access")
  expect((await sync()).out).toBe('codex    synced "work": me@work.dev · pro\n')
  expect(codexTokens(m, "work").access_token).toBe("newer-access")
  expect(backups()).toEqual([])

  // a rotation can't be told from a fresh login of the same email
  const held: string[] = []
  for (const [before, refresh] of [["RT-1", "RT-2"], ["RT-2", "RT-3"]] as const) {
    logIntoCodex(m, "me@work.dev", refresh)
    expect((await sync()).out).toBe('codex    synced "work": me@work.dev · pro\n')
    expect(codexTokens(m, "work").refresh_token).toBe(refresh)
    const [added] = backups().filter((name) => !held.includes(name))
    expect(m.json(m.slot("sync-backups", "codex", added!, "auth.json")).tokens.refresh_token).toBe(before)
    held.push(added!)
  }
  expect(backups()).toHaveLength(2)
})
