import { expect } from "bun:test"
import { chmodSync, cpSync } from "node:fs"
import { userInfo } from "node:os"
import { anHourAgo, CLAUDE_KEYCHAIN, claudeConfig, credentials, liveCredentials, putClaudeSlot, slotCredentials, useClaudeVendor } from "./support/claude"
import { PROGRAM } from "./support/command"
import { keychainTest, useMachine } from "./support/machine"

/** Claude Code's login on macOS: a Keychain item it reads first, and a credentials file kyora-switch keeps beside it */

const m = useMachine({ keychain: true })
const claude = useClaudeVendor(m)

const USER = userInfo().username
const at = anHourAgo()
const login = (token: string) => credentials(token, at)
const item = () => m.keychainItem(CLAUDE_KEYCHAIN)
const setItem = (value: string | null) => m.setKeychainItem(CLAUDE_KEYCHAIN, value)
const disk = () => m.read(liveCredentials(m))
const slot = (name: string) => m.read(slotCredentials(m, name))
const asRoot = process.getuid?.() === 0

/** Claude Code logged in as `token` in the Keychain, over a credentials file it no longer updates */
function seed(token: string): void {
  setItem(login(token))
  m.write(liveCredentials(m), login("stale-file"))
  m.write(claudeConfig(m), { oauthAccount: { emailAddress: `${token}@example.test` } })
}

async function save(name: string): Promise<void> {
  expect((await m.run("claude", "save", name)).code).toBe(0)
}

/** what `security` was run with since the last call */
function securityCalls(): { args: string[]; stdin?: string }[] {
  const calls = m.exists("keychain.log") ? m.read("keychain.log").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []
  m.write("keychain.log", "")
  return calls
}

const READ = { args: ["find-generic-password", "-a", USER, "-w", "-s", CLAUDE_KEYCHAIN] }
const write = (value: string) => ({ args: ["-i"], stdin: `add-generic-password -U -a "${USER}" -s "${CLAUDE_KEYCHAIN}" -X ${Buffer.from(value).toString("hex")}\n` })

keychainTest("save and sync use keychain rotations even when the credentials file is stale", async () => {
  seed("work")
  await save("work")
  expect(slot("work")).toBe(login("work"))
  setItem(login("rotated"))
  expect(await m.run("claude", "sync")).toMatchObject({ code: 0, out: 'claude   synced "work": work@example.test\n', err: "" })
  expect(slot("work")).toBe(login("rotated"))
  expect(disk()).toBe(login("stale-file"))
  expect(new Set(securityCalls().map((call) => JSON.stringify(call)))).toEqual(new Set([JSON.stringify(READ)]))
})

keychainTest("load updates both stores, over stdin alone, and protects the credentials file", async () => {
  seed("work")
  await save("work")
  seed("home")
  chmodSync(liveCredentials(m), 0o644)
  securityCalls()
  expect((await m.run("claude", "load", "work")).code).toBe(0)
  expect(item()).toBe(login("work"))
  expect(disk()).toBe(login("work"))
  expect(m.mode(liveCredentials(m))).toBe(0o600)
  // the write, then a read to verify it; no secret in any argument
  const calls = securityCalls()
  expect(calls.slice(calls.findIndex((call) => call.stdin !== undefined))).toEqual([write(login("work")), READ])
  expect(calls.filter((call) => call.stdin === undefined)).toEqual(calls.filter((call) => call.args[0] !== "-i").map(() => READ))
})

keychainTest("loading the active slot keeps the token Claude rotated into the keychain", async () => {
  seed("work")
  await save("work")
  setItem(login("rotated"))
  expect((await m.run("claude", "load", "work")).code).toBe(0)
  expect(item()).toBe(login("rotated"))
  expect(disk()).toBe(login("rotated"))
  expect(slot("work")).toBe(login("rotated"))
})

