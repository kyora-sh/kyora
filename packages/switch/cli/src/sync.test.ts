import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { museProvider, preferredIdentity } from "./providers/muse"
import { readSnapshot, writeSnapshot } from "./store"
import { findLiveSlot, sameFiles, syncLiveSlot } from "./sync"
import type { Provider, Snapshot } from "./types"

let dir: string
const previous = process.env.KYORA_SWITCH_DIR

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kyora-switch-sync-"))
  process.env.KYORA_SWITCH_DIR = dir
})

afterEach(async () => {
  if (previous === undefined) delete process.env.KYORA_SWITCH_DIR
  else process.env.KYORA_SWITCH_DIR = previous
  await rm(dir, { recursive: true, force: true })
})

function snapshot(account: string, token: string): Snapshot {
  return {
    provider: "codex",
    identity: { account, plan: "pro" },
    files: { "auth.json": JSON.stringify({ tokens: { access_token: token } }) },
    capturedAt: 1,
  }
}

test("sameFiles compares contents regardless of key order", () => {
  const a: Snapshot = { ...snapshot("a", "t"), files: { "x.json": "1", "y.json": "2" } }
  const b: Snapshot = { ...snapshot("a", "t"), files: { "y.json": "2", "x.json": "1" } }
  expect(sameFiles(a, b)).toBe(true)
  expect(sameFiles(a, { ...b, files: { "y.json": "2", "x.json": "9" } })).toBe(false)
  expect(sameFiles(a, { ...b, files: { "x.json": "1" } })).toBe(false)
})

test("an unrecognised muse keychain blob is not filed into an api-key slot with no account", async () => {
  const apiKeySlot: Snapshot = {
    provider: "muse",
    identity: { account: undefined, plan: "api key" },
    files: { "auth.json": `${JSON.stringify({ providers: { meta: { mechanism: "api_key", api_key: "stored-fake-key" } } }, null, 2)}\n` },
    capturedAt: 1,
  }
  await writeSnapshot("keyslot", apiKeySlot)
  const liveFiles = { "keychain.json": "<opaque fake bytes>" }
  const live: Snapshot = { provider: "muse", identity: preferredIdentity(liveFiles), files: liveFiles, capturedAt: 2 }
  const liveProvider: Provider = { ...museProvider, capture: async () => live }
  expect(museProvider.grant!(live)).toBe("<opaque fake bytes>")
  const before = (await readSnapshot("muse", "keyslot"))!.files
  const state = await syncLiveSlot(liveProvider)
  expect(state.synced).toBeNull()
  expect(state.live).toBeNull()
  expect(await findLiveSlot(liveProvider, live, state.slots)).toBeNull()
  expect((await readSnapshot("muse", "keyslot"))!.files).toEqual(before)
})

test("a different stored api key live is not synced into an existing api-key slot", async () => {
  const slot: Snapshot = {
    provider: "muse",
    identity: { account: undefined, plan: "api key" },
    files: { "auth.json": `${JSON.stringify({ providers: { meta: { mechanism: "api_key", api_key: "first-fake-key" } } }, null, 2)}\n` },
    capturedAt: 1,
  }
  await writeSnapshot("keyslot", slot)
  const live: Snapshot = {
    provider: "muse",
    identity: { account: undefined, plan: "api key" },
    files: { "auth.json": `${JSON.stringify({ providers: { meta: { mechanism: "api_key", api_key: "second-fake-key" } } }, null, 2)}\n` },
    capturedAt: 2,
  }
  const liveProvider: Provider = { ...museProvider, capture: async () => live }
  const state = await syncLiveSlot(liveProvider)
  expect(state.synced).toBeNull()
  expect(state.live).toBeNull()
  expect((await readSnapshot("muse", "keyslot"))!.files).toEqual(slot.files)
})

function museLogin(meta: Record<string, unknown>): string {
  return `${JSON.stringify({ providers: { meta: { mechanism: "oauth", ...meta } } }, null, 2)}\n`
}

function museSnapshot(files: Record<string, string>, capturedAt = 1): Snapshot {
  return { provider: "muse", identity: preferredIdentity(files), files, capturedAt }
}

const liveMuse = (live: Snapshot): Provider => ({ ...museProvider, capture: async () => live })

