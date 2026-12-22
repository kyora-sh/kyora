import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { account, anHourAgo, claudeConfig, credentials, inAnHour, liveCredentials, logIntoClaude, putClaudeSlot, refreshTokenIn, slotCredentials, useClaudeVendor } from "./support/claude"
import { PROGRAM } from "./support/command"
import { cloudOwned } from "./support/login"
import { useMachine } from "./support/machine"

/** kyora-switch next to slots `kyora session creds sync` uploaded to kyora cloud, and its renewals of a live Claude login */

const m = useMachine()
const claude = useClaudeVendor(m)

const takeBack = (name: string) => `\`kyora session creds return --slot ${name}\` takes it back`
const refreshOf = (name: string) => refreshTokenIn(m, slotCredentials(m, name))
const live = () => m.read(liveCredentials(m))

/** the slot "work" and the live login hold one expired login the vendor would renew; its credentials */
function expiredLive(): string {
  claude.valid = new Set(["live-r"])
  const at = anHourAgo()
  putClaudeSlot(m, "work", "w@acme.dev", "live-r", at)
  logIntoClaude(m, "w@acme.dev", "live-r", at)
  return live()
}

const row = (text: string) => `* work  w@acme.dev\n        ${text}\n`
const RENEWED = '[kyora-switch] claude "work": renewed the live login\n'

test("list syncs the live login into its own slot, never into a same-email slot kyora cloud owns", async () => {
  // the laptop's login rotated since `save work`; a second /login of the same account, for kyora cloud, is cloud-work
  logIntoClaude(m, "a@x", "LIVE-2")
  putClaudeSlot(m, "work", "a@x", "LIVE")
  putClaudeSlot(m, "cloud-work", "a@x", "CLOUD", inAnHour(), cloudOwned("CLOUD"))
  const cloudSlot = m.read(m.slot("claude", "cloud-work", "slot.json"))

  expect(await m.run("claude", "list")).toMatchObject({ code: 0, out: "cloud-work a@x  (kyora cloud)\nwork     a@x  (active)\n", err: "" })
  expect(refreshOf("cloud-work")).toBe("CLOUD")
  expect(m.read(slotCredentials(m, "work"))).toBe(live())
  expect(m.read(m.slot("claude", "cloud-work", "slot.json"))).toBe(cloudSlot)
})

test("refresh renews stale slots of the laptop's and leaves those kyora cloud owns to the broker", async () => {
  claude.valid = new Set(["LIVE", "OTHER", "SPARE"])
  logIntoClaude(m, "a@x", "LIVE")
  putClaudeSlot(m, "work", "a@x", "LIVE")
  putClaudeSlot(m, "other", "b@x", "OTHER", anHourAgo(), cloudOwned("OTHER"))
  putClaudeSlot(m, "spare", "c@x", "SPARE", anHourAgo())

  expect(await m.run("claude", "refresh")).toMatchObject({
    code: 0,
    out: [
      "  other  b@x  (kyora cloud)",
      "         local login expired 1h ago; in use by kyora cloud",
      `         in use by kyora cloud, not refreshed locally; ${takeBack("other")}`,
      "  spare  c@x",
      "         no quota reported",
      "* work   a@x",
      "         no quota reported",
      "",
    ].join("\n"),
    err: "",
  })
  expect(claude.spent()).toEqual(["SPARE"])
  expect(refreshOf("spare")).toBe("SPARE-2")
  expect(refreshOf("other")).toBe("OTHER")
  expect(claude.valid.has("OTHER")).toBe(true)
})

test("a laptop logged into the broker's own login: sync skips the slot and says so", async () => {
  logIntoClaude(m, "a@x", "CLOUD")
  putClaudeSlot(m, "cloud-work", "a@x", "CLOUD", 1, cloudOwned("CLOUD"))
  const before = m.read(slotCredentials(m, "cloud-work"))

  expect(await m.run("claude", "sync")).toMatchObject({
    code: 0,
    out: `claude   skipped "cloud-work": in use by kyora cloud; ${takeBack("cloud-work")}\n`,
    err: "[kyora-switch] Claude Code uses the same login locally and may be signed out\n",
  })
  expect(m.read(slotCredentials(m, "cloud-work"))).toBe(before)

  // every read command says it once, in its own words
  expect((await m.run("claude", "list")).err).toBe(`[kyora-switch] skipped "cloud-work": in use by kyora cloud. Claude Code uses the same login locally and may be signed out. ${takeBack("cloud-work")}\n`)
})