keychainTest("save falls back to the file when the keychain item is absent or empty", async () => {
  for (const value of [null, ""]) {
    seed("work")
    setItem(value)
    await save("work")
    expect(slot("work")).toBe(login("stale-file"))
  }
})

keychainTest("load accepts a file-backed slot with trailing JSON whitespace, and one that is not ASCII", async () => {
  for (const value of [`${login("work")}\n`, JSON.stringify({ claudeAiOauth: { accessToken: "AT", refreshToken: "RT" }, note: "Zoë" })]) {
    seed("work")
    setItem(null)
    m.write(liveCredentials(m), value)
    await save("work")
    expect((await m.run("claude", "load", "work")).code).toBe(0)
    expect(item()).toBe(value)
    expect(disk()).toBe(value)
  }
  // `security` prints such an item as hex, and the slot gets the text
  await save("copy")
  expect(slot("copy")).toBe(item()!)
})

keychainTest("a locked keychain does not sync stale file credentials into a slot", async () => {
  seed("work")
  await save("work")
  m.env.FAKE_SECURITY_READ_EXIT = "36"
  expect(await m.run("claude", "sync")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] keychain read failed (exit 36)\n" })
  expect(slot("work")).toBe(login("work"))
  expect((await m.run("status")).out).toStartWith("claude   unreadable: keychain read failed (exit 36)\n")
})

keychainTest("load stops on a write the keychain did not take, without retrying through argv, and leaves the file and account alone", async () => {
  seed("work")
  await save("work")
  seed("home")
  const config = m.read(claudeConfig(m))
  for (const [name, value, why] of [["FAKE_SECURITY_DROP_WRITES", "1", "keychain write verification failed"], ["FAKE_SECURITY_WRITE_EXIT", "36", "keychain write failed (exit 36)"]] as const) {
    securityCalls()
    const result = await m.runWith({ [name]: value }, "claude", "load", "work")
    expect(result).toMatchObject({ code: 2, out: "" })
    expect(result.err).toEndWith(`[kyora-switch] ${why}\n`)
    expect(securityCalls().filter((call) => call.args[0] !== "find-generic-password")).toEqual([write(login("work"))])
    expect(item()).toBe(login("home"))
    expect(disk()).toBe(login("stale-file"))
    expect(m.read(claudeConfig(m))).toBe(config)

    // the switch that never happened ends on the login still live, which is in no slot
    const last = (file: string) => JSON.parse(m.read(m.slot(file)).trim().split("\n").at(-1)!)
    const gap = last("switch-history.gaps.jsonl")
    const ended = last("switch-history.jsonl")
    expect(gap).toEqual({ provider: "claude", at: expect.any(Number) })
    expect(ended).toEqual({ provider: "claude", slot: null, at: expect.any(Number), identityKey: null })
    expect(ended.at).toBeGreaterThanOrEqual(gap.at)
  }
})

keychainTest("credentials too long for interactive input leave the active login alone", async () => {
  seed("work")
  // `security -i` cuts a line off at 4096 bytes: the longest blob that fits, and one byte more
  const overhead = write("").stdin.length
  const blob = (hex: number) => {
    const empty = JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "work" } })
    return JSON.stringify({ claudeAiOauth: { accessToken: "x".repeat(Math.floor(hex / 2) - empty.length), refreshToken: "work" } })
  }
  const fits = blob(4096 - overhead)
  const tooLong = blob(4096 - overhead + 2)
  expect(write(fits).stdin.length).toBeLessThanOrEqual(4096)
  expect(write(tooLong).stdin.length).toBeGreaterThan(4096)
  setItem(fits)
  await save("fits")
  setItem(tooLong)
  await save("long")

  seed("home")
  securityCalls()
  const result = await m.run("claude", "load", "long")
  expect(result).toMatchObject({ code: 2, out: "" })
  expect(result.err).toEndWith("[kyora-switch] too large for the keychain's stdin\n")
  expect(result.all).not.toContain("x".repeat(100))
  expect(new Set(securityCalls().map((call) => call.args[0]))).toEqual(new Set(["find-generic-password"]))
  expect(item()).toBe(login("home"))
  expect(disk()).toBe(login("stale-file"))

  expect((await m.run("claude", "load", "fits")).code).toBe(0)
  expect(item()).toBe(fits)
})