test("a new muse login in an unparseable keychain blob never matches a slot through the stale auth.json", async () => {
  const fileA = museLogin({ access_token: "file-a", refresh_token: "refresh-a", user_email: "a@acme.dev" })
  const blobA = JSON.stringify({ mechanism: "oauth", access_token: "blob-a", refresh_token: "refresh-a", user_email: "a@acme.dev" })
  await writeSnapshot("a", museSnapshot({ "auth.json": fileA, "keychain.json": blobA }))
  const before = (await readSnapshot("muse", "a"))!.files
  const live = museSnapshot({ "auth.json": fileA, "keychain.json": "<opaque fake bytes of login b>" }, 2)
  const state = await syncLiveSlot(liveMuse(live))
  expect(state.live).toBeNull()
  expect(state.synced).toBeNull()
  expect((await readSnapshot("muse", "a"))!.files).toEqual(before)
})

test("a muse slot whose auth.json changes under the same keychain grant is backed up before the sync overwrites it", async () => {
  const blob = JSON.stringify({ mechanism: "oauth", access_token: "blob-a", refresh_token: "refresh-a", user_email: "a@acme.dev" })
  const oldFile = museLogin({ access_token: "OLDER-file", refresh_token: "older-file-refresh", user_email: "a@acme.dev" })
  await writeSnapshot("a", museSnapshot({ "auth.json": oldFile, "keychain.json": blob }))
  const live = museSnapshot({ "auth.json": museLogin({ access_token: "newer-file", refresh_token: "newer-file-refresh", user_email: "a@acme.dev" }), "keychain.json": blob }, 2)
  const state = await syncLiveSlot(liveMuse(live))
  expect(state.synced).toBe("a")
  const backups = await readdir(join(dir, "sync-backups", "muse"))
  expect(backups).toHaveLength(1)
  expect(await readFile(join(dir, "sync-backups", "muse", backups[0]!, "auth.json"), "utf8")).toContain("OLDER-file")
  expect(await syncLiveSlot(liveMuse(live))).toMatchObject({ synced: null, live: { name: "a" } })
  expect(await readdir(join(dir, "sync-backups", "muse"))).toHaveLength(1)
})

test("routine muse token refreshes after a replacement never push the replacement's backup out", async () => {
  const blob = (access: string) => JSON.stringify({ mechanism: "oauth", access_token: access, refresh_token: "keychain-refresh", expires_at: access.length, user_email: "a@acme.dev" })
  const file = (access: string, refresh: string) => museLogin({ access_token: access, refresh_token: refresh, expires_at: access.length, user_email: "a@acme.dev" })
  await writeSnapshot("a", museSnapshot({ "auth.json": file("REPLACED-access", "REPLACED-refresh"), "keychain.json": blob("k0") }))
  await syncLiveSlot(liveMuse(museSnapshot({ "auth.json": file("f0", "file-refresh"), "keychain.json": blob("k0") }, 2)))
  for (let refresh = 1; refresh <= 12; refresh++) {
    const access = `access-${"x".repeat(refresh)}`
    const state = await syncLiveSlot(liveMuse(museSnapshot({ "auth.json": file(access, "file-refresh"), "keychain.json": blob(access) }, 2 + refresh)))
    expect(state.synced).toBe("a")
  }
  const backups = await readdir(join(dir, "sync-backups", "muse"))
  expect(backups).toHaveLength(1)
  expect(await readFile(join(dir, "sync-backups", "muse", backups[0]!, "auth.json"), "utf8")).toContain("REPLACED-refresh")
})

test("a muse login is never filed into a slot by a shared full name", async () => {
  const work = museSnapshot({ "auth.json": museLogin({ access_token: "work", refresh_token: "work-refresh", user_full_name: "Same Name" }) })
  await writeSnapshot("work", work)
  const live = museSnapshot({ "auth.json": museLogin({ access_token: "personal", refresh_token: "personal-refresh", user_full_name: "Same Name" }) }, 2)
  expect(live.identity).toEqual({ account: undefined, name: "Same Name", plan: undefined })
  const state = await syncLiveSlot(liveMuse(live))
  expect(state.live).toBeNull()
  expect(state.synced).toBeNull()
  expect(state.ambiguous).toEqual([])
  expect((await readSnapshot("muse", "work"))!.files).toEqual(work.files)
})