test("load, save and rename refuse a slot kyora cloud owns; save takes --force, and rm says what the cloud still holds", async () => {
  logIntoClaude(m, "a@x", "LIVE")
  putClaudeSlot(m, "work", "a@x", "LIVE")
  putClaudeSlot(m, "cloud-work", "a@x", "CLOUD", inAnHour(), cloudOwned("CLOUD"))
  const before = live()

  expect(await m.run("claude", "load", "cloud-work")).toMatchObject({
    code: 2,
    out: "",
    err: `[kyora-switch] "cloud-work" is in use by kyora cloud. ${takeBack("cloud-work")} first; --force loads it anyway and may sign out the cloud session\n`,
  })
  expect(live()).toBe(before)
  expect(await m.run("claude", "save", "cloud-work")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] "cloud-work" is in use by kyora cloud. ${takeBack("cloud-work")} first; --force saves anyway\n` })
  expect(refreshOf("cloud-work")).toBe("CLOUD")
  expect(await m.run("claude", "rename", "cloud-work", "elsewhere")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] "cloud-work" is in use by kyora cloud; ${takeBack("cloud-work")} first\n` })

  expect(await m.run("claude", "save", "cloud-work", "--force")).toMatchObject({
    code: 0,
    out: `saved claude "cloud-work": a@x\n  ${m.slot("claude", "cloud-work")}\n`,
    err: `[kyora-switch] "cloud-work" stays marked as kyora cloud's: \`kyora session creds return --slot cloud-work\` will see the slot changed here and leave it alone without --force\n`,
  })
  expect(refreshOf("cloud-work")).toBe("LIVE")
  expect(m.json(m.slot("claude", "cloud-work", "slot.json"))).toMatchObject(cloudOwned("CLOUD"))

  expect(await m.run("claude", "rm", "cloud-work", "--yes")).toMatchObject({
    code: 0,
    out: 'deleted claude "cloud-work"\n',
    err: '[kyora-switch] kyora cloud still holds "cloud-work": `kyora session creds rm --slot cloud-work` deletes it there\n',
  })
})

test("load --force puts a slot kyora cloud owns live, with a warning", async () => {
  const at = inAnHour()
  logIntoClaude(m, "a@x", "LIVE", at)
  putClaudeSlot(m, "work", "a@x", "LIVE", at)
  putClaudeSlot(m, "cloud-work", "a@x", "CLOUD", inAnHour(), cloudOwned("CLOUD"))
  expect(await m.run("claude", "load", "cloud-work", "--force")).toMatchObject({
    code: 0,
    out: 'claude → "cloud-work": a@x\n',
    err: '[kyora-switch] loading "cloud-work" while it is in use by kyora cloud may sign out Claude Code or the cloud session\n',
  })
  expect(live()).toBe(m.read(slotCredentials(m, "cloud-work")))
})

test("refresh leaves every slot with the live login's email alone, as before kyora cloud (m4)", async () => {
  logIntoClaude(m, "a@x", "LIVE-RT")
  putClaudeSlot(m, "work", "a@x", "LIVE-RT")
  // another login of the same account under another name, its access token lapsed: only the email ties it to the live one
  putClaudeSlot(m, "work-old", "a@x", "OLDER-RT", anHourAgo())
  putClaudeSlot(m, "other", "b@x", "OTHER-RT", anHourAgo())
  claude.valid = new Set(["LIVE-RT", "OLDER-RT", "OTHER-RT"])
  expect((await m.run("claude", "refresh")).code).toBe(0)
  expect(claude.spent()).toEqual(["OTHER-RT"])
  expect(refreshOf("work-old")).toBe("OLDER-RT")
  expect(claude.valid).toEqual(new Set(["LIVE-RT", "OLDER-RT", "OTHER-RT-2"]))
})