keychainTest("clear deletes the keychain item and the file, and an item already gone is no error", async () => {
  seed("work")
  await save("work")
  securityCalls()
  expect(await m.run("claude", "clear")).toMatchObject({ code: 0, err: "" })
  expect(securityCalls().filter((call) => call.args[0] !== "find-generic-password")).toEqual([{ args: ["delete-generic-password", "-a", USER, "-s", CLAUDE_KEYCHAIN] }])
  expect(item()).toBeUndefined()
  expect(m.exists(liveCredentials(m))).toBe(false)
  expect(m.read(claudeConfig(m))).toBe("{}\n")

  m.write(liveCredentials(m), login("work"))
  expect(await m.run("claude", "clear")).toMatchObject({ code: 0, err: "" })
  expect(m.exists(liveCredentials(m))).toBe(false)

  seed("work")
  const failed = await m.runWith({ FAKE_SECURITY_DELETE_EXIT: "36" }, "claude", "clear")
  expect(failed).toMatchObject({ code: 2, out: "", err: "[kyora-switch] keychain delete failed: exit 36\n" })
})

keychainTest("KYORA_SWITCH_NO_KEYCHAIN=1 keeps to the credentials file and never runs security", async () => {
  seed("work")
  const env = { KYORA_SWITCH_NO_KEYCHAIN: "1" }
  expect((await m.runWith(env, "claude", "save", "work")).code).toBe(0)
  expect(slot("work")).toBe(login("stale-file"))
  putClaudeSlot(m, "other", "other@example.test", "slot", at)
  expect((await m.runWith(env, "claude", "load", "other")).code).toBe(0)
  expect(disk()).toBe(login("slot"))
  expect(item()).toBe(login("work"))
  expect((await m.runWith(env, "claude", "clear")).code).toBe(0)
  expect(item()).toBe(login("work"))

  const locations = async (on: Record<string, string>) => (await m.runWith(on, "doctor")).out.split("\n\n")[1]!.split("\n").slice(0, 4)
  expect(await locations(env)).toEqual(["claude: Claude Code", `  ${liveCredentials(m)}`, `  ${claudeConfig(m)}`, "  status:  not logged in: run `claude` and use /login"])
  expect(securityCalls()).toEqual([])
  expect(await locations({})).toEqual(["claude: Claude Code", `  macOS keychain: ${CLAUDE_KEYCHAIN} (${USER})`, `  ${liveCredentials(m)}`, `  ${claudeConfig(m)}`])
})

keychainTest("refresh renews an inactive slot and load writes its rotated token to both stores", async () => {
  claude.valid = new Set(["work"])
  seed("work")
  await save("work")
  seed("home")
  await save("home")
  m.running("claude", 4242)
  expect((await m.run("claude", "refresh")).code).toBe(0)
  expect(claude.spent()).toEqual(["work"])
  const renewed = slot("work")
  expect(renewed).toBe(credentials("work-2", JSON.parse(renewed).claudeAiOauth.expiresAt))
  expect(item()).toBe(login("home"))
  expect((await m.run("claude", "load", "work")).code).toBe(0)
  expect(item()).toBe(renewed)
  expect(disk()).toBe(renewed)
})

keychainTest("refresh renews an idle Claude Code's expired live login into the keychain and the file", async () => {
  claude.valid = new Set(["home"])
  seed("home")
  await save("home")
  expect(await m.run("claude", "refresh")).toMatchObject({ code: 0, err: '[kyora-switch] claude "home": renewed the live login\n' })
  expect(claude.spent()).toEqual(["home"])
  const renewed = item()!
  expect(renewed).toBe(credentials("home-2", JSON.parse(renewed).claudeAiOauth.expiresAt))
  expect(disk()).toBe(renewed)
  expect(slot("home")).toBe(renewed)
})

