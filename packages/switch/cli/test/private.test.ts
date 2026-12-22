import { beforeEach, expect, test } from "bun:test"
import { mkdirSync, readdirSync, rmSync } from "node:fs"
import { PROGRAM } from "./support/command"
import { useMachine } from "./support/machine"
import { startVendor } from "./support/vendor"

const m = useMachine()

beforeEach(() => m.putSlot("claude", "work", { account: "alice@example.com", org: "Acme Inc", plan: "max" }))

const list = () => m.run("claude", "list")
const settings = () => m.slot("settings.json")
const ON = "private mode on: accounts show their plan only (--reveal for one command)\n"

test("off by default: the list is what it always was", async () => {
  expect(await list()).toMatchObject({ code: 0, out: "work     alice@example.com · Acme Inc · max\n", err: "" })
  expect((await m.run("private")).out).toBe("private mode is off\n")
})

test("--private and KYORA_SWITCH_PRIVATE=1 hide the email and org for one command, leaving the plan", async () => {
  for (const run of [await m.run("claude", "list", "--private"), await m.runWith({ KYORA_SWITCH_PRIVATE: "1" }, "claude", "list")]) {
    expect(run).toMatchObject({ code: 0, out: "work     ••• · max\n", err: "" })
  }
  const json = await m.run("claude", "list", "--json", "--private")
  expect(json.out).not.toContain("alice")
  expect(JSON.parse(json.out)[0].identity).toEqual({ account: "•••", plan: "max" })
  expect((await list()).out).toContain("alice@example.com")
})

test("usage hides a name, an email, the org or an account id a vendor puts in its own words, for people and in --json", async () => {
  const id = "123e4567-e89b-12d3-a456-426614174000"
  const vendor = startVendor(({ path }) => Response.json(path === "/claude" ? { limits: [{ kind: `Acme Inc for Alice Adams, alice@example.com, acct ${id} bob@corp.io`, percent: 60 }] } : null))
  try {
    m.env.KYORA_CLAUDE_USAGE_URL = `${vendor.url}/claude`
    m.env.KYORA_MUSE_USAGE_URL = vendor.url
    m.putSlot("claude", "work", { account: "alice@example.com", name: "Alice Adams", org: "Acme Inc", plan: "max" }, { "credentials.json": { claudeAiOauth: { accessToken: "fake-access" } } })
    m.putSlot("muse", "work", { account: "alice@example.com", plan: "pro" }, { "auth.json": { providers: { meta: { mechanism: "oauth", access_token: "fake-access" } } } }, { teamId: id })
    const shown = async (...flags: string[]) => ({
      lines: [await m.run("claude", "usage", ...flags), await m.run("muse", "usage", ...flags)].map((run) => run.out.split("\n")[1]!.trim()),
      json: JSON.parse((await m.run("usage", "--json", ...flags)).out) as Record<string, { quota: object | null; unavailable?: string }[]>,
    })
    const hint = (team: string) => `dev.meta.ai returned no usage for team ${team}; fix it with \`${PROGRAM} muse team work <teamId>\` or clear it with \`${PROGRAM} muse team work unset\``
    for (const [flags, label, team] of [[["--private"], "••• for •••, •••, acct ••• •••", "•••"], [[], `Acme Inc for Alice Adams, alice@example.com, acct ${id} bob@corp.io`, id]] as const) {
      const { lines, json } = await shown(...flags)
      expect(lines).toEqual([`40% left   ${label} 60% used`, hint(team)])
      expect(json.claude![0]!.quota).toEqual({ remainingPct: 40, detail: `${label} 60% used`, windows: [{ label, usedPct: 60, active: false }] })
      expect(json.muse![0]).toMatchObject({ quota: null, unavailable: hint(team) })
    }
  } finally {
    vendor.stop()
  }
})

test("`private on` persists (0600 settings), --reveal shows once, `private off` restores the old output exactly", async () => {
  const before = (await list()).out
  m.write(`${m.env.CLAUDE_CONFIG_DIR}/.credentials.json`, { claudeAiOauth: { accessToken: "AT", refreshToken: "RT", expiresAt: Date.now() + 3_600_000 } })
  m.write(`${m.env.CLAUDE_CONFIG_DIR}/.claude.json`, { oauthAccount: { emailAddress: "alice@elsewhere.dev", organizationName: "Acme Inc" } })
  expect((await m.run("status")).out).toContain("alice@elsewhere.dev")
  expect(await m.run("private", "on")).toMatchObject({ code: 0, out: ON, err: "" })
  expect(m.read(settings())).toBe(`${JSON.stringify({ private: true }, null, 2)}\n`)
  expect(m.mode(settings())).toBe(0o600)
  expect((await m.run("private")).out).toBe("private mode is on: accounts show their plan only (--reveal for one command)\n")
  for (const args of [["claude", "list"], ["status"], ["usage"], ["claude", "usage"]]) expect((await m.run(...args)).all).not.toContain("alice")
  expect((await list()).out).toBe("work     ••• · max\n")
  expect((await m.run("claude", "list", "--reveal")).out).toBe(before)
  expect((await m.runWith({ KYORA_SWITCH_PRIVATE: "0" }, "claude", "list")).out).toBe(before)
  expect(await m.run("claude", "list", "--private", "--reveal")).toMatchObject({ code: 2, err: "[kyora-switch] --private and --reveal contradict each other\n" })
  expect(await m.run("private", "maybe")).toMatchObject({ code: 2, err: '[kyora-switch] private takes on or off, not "maybe"\n' })
  expect(await m.run("private", "off")).toMatchObject({ code: 0, out: "private mode off\n", err: "" })
  expect((await list()).out).toBe(before)
}, 15_000)

test("a rejected slot name is not echoed in private mode (it is often an email)", async () => {
  expect(await m.run("claude", "rm", "alice@example.com", "--private", "--yes")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] invalid slot name: use letters, digits, dot, dash or underscore\n" })
  expect((await m.run("claude", "rm", "alice@example.com", "--yes")).err).toBe('[kyora-switch] invalid slot name "alice@example.com": use letters, digits, dot, dash or underscore\n')
})

test("settings that can't be read fail closed, and `private on|off` replaces them", async () => {
  mkdirSync(settings(), { recursive: true })
  const broken = await list()
  expect(broken.out).not.toContain("alice")
  expect(broken.err).toContain("private mode assumed")
  // an empty directory in its place is replaced by `private on|off`; one with files is explained, never deleted
  expect((await m.run("private", "on")).code).toBe(0)
  expect(m.json(settings())).toEqual({ private: true })
  rmSync(settings())
  m.write(`${settings()}/keep`, "x")
  const full = await m.run("private", "off")
  expect(full.code).toBe(2)
  expect(full.err).toContain("move it away")
  expect(m.read(`${settings()}/keep`)).toBe("x")
  rmSync(settings(), { recursive: true })
  m.write(settings(), "{not json")
  expect((await list()).out).not.toContain("alice")
  expect((await m.run("private", "off")).code).toBe(0)
  expect((await list()).out).toContain("alice@example.com")
})

test("concurrent writers of the settings leave one whole, private document and nothing beside it", async () => {
  const runs = await Promise.all(Array.from({ length: 8 }, (_, index) => m.run("private", index % 2 ? "on" : "off")))
  expect(runs.map((run) => run.code)).toEqual(Array(8).fill(0))
  expect([true, false].map((value) => `${JSON.stringify({ private: value }, null, 2)}\n`)).toContain(m.read(settings()))
  expect(m.mode(settings())).toBe(0o600)
  expect(readdirSync(m.slot()).sort()).toEqual(["claude", "settings.json"])
})