test("a live login whose email two slots share and whose token neither has is synced into neither (m5)", async () => {
  logIntoClaude(m, "a@x", "ROTATED-RT")
  putClaudeSlot(m, "work", "a@x", "OLD-RT")
  putClaudeSlot(m, "work2", "a@x", "OTHER-GRANT-RT")
  expect(await m.run("claude", "sync")).toMatchObject({
    code: 0,
    out: `claude   a@x has the email of "work", "work2" and the token of none: not synced; \`${PROGRAM} claude save <slot>\` picks one\n`,
    err: "",
  })
  expect(refreshOf("work")).toBe("OLD-RT")
  expect(refreshOf("work2")).toBe("OTHER-GRANT-RT")
})

test("a fresh login of a saved account's email doesn't lose the saved one: it is in the sync backups (fourth review)", async () => {
  logIntoClaude(m, "a@x", "RT-PERSONAL")
  const personal = live()
  expect((await m.run("claude", "save", "personal")).code).toBe(0)
  // `/login` once more with the same email (another workspace, or a login for the cloud), then a look at the slots
  logIntoClaude(m, "a@x", "RT-TEAM")
  expect((await m.run("claude", "list")).code).toBe(0)
  const kept = readdirSync(m.slot("sync-backups", "claude"))
  expect(kept).toHaveLength(1)
  expect(m.read(m.slot("sync-backups", "claude", kept[0]!, "credentials.json"))).toBe(personal)
  expect(refreshOf("personal")).toBe("RT-TEAM")
})

test("refresh renews an idle Claude Code's expired live login into its store and its slot, and leaves a running one alone", async () => {
  const before = expiredLive()
  m.running("claude", 4242)
  expect(await m.run("claude", "refresh")).toMatchObject({ code: 0, out: row("access token expired 1h ago; Claude Code is running and renews it itself"), err: "" })
  expect(claude.spent()).toEqual([])
  expect(live()).toBe(before)

  m.running("claude")
  const started = Date.now()
  expect(await m.run("claude", "refresh")).toMatchObject({ code: 0, out: row("no quota reported"), err: RENEWED })
  expect(claude.spent()).toEqual(["live-r"])
  const { expiresAt } = m.json(liveCredentials(m)).claudeAiOauth
  expect(expiresAt).toBeGreaterThanOrEqual(started + 28_800_000)
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + 28_800_000)
  expect(live()).toBe(credentials("live-r-2", expiresAt))
  expect(m.mode(liveCredentials(m))).toBe(0o600)
  expect(m.read(slotCredentials(m, "work"))).toBe(live())
  expect(m.read(claudeConfig(m))).toBe(account("w@acme.dev"))
})

test("a live login Claude Code changed during the renewal stays live, and the renewal is kept, never lost", async () => {
  expiredLive()
  const own = credentials("claude-own", inAnHour())
  claude.during = () => void m.write(liveCredentials(m), own)

  const result = await m.run("claude", "refresh")
  const kept = result.err.match(/^\[kyora-switch\] claude "work": live login not renewed: the live login changed while it was being renewed, so it was left as it is; the renewal is in (\S+)\n$/)![1]!
  expect(result).toMatchObject({ code: 0, out: row("no quota reported") })
  expect(claude.spent()).toEqual(["live-r"])
  expect(live()).toBe(own)
  expect(m.read(slotCredentials(m, "work"))).toBe(own)
  expect(kept.startsWith(m.slot("backups", "claude", "2"))).toBe(true)
  expect(refreshTokenIn(m, `${kept}/credentials.json`)).toBe("live-r-2")
})