/** the backup a failed live write names, which holds the renewal */
const backupIn = (err: string): string => err.match(/ The renewal is in (\S+): put its credentials back live, or run `claude` and use \/login\n$/)![1]!

keychainTest.skipIf(asRoot)("a live renewal written to the keychain but not the file says which store holds what", async () => {
  claude.valid = new Set(["home"])
  seed("home")
  await save("home")
  chmodSync(m.env.CLAUDE_CONFIG_DIR!, 0o500)
  const result = await m.run("claude", "refresh").finally(() => chmodSync(m.env.CLAUDE_CONFIG_DIR!, 0o700))
  expect(result).toMatchObject({ code: 2, out: "" })
  expect(result.err).toStartWith(`[kyora-switch] renewed the live Claude Code login but could not write it live: the keychain holds the renewal, which Claude Code reads first, but ${liveCredentials(m)} could not be written (`)
  expect(result.err).toContain(") and still holds the spent token. The renewal is in ")
  expect(result.err).not.toContain("home-2")
  expect(m.json(`${backupIn(result.err)}/credentials.json`).claudeAiOauth.refreshToken).toBe("home-2")
  expect(JSON.parse(item()!).claudeAiOauth.refreshToken).toBe("home-2")
  expect(disk()).toBe(login("stale-file"))
})

keychainTest("a live renewal the keychain did not take says both stores still hold the spent token", async () => {
  claude.valid = new Set(["home"])
  seed("home")
  await save("home")
  const result = await m.runWith({ FAKE_SECURITY_DROP_WRITES: "1" }, "claude", "refresh")
  const backup = backupIn(result.err)
  expect(result).toMatchObject({
    code: 2,
    out: "",
    err: `[kyora-switch] renewed the live Claude Code login but could not write it live: the keychain could not be written (keychain write verification failed); it and ${liveCredentials(m)} still hold the spent token. The renewal is in ${backup}: put its credentials back live, or run \`claude\` and use /login\n`,
  })
  expect(m.json(`${backup}/credentials.json`).claudeAiOauth.refreshToken).toBe("home-2")
  expect(item()).toBe(login("home"))
  expect(disk()).toBe(login("stale-file"))
})

keychainTest.skipIf(asRoot)("a slot a live renewal could not be written into is reported on its row, every provider is still shown, and the run fails", async () => {
  claude.valid = new Set(["home"])
  seed("home")
  await save("home")
  const copy = m.slot("claude", "copy")
  cpSync(m.slot("claude", "home"), copy, { recursive: true })
  m.write(`${copy}/slot.json`, { ...m.json(`${copy}/slot.json`), name: "copy" })
  chmodSync(copy, 0o500)
  const result = await m.run("usage", "--refresh").finally(() => chmodSync(copy, 0o700))
  expect(result).toMatchObject({ code: 1, err: '[kyora-switch] claude "home": renewed the live login\n' })
  const lines = result.out.split("\n")
  const live = lines.indexOf("* home  home@example.test")
  const note = lines[live + 2]!
  expect(note).toStartWith('        renewed the live login; "copy" could not be written (')
  expect(note).toEndWith(`) and still holds a spent token: \`${PROGRAM} claude save <slot>\` writes the live login in`)
  expect(result.out).toContain("\ncodex: Codex\ncodex: nothing logged in and no slots saved\n")
  expect(result.out).not.toContain("unreadable")
  expect(claude.spent()).toEqual(["home"])
  expect(JSON.parse(slot("home")).claudeAiOauth.refreshToken).toBe("home-2")
  expect(slot("copy")).toBe(login("home"))
})