test("a Claude Code that starts during the token call keeps its login: the renewal goes to a backup, never live", async () => {
  const before = expiredLive()
  claude.during = () => m.running("claude", 4242)

  const result = await m.run("claude", "refresh")
  const [, why, kept] = result.err.match(/^\[kyora-switch\] claude "work": live login not renewed: ((?:.+); the renewal is in (\S+?), and in .+)\n$/)!
  expect(why).toBe(`Claude Code started while it was being renewed, so the live login was left to it; the renewal is in ${kept}, and in "work", which \`${PROGRAM} claude load <slot>\` puts live`)
  expect(result).toMatchObject({ code: 0, out: row(`access token expired 1h ago; not renewed: ${why}`) })
  expect(claude.spent()).toEqual(["live-r"])
  expect(live()).toBe(before)
  expect(refreshTokenIn(m, `${kept}/credentials.json`)).toBe("live-r-2")

  // the run's own sync, and every later one, keep the renewal in its slot: the live login holds the token it spent
  expect(refreshOf("work")).toBe("live-r-2")
  expect(await m.run("claude", "sync")).toMatchObject({ code: 0, out: `claude   kept "work": it holds a renewal of the live login's spent token; \`${PROGRAM} claude load work\` puts it live\n`, err: "" })
  expect(refreshOf("work")).toBe("live-r-2")
  claude.during = undefined
  m.running("claude")
  expect((await m.run("claude", "refresh")).err).toBe(`[kyora-switch] claude "work": live login not renewed: a renewal already spent its token and is in "work": \`${PROGRAM} claude load work\` puts it live\n`)
  expect(claude.spent()).toEqual(["live-r"])
  expect(live()).toBe(before)

  expect((await m.run("claude", "load", "work")).code).toBe(0)
  expect(refreshTokenIn(m, liveCredentials(m))).toBe("live-r-2")
  expect((await m.run("claude", "sync")).out).toBe("claude   already current: w@acme.dev\n")
  expect(refreshOf("work")).toBe("live-r-2")
})

test("whether Claude Code runs is unknown when pgrep or ps fails or is missing: the live login is left alone and the row says so", async () => {
  const before = expiredLive()
  for (const [tool, script, why] of [
    ["pgrep", "exit 2", "pgrep failed (exit 2)"],
    ["pgrep", "exit 3", "pgrep failed (exit 3)"],
    ["pgrep", null, "pgrep could not be run"],
    ["ps", "exit 1", "ps failed (exit 1)"],
    ["ps", null, "ps could not be run"],
  ] as const) {
    m.tool("pgrep", "exit 1")
    m.tool("ps", "exit 0")
    m.tool(tool, script)
    const unknown = `could not tell whether Claude Code is running (${why}), so the live login was left to it`
    expect(await m.run("claude", "refresh")).toMatchObject({ code: 0, out: row(`access token expired 1h ago; not renewed: ${unknown}`), err: `[kyora-switch] claude "work": live login not renewed: ${unknown}\n` })
    expect(await m.run("claude", "usage", "--no-renew")).toMatchObject({ code: 0, out: row(`access token expired 1h ago; Claude Code renews it when it next runs (whether it runs now could not be told: ${why})`), err: "" })
  }
  expect(claude.spent()).toEqual([])
  expect(live()).toBe(before)
})

test("Claude Code run by node or bun from an npm install counts as running; this process and look-alikes do not", async () => {
  const before = expiredLive()
  const ps = (...lines: string[]) => m.tool("ps", lines.map((line) => `echo "${line}"`).join("\n"))
  for (const line of [
    "4343 node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume",
    "4344 /opt/homebrew/bin/node /opt/homebrew/bin/claude",
    "4345 node /Users/Some One/project/node_modules/.bin/claude -p hi",
    "4349 /Users/me/.bun/bin/bun /tmp/bunx-501-@anthropic-ai/claude-code@latest/node_modules/@anthropic-ai/claude-code/cli.js",
  ]) {
    ps(line)
    expect(await m.run("claude", "refresh")).toMatchObject({ code: 0, out: row("access token expired 1h ago; Claude Code is running and renews it itself"), err: "" })
  }
  expect(claude.spent()).toEqual([])
  expect(live()).toBe(before)

  // $PPID in the fake is the kyora-switch that runs it
  ps(
    "$PPID node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js",
    "4346 node /srv/app/server.js --name claude",
    "4347 vim /usr/local/bin/claude",
    "4348 node /usr/local/bin/claude-mcp",
  )
  expect((await m.run("claude", "refresh")).err).toBe(RENEWED)
  expect(claude.spent()).toEqual(["live-r"])
})

test("usage never renews a login, live or due, with or without --no-renew: it says to run refresh, which renews it", async () => {
  const before = expiredLive()
  m.running("claude", 4242)
  expect((await m.run("claude", "usage")).out).toBe(row("access token expired 1h ago; Claude Code is running and renews it itself"))

  m.running("claude")
  const hint = row(`access token expired 1h ago; Claude Code renews it when it next runs; \`${PROGRAM} refresh\` renews it now`)
  for (const args of [["claude", "usage"], ["claude", "usage", "--no-renew"]]) expect(await m.run(...args)).toMatchObject({ code: 0, out: hint, err: "" })
  expect((await m.run("usage")).out).toStartWith(`claude: Claude Code\n${hint}\n`)
  expect(claude.spent()).toEqual([])
  expect(live()).toBe(before)
  for (const args of [["claude", "refresh", "--no-renew"], ["refresh", "--no-renew"], ["usage", "--refresh", "--no-renew"]]) {
    expect(await m.run(...args)).toMatchObject({ code: 2, out: "", err: "[kyora-switch] --no-renew and refresh contradict each other\n" })
  }

  expect(await m.run("refresh")).toMatchObject({ code: 0, err: RENEWED })
  expect(claude.spent()).toEqual(["live-r"])
  expect(refreshTokenIn(m, liveCredentials(m))).toBe("live-r-2")
})

test("the owner's watcher: its 5 minute usage polls renew nothing, its refresh renews a live login inside Claude Code's 5 minute margin", async () => {
  claude.valid = new Set(["live-r"])
  putClaudeSlot(m, "work", "w@acme.dev", "live-r", 1)
  logIntoClaude(m, "w@acme.dev", "live-r", Date.now() + 6 * 60_000)
  expect((await m.run("refresh")).err).toBe("")
  expect(claude.spent()).toEqual([])

  logIntoClaude(m, "w@acme.dev", "live-r", Date.now() + 2 * 60_000)
  await m.run("usage")
  await m.run("usage")
  expect(claude.spent()).toEqual([])
  expect((await m.run("refresh")).err).toBe(RENEWED)
  expect(claude.spent()).toEqual(["live-r"])
  expect((await m.run("refresh")).err).toBe("")
  expect(claude.spent()).toEqual(["live-r"])
})

test("refresh leaves a grant whose renewal failed alone for an hour unless run for that CLI, and a refused one until it is saved again", async () => {
  expiredLive()
  const failures = m.slot("claude", ".renewal-failures.json")
  const error = "server error (HTTP 500), try again later"
  claude.reply = () => new Response("", { status: 500 })
  expect((await m.run("refresh")).err).toBe(`[kyora-switch] claude "work": live login not renewed: ${error}\n`)
  expect(claude.spent()).toEqual(["live-r"])
  expect(m.mode(failures)).toBe(0o600)
  const grant = Object.keys(m.json(failures))[0]!
  expect(m.read(failures)).toBe(`${JSON.stringify({ [grant]: { at: m.json(failures)[grant].at, reason: error } }, null, 2)}\n`)

  expect((await m.run("refresh")).err).toBe(`[kyora-switch] claude "work": live login not renewed: ${error} (1m ago; retried after an hour, or now by \`${PROGRAM} claude refresh\`)\n`)
  expect(claude.spent()).toEqual(["live-r"])
  expect((await m.run("claude", "usage")).out).toBe(row(`access token expired 1h ago; not renewed: ${error}`))
  await m.run("claude", "refresh")
  expect(claude.spent()).toEqual(["live-r", "live-r"])

  // the hour over, a plain refresh asks again
  m.write(failures, { [grant]: { at: Date.now() - 3_601_000, reason: error } })
  await m.run("refresh")
  expect(claude.spent()).toEqual(["live-r", "live-r", "live-r"])

  claude.reply = undefined
  claude.valid = new Set()
  const spent = '[kyora-switch] claude "work": live login not renewed: the stored refresh token was already used or revoked: log in again and save\n'
  expect((await m.run("claude", "refresh")).err).toBe(spent)
  expect((await m.run("claude", "refresh")).err).toBe(spent)
  expect((await m.run("refresh")).err).toBe(spent)
  expect(claude.spent()).toHaveLength(4)

  claude.valid = new Set(["live-r"])
  expect((await m.run("claude", "save", "work")).code).toBe(0)
  expect(m.exists(failures)).toBe(false)
  expect((await m.run("refresh")).err).toBe(RENEWED)
  expect(claude.spent()).toHaveLength(5)
})
