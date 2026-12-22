import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs"
import { ACCOUNT, logIntoGrok, session } from "./support/grok"
import { codexLive, logIntoCodex, putCodexSlot } from "./support/login"
import { useMachine } from "./support/machine"
import {
  claudeFixture, codexLog, fixture, gapsPath, historyLine, historyPath, identityKey, iso, jsonl, localTokens, opencodeMessage, record, saved, switched, T, tokensJson, type Local, type Parts,
} from "./support/tokens"

const m = useMachine()
const asRoot = process.getuid?.() === 0
const MiB = 1024 * 1024

/** `claude tokens --json` prints exactly this */
async function counted(expected: Local): Promise<void> {
  expect((await m.run("claude", "tokens", "--json")).out).toBe(tokensJson({ claude: localTokens("claude", expected) }))
}
const BEFORE: Parts = [10, 2, 3, 4]
const WORK: Parts = [100, 15, 20, 30]
const HOME: Parts = [200, 20, 40, 60]
const NONE: Parts = [0, 0, 0, 0]
const sum = (...parts: Parts[]): Parts => parts.reduce((a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]], NONE)

const lines = (path: string) => m.read(path).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
const times = (path: string) => lines(path).map((line) => line.at as number)
const gapLine = (at: number, provider = "claude") => `${JSON.stringify({ provider, at })}\n`
const claudeReply = (id: string, at: number, input: number) => ({ type: "assistant", timestamp: iso(at), message: { id, usage: { input_tokens: input } } })
const LATE: Parts = [1, 0, 0, 0]
/** Claude's fixture and, after its last switch, one token used in a gap: the counts need every switch and the gap, whose line this returns */
function claudeWithGap(): string {
  appendFileSync(claudeFixture(m), jsonl([claudeReply("late", T + 5000, 1)]))
  return gapLine(T + 4500)
}
/** leaves a few milliseconds after a switch, for usage to fall into before the next one */
const pause = () => Bun.sleep(5)
/** one uncached token per time in a Codex log */
const codexUsed = (...at: number[]) => m.write(codexLog(m, "rollout.jsonl"), jsonl(at.map((time, index) => record(iso(time), `r${index}`, 10 ** index, 0, 0))))
const codexCounted = async (slots: Record<string, number>, unattributed: number, extra: Local) =>
  expect((await m.run("codex", "tokens", "--local", "--json")).out).toBe(tokensJson({
    codex: localTokens("codex", { slots: Object.fromEntries(Object.entries(slots).map(([slot, input]) => [slot, [input, 0, 0, 0] as const])), unattributed: [unattributed, 0, 0, 0], account: (slot) => `${slot}@x.dev · pro`, ...extra }),
  }))

// what a switch writes

test("a save, a load and a clear each append a gap as they begin, then who is live from there on", async () => {
  const start = Date.now()
  logIntoCodex(m, "work@x.dev", "RT")
  putCodexSlot(m, "home", "home@x.dev", "HOME")
  const slotKeys = Object.keys(m.json(m.slot("codex", "home", "slot.json")))
  for (const args of [["save", "work"], ["load", "home"], ["clear"]]) {
    expect(await m.run("codex", ...args)).toMatchObject({ code: 0, err: "" })
    await pause()
  }

  const [saving, loading, clearing] = times(gapsPath(m)) as [number, number, number]
  const [save, load, clear] = times(historyPath(m)) as [number, number, number]
  const createdAt = m.json(m.slot("codex", "work", "slot.json")).createdAt
  expect(m.read(gapsPath(m))).toBe(gapLine(saving, "codex") + gapLine(loading, "codex") + gapLine(clearing, "codex"))
  expect(m.read(historyPath(m))).toBe([
    `{"provider":"codex","slot":"work","at":${save},"createdAt":${createdAt},"identityKey":"${identityKey("work@x.dev")}"}`,
    `{"provider":"codex","slot":"home","at":${load},"createdAt":1,"identityKey":"${identityKey("home@x.dev")}"}`,
    `{"provider":"codex","slot":null,"at":${clear},"identityKey":null}`,
    "",
  ].join("\n"))
  const order = [start, saving, save, loading, load, clearing, clear, Date.now()]
  expect(order).toEqual([...order].sort((a, b) => a - b))
  expect(order.every(Number.isInteger)).toBe(true)
  expect([m.mode(historyPath(m)), m.mode(gapsPath(m))]).toEqual([0o600, 0o600])
  // the slot itself gained nothing but the mark that it is the live one
  expect(Object.keys(m.json(m.slot("codex", "home", "slot.json")))).toEqual([...slotKeys, "live"])

  codexUsed(start - 1000, save + 1, load + 1, clear + 1)
  await codexCounted({ home: 100, work: 10 }, 1001, { since: start - 1000 })
})

test("a line names a login by its stable id before its email, and one with neither by null; reading writes none", async () => {
  logIntoGrok(m, { [ACCOUNT]: session("me@x.dev", "team", { email: undefined, principal_type: "Team", principal_id: "team-1" }) })
  expect((await m.run("grok", "save", "team")).code).toBe(0)
  const { id } = m.json(m.slot("grok", "team", "slot.json")).identity
  expect(id).toBe(`${ACCOUNT} Team team-1`)
  m.write(`${m.env.CODEX_HOME}/auth.json`, { OPENAI_API_KEY: "fixture-key" })
  expect((await m.run("codex", "save", "key")).code).toBe(0)
  expect(lines(historyPath(m)).map((line) => [line.provider, line.identityKey])).toEqual([["grok", identityKey(id)], ["codex", identityKey()]])
  const before = [m.read(historyPath(m)), m.read(gapsPath(m))]
  for (const args of [["codex", "load", "missing"], ["codex", "save", "bad/name"], ["claude", "clear"], ["codex", "rename", "key", "other"], ["codex", "rm", "other", "-y"], ["status"], ["sync"], ["usage"], ["tokens", "--local"]]) await m.run(...args)
  expect([m.read(historyPath(m)), m.read(gapsPath(m))]).toEqual(before)
})

test("an OpenCode line also says which subscription keys the slot held, each by a fingerprint", async () => {
  const print = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16)
  const login = (auth: object) => m.write(`${m.env.XDG_DATA_HOME}/opencode/auth.json`, auth)
  login({ opencode: { type: "api", key: "fixture-zen" }, "opencode-go": { type: "api", key: "fixture-go" }, openai: { type: "api", key: "fixture-openai" } })
  expect((await m.run("opencode", "save", "both")).code).toBe(0)
  login({ "opencode-go": { type: "api", key: "fixture-go-2" } })
  expect((await m.run("opencode", "save", "go")).code).toBe(0)
  expect((await m.run("opencode", "clear")).code).toBe(0)
  const [both, go, clear] = m.read(historyPath(m)).split("\n")
  expect(both).toEndWith(`,"subscriptions":{"opencode-go":"${print("fixture-go")}","opencode":"${print("fixture-zen")}"}}`)
  expect(go).toEndWith(`,"subscriptions":{"opencode-go":"${print("fixture-go-2")}"}}`)
  expect(clear).toBe(`{"provider":"opencode","slot":null,"at":${JSON.parse(clear!).at},"identityKey":null}`)
})

// which slot usage goes to

test("a clear ends a slot's interval, a renamed slot keeps its history, and a deleted slot's usage goes to none", async () => {
  claudeFixture(m)
  switched(m, "claude", null, T + 2500)
  expect((await m.run("claude", "rename", "work", "renamed")).code).toBe(0)
  const account = () => "home@example.com · Example Org · pro"
  const renamed = (slot: string) => (slot === "renamed" ? "work@example.com · Example Org · pro" : account())
  await counted({ slots: { home: HOME, renamed: WORK }, unattributed: BEFORE, account: renamed })
  expect((await m.run("claude", "rm", "home", "-y")).code).toBe(0)
  await counted({ slots: { renamed: WORK }, unattributed: sum(BEFORE, HOME), account: renamed })
  // a line that does not say which account the slot held is taken at its word
  m.write(historyPath(m), jsonl([{ provider: "claude", slot: "renamed", at: T + 1000, createdAt: 1 }, "", { provider: "claude", slot: null, at: T + 2500 }]))
  await counted({ slots: { renamed: WORK }, unattributed: sum(BEFORE, HOME), account: renamed })
  m.write(historyPath(m), "")
  await counted({ slots: { renamed: NONE }, unattributed: sum(BEFORE, WORK, HOME), account: renamed })
})

test("a slot that holds another account since, or was made again under its name, does not get the earlier usage", async () => {
  claudeFixture(m)
  m.putSlot("claude", "work", { account: "replacement@example.com", plan: "pro" })
  saved(m, "claude", "home", 3)
  await counted({
    slots: { home: NONE, work: NONE }, unattributed: sum(BEFORE, WORK, HOME),
    account: (slot) => (slot === "work" ? "replacement@example.com · pro" : "home@example.com · Example Org · pro"),
  })
})

test("a slot found by its creation time alone gets the usage only when no other slot shares that time", async () => {
  claudeFixture(m)
  expect((await m.run("claude", "rename", "work", "renamed")).code).toBe(0)
  m.putSlot("claude", "twin", { account: "work@example.com" })
  await counted({
    slots: { home: HOME, renamed: NONE, twin: NONE }, unattributed: sum(BEFORE, WORK),
    account: (slot) => ({ home: "home@example.com · Example Org · pro", renamed: "work@example.com · Example Org · pro" })[slot] ?? "work@example.com",
  })
})

test("OpenCode attributes Go and Zen apart: a subscription goes to the slot only while it held that key", async () => {
  const key = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16)
  const put = (name: string, go?: string, zen?: string) => m.putSlot("opencode", name, { account: name }, { "auth.json": { ...(go ? { "opencode-go": { type: "api", key: go } } : {}), ...(zen ? { opencode: { type: "api", key: zen } } : {}) } })
  const line = (slot: string, at: number, subscriptions?: object) => ({ provider: "opencode", slot, at, createdAt: 1, identityKey: identityKey(slot), ...(subscriptions ? { subscriptions } : {}) })
  put("go", "fixture-go-1111")
  put("both", "fixture-go-2222", "fixture-zen-3333")
  m.write(historyPath(m), jsonl([line("go", T + 1000, { "opencode-go": key("fixture-go-1111") }), line("both", T + 3000, { "opencode-go": key("fixture-go-2222"), opencode: key("fixture-zen-3333") })]))
  const message = JSON.parse(fixture("opencode.json"))
  for (const [id, providerID, created] of [["go-early", "opencode-go", T + 2000], ["zen-early", "opencode", T + 2000], ["go-late", "opencode-go", T + 4000], ["zen-late", "opencode", T + 4000]] as const) {
    m.write(opencodeMessage(m, `${id}.json`), { ...message, id, providerID, time: { created } })
  }
  const one: Parts = [100, 12, 20, 30]
  const split = async (both: Parts, go: Parts, unattributed: Parts) =>
    expect((await m.run("opencode", "tokens", "--json")).out).toBe(tokensJson({ opencode: localTokens("opencode", { slots: { both, go }, unattributed, since: T + 2000, account: (slot) => slot }) }))
  // "go" held no Zen key: the Zen key live then was someone else's
  await split(sum(one, one), one, one)
  // "both" saved again with another Zen key: its earlier Zen usage was the old key's
  put("both", "fixture-go-2222", "fixture-zen-4444")
  await split(one, one, sum(one, one))
  // a line from before subscriptions were kept says nothing about either
  m.write(historyPath(m), jsonl([line("go", T + 1000)]))
  await split(NONE, NONE, sum(one, one, one, one))
})

// histories that cannot be trusted

test("a damaged history line attributes nothing and says so, beside damaged records", async () => {
  const path = claudeFixture(m)
  const whole = m.read(historyPath(m))
  const all: Local = { slots: { home: NONE, work: NONE }, unattributed: sum(BEFORE, WORK, HOME) }
  for (const line of ["{broken", "[]", '{"provider":"other","slot":null,"at":1}', '{"provider":"claude","slot":null,"at":"1"}', '{"provider":"claude","slot":5,"at":1}', '{"provider":"claude","at":1}']) {
    m.write(historyPath(m), `${line}\n${whole}`)
    await counted({ ...all, skipped: 1 })
  }
  m.write(gapsPath(m), "{broken\n{broken\n")
  appendFileSync(path, "{broken\n")
  await counted({ ...all, skipped: 4 })
  // another provider's line is not this one's concern unless it cannot be read at all
  rmSync(gapsPath(m))
  m.write(historyPath(m), `{"provider":"codex","slot":5,"at":1}\n${whole}`)
  await counted({ slots: { home: HOME, work: WORK }, unattributed: BEFORE, skipped: 1 })
})

test("a line cut off by a crash is left out, partial, and what is before it still attributes", async () => {
  m.write(gapsPath(m), claudeWithGap())
  for (const path of [historyPath(m), gapsPath(m)]) {
    const whole = m.read(path)
    m.write(path, `${whole}{"provider":"claude","at":`)
    await counted({ slots: { home: HOME, work: WORK }, unattributed: sum(BEFORE, LATE), skipped: 1 })
    m.write(path, whole)
  }
})

test("a switch after a line cut off by a crash sets the file aside, and usage before and after it still attributes", async () => {
  const gap = claudeWithGap()
  putCodexSlot(m, "work", "work@x.dev", "WORK")
  const whole = m.read(historyPath(m))
  const cut = '{"provider":"claude","at":'
  m.write(historyPath(m), whole + cut)
  m.write(gapsPath(m), gap + cut)
  expect((await m.run("codex", "load", "work")).code).toBe(0)
  expect(segments().map((name) => m.read(m.slot(name)))).toEqual([gap + cut, whole + cut])
  const [at] = times(historyPath(m)) as [number]
  expect([lines(gapsPath(m)).length, lines(historyPath(m)).length]).toEqual([1, 1])
  await counted({ slots: { home: HOME, work: WORK }, unattributed: sum(BEFORE, LATE), skipped: 1 })
  codexUsed(at + 1)
  await codexCounted({ work: 1 }, 0, { since: at + 1, skipped: 1 })
  // the new files end in whole lines, so the next switch adds to them
  expect((await m.run("codex", "load", "work")).code).toBe(0)
  expect([segments().length, lines(gapsPath(m)).length, lines(historyPath(m)).length]).toEqual([2, 2, 2])
})

test("from a gap until the next history line, usage goes to no slot; a line of the same moment ends it", async () => {
  claudeFixture(m)
  m.write(gapsPath(m), gapLine(T + 3500))
  await counted({ slots: { home: NONE, work: WORK }, unattributed: sum(BEFORE, HOME) })
  switched(m, "claude", "home", T + 3900, 2)
  await counted({ slots: { home: HOME, work: WORK }, unattributed: BEFORE })
  m.write(gapsPath(m), gapLine(T + 3000) + gapLine(T + 3900) + gapLine(T, "codex"))
  await counted({ slots: { home: HOME, work: WORK }, unattributed: BEFORE })
  m.write(gapsPath(m), gapLine(T + 1500) + gapLine(T + 3950))
  await counted({ slots: { home: NONE, work: NONE }, unattributed: sum(BEFORE, WORK, HOME) })
})

test.skipIf(asRoot)("a switch whose history line cannot be written goes through and leaves a gap instead", async () => {
  putCodexSlot(m, "work", "work@x.dev", "WORK")
  putCodexSlot(m, "home", "home@x.dev", "HOME")
  const start = Date.now()
  expect((await m.run("codex", "load", "work")).code).toBe(0)
  await pause()
  const history = m.read(historyPath(m))
  chmodSync(historyPath(m), 0o400)
  expect(await m.run("codex", "load", "home")).toMatchObject({ code: 0, out: 'codex → "home": home@x.dev · pro\n', err: "" })
  chmodSync(historyPath(m), 0o600)
  expect(m.read(historyPath(m))).toBe(history)
  const [, begun, failed] = times(gapsPath(m)) as [number, number, number]
  expect(m.read(gapsPath(m))).toBe(times(gapsPath(m)).map((at) => gapLine(at, "codex")).join(""))
  expect(times(gapsPath(m))).toHaveLength(3)
  expect(failed).toBeGreaterThanOrEqual(begun)
  const [work] = times(historyPath(m)) as [number]
  codexUsed(work + 1, failed + 1)
  await codexCounted({ home: 0, work: 1 }, 10, { since: work + 1 })
  await pause()
  // the next line that gets written ends the gap
  expect((await m.run("codex", "load", "home")).code).toBe(0)
  const again = times(historyPath(m))[1]!
  codexUsed(work + 1, failed + 1, again + 1)
  await codexCounted({ home: 100, work: 1 }, 10, { since: work + 1 })
  expect(work).toBeGreaterThanOrEqual(start)
})

const DEBUG = { KYORA_SWITCH_DEBUG: "1" }
const failedWrites = (code: string) => ["gap", "history", "gap"].map((what) => `[kyora-switch] switch ${what} not written (${code})\n`).join("")
const INVALID = "switch-history.codex.invalid"

test.skipIf(asRoot)("with neither file writable, a load or a clear goes through and that provider's history is marked invalid for good", async () => {
  putCodexSlot(m, "work", "work@x.dev", "WORK")
  logIntoCodex(m, "work@x.dev", "WORK")
  m.write(historyPath(m), historyLine("claude", null, T) + jsonl([{ provider: "codex", slot: "work", at: T, createdAt: 1 }]), 0o400)
  m.write(gapsPath(m), "", 0o400)
  codexUsed(T + 1000)
  await codexCounted({ work: 1 }, 0, { since: T + 1000 })
  const signedOut = "codex signed out locally: work@x.dev · pro\n  the account keeps its session, so a saved slot still loads; run `codex login` for another one\n"
  for (const [args, out] of [[["clear"], signedOut], [["load", "work"], 'codex → "work": work@x.dev · pro\n']] as const) {
    rmSync(m.slot(INVALID), { force: true })
    expect(await m.runWith(DEBUG, "codex", ...args)).toMatchObject({ code: 0, out, err: failedWrites(process.platform === "win32" ? "EPERM" : "EACCES") })
    expect(m.exists(codexLive(m))).toBe(args[0] === "load")
    expect(m.read(m.slot(INVALID))).toBe("invalid\n")
    expect(m.mode(m.slot(INVALID))).toBe(0o600)
    expect(readdirSync(m.slot()).filter((name) => name.includes("invalid"))).toEqual([INVALID])
    await codexCounted({ work: 0 }, 1, { since: T + 1000, skipped: 1 })
  }
  chmodSync(historyPath(m), 0o600)
  chmodSync(gapsPath(m), 0o600)
  expect((await m.run("codex", "load", "work")).code).toBe(0)
  await codexCounted({ work: 0 }, 1, { since: T + 1000, skipped: 1 })
  // the other providers' history is as good as before, and this one's again once the mark is removed
  claudeFixture(m)
  await counted({ slots: { home: HOME, work: WORK }, unattributed: BEFORE })
  rmSync(m.slot(INVALID))
  await codexCounted({ work: 1 }, 0, { since: T + 1000 })
})

test.skipIf(asRoot)("in a slot store that takes no new file, the mark goes beside the provider's slots, and the login still loads", async () => {
  putCodexSlot(m, "work", "work@x.dev", "WORK")
  m.write(historyPath(m), jsonl([{ provider: "codex", slot: "work", at: T, createdAt: 1 }]), 0o400)
  m.write(gapsPath(m), "", 0o400)
  codexUsed(T + 1000)
  chmodSync(m.slot(), 0o500)
  try {
    const loaded = await m.runWith(DEBUG, "codex", "load", "work")
    expect(loaded.code).toBe(0)
    expect(loaded.err).toStartWith("[kyora-switch] switch gap not written (EACCES)\n[kyora-switch] switch invalidation not written (EACCES)\n[kyora-switch] switch history not written (EACCES)\n")
    expect(m.read(`${m.env.CODEX_HOME}/auth.json`)).toBe(m.read(m.slot("codex", "work", "auth.json")))
  } finally {
    chmodSync(m.slot(), 0o700)
  }
  expect(m.exists(m.slot(INVALID))).toBe(false)
  expect(m.read(m.slot("codex", ".switch-history.invalid"))).toBe("invalid\n")
  expect(readdirSync(m.slot("codex")).sort()).toEqual([".switch-history.invalid", ".switch.lock", "work"])
  await codexCounted({ work: 0 }, 1, { since: T + 1000, skipped: 1 })
})

test("a FIFO, a directory or a link at the history paths never hangs a switch or tokens, is not written through, and is named by its error alone", async () => {
  const elsewhere = m.write("elsewhere", "kept\n")
  const kinds: [string, (path: string) => unknown][] = [
    ["ELOOP", (path) => symlinkSync(elsewhere, path)],
    [process.platform === "win32" ? "EPERM" : "EISDIR", (path) => mkdirSync(path)],
    ["ENXIO", (path) => Bun.spawnSync(["mkfifo", path])],
  ]
  for (const [code, make] of kinds.slice(0, process.platform === "win32" ? 2 : 3)) {
    rmSync(m.slot(), { recursive: true, force: true })
    mkdirSync(m.slot(), { recursive: true })
    make(historyPath(m))
    make(gapsPath(m))
    // the error alone, in private mode or not: no path either way
    for (const flags of [[], ["--private"]]) {
      logIntoCodex(m, "work@x.dev", "RT")
      for (const args of [["save", "work"], ["load", "work"], ["clear"]]) {
        const run = await m.runWith(DEBUG, "codex", ...args, ...flags)
        expect([code, args[0], run.code, run.err]).toEqual([code, args[0], 0, failedWrites(code)])
      }
    }
    logIntoCodex(m, "work@x.dev", "RT")
    expect(await m.run("codex", "load", "work")).toMatchObject({ code: 0, err: "" })
    // neither can be read, and the provider is marked invalid: nothing is attributed
    codexUsed(T)
    await codexCounted({ work: 0 }, 1, { skipped: 3 })
  }
  expect(m.read(elsewhere)).toBe("kept\n")
}, 30_000)

// size

const SEGMENT = /^switch-history(\.gaps)?\.jsonl\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.segment$/
const segments = () => readdirSync(m.slot()).filter((name) => name.includes("segment")).sort()
const pad = (path: string, size: number) => appendFileSync(path, `${" ".repeat(size - statSync(path).size - 1)}\n`)
const uuid = (n: number) => `00000000-0000-0000-0000-00000000000${n}`

test("a file that a line would take to 15 MiB is set aside whole under a new name, and still read", async () => {
  putCodexSlot(m, "work", "work@x.dev", "WORK")
  const bytes = gapLine(Date.now(), "codex").length
  for (const path of [historyPath(m), gapsPath(m)]) m.write(path, path === gapsPath(m) ? gapLine(T - 1, "codex") : jsonl([{ provider: "codex", slot: "work", at: T, createdAt: 1 }]))
  codexUsed(T + 1000)
  pad(gapsPath(m), 15 * MiB - bytes - 1)
  expect((await m.run("codex", "load", "work")).code).toBe(0)
  expect(segments()).toEqual([])
  expect(statSync(gapsPath(m)).size).toBe(15 * MiB - 1)
  await codexCounted({ work: 1 }, 0, { since: T + 1000 })

  pad(historyPath(m), 15 * MiB)
  const [history, gaps] = [readFileSync(historyPath(m)), readFileSync(gapsPath(m))]
  expect((await m.run("codex", "load", "work")).code).toBe(0)
  const aside = segments()
  expect(aside.map((name) => SEGMENT.exec(name)?.[1])).toEqual([".gaps", undefined])
  expect(readFileSync(m.slot(aside[0]!)).equals(gaps)).toBe(true)
  expect(readFileSync(m.slot(aside[1]!)).equals(history)).toBe(true)
  expect([lines(gapsPath(m)).length, lines(historyPath(m)).length, m.mode(historyPath(m)), m.mode(gapsPath(m))]).toEqual([1, 1, 0o600, 0o600])
  await codexCounted({ work: 1 }, 0, { since: T + 1000 })
})

test("a file an older version let grow to 16 MiB is set aside too, below the size that makes it partial", async () => {
  claudeFixture(m)
  putCodexSlot(m, "work", "work@x.dev", "WORK")
  m.write(gapsPath(m), gapLine(T))
  for (const path of [historyPath(m), gapsPath(m)]) pad(path, 16 * MiB)
  expect((await m.run("codex", "load", "work")).code).toBe(0)
  expect(segments().map((name) => statSync(m.slot(name)).size)).toEqual([16 * MiB, 16 * MiB])
  await counted({ slots: { home: HOME, work: WORK }, unattributed: BEFORE })
})

for (const rotate of [false, true]) {
  test(`switches of several providers at once append whole lines${rotate ? ", and lose none while the files are set aside" : ""}`, async () => {
    logIntoCodex(m, "work@x.dev", "RT")
    m.write(`${m.env.XDG_DATA_HOME}/opencode/auth.json`, { "opencode-go": { type: "api", key: "fixture-go" } })
    logIntoGrok(m, { [ACCOUNT]: session("me@x.dev", "work") })
    m.write(historyPath(m), historyLine("claude", null, T))
    m.write(gapsPath(m), gapLine(T))
    for (const path of [historyPath(m), gapsPath(m)]) {
      // a lock an older version took on the file is not waited for
      m.write(`${path}.lock`, { pid: process.pid, at: Date.now() })
      if (rotate) pad(path, 16 * MiB)
    }
    const saves = ["codex", "opencode", "grok"].flatMap((provider) => ["a", "b", "c", "d"].map((slot) => [provider, slot] as const))
    const runs = await Promise.all(saves.map(([provider, slot]) => m.run(provider, "save", slot)))
    expect(runs.map((run) => run.code)).toEqual(saves.map(() => 0))

    const aside = segments()
    expect(aside.every((name) => SEGMENT.test(name))).toBe(true)
    expect([aside.some((name) => name.startsWith("switch-history.jsonl")), aside.some((name) => name.startsWith("switch-history.gaps"))]).toEqual([rotate, rotate])
    const written = (base: string) => readdirSync(m.slot()).filter((name) => name === base || (name.startsWith(`${base}.`) && name.endsWith(".segment"))).flatMap((name) => {
      expect(m.read(m.slot(name))).toEndWith("\n")
      return m.read(m.slot(name)).split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line))
    })
    expect(written("switch-history.jsonl").map((line) => `${line.provider} ${line.slot}`).sort()).toEqual(["claude null", ...saves.map((save) => save.join(" "))].sort())
    expect(written("switch-history.gaps.jsonl").map((line) => line.provider).sort()).toEqual(["claude", ...saves.map(([provider]) => provider)].sort())
    expect(JSON.parse((await m.run("tokens", "--local", "--json")).out).complete).toBe(true)
  }, 15_000)
}

test("a segment over 16 MiB is partial; over 32 MiB only its end is read, and what may be missing before that attributes nothing", async () => {
  claudeFixture(m)
  const segment = m.slot(`switch-history.jsonl.${uuid(0)}.segment`)
  const clear = historyLine("claude", null, T)
  const whole = { slots: { home: HOME, work: WORK }, unattributed: BEFORE } satisfies Local
  m.write(segment, `${" ".repeat(16 * MiB)}\n${clear}`)
  await counted({ ...whole, skipped: 1 })
  // the damaged line is before the part that is read
  m.write(segment, `{discarded\n${" ".repeat(32 * MiB)}\n${clear}`)
  await counted({ ...whole, skipped: 1 })
  m.write(segment, `{damaged\n${clear}`)
  await counted({ slots: { home: NONE, work: NONE }, unattributed: sum(BEFORE, WORK, HOME), skipped: 1 })
  // only a segment's own name is read
  rmSync(segment)
  for (const name of ["switch-history.jsonl.old", "switch-history.jsonl.1.segment", `switch-history.jsonl.${uuid(0)}.segment.tmp`]) m.write(m.slot(name), "{damaged\n")
  await counted(whole)
})

for (const gaps of [false, true]) {
  for (const retained of ["claude", "codex"] as const) {
    test(`${gaps ? "gap" : "history"} records lost before a ${retained} line leave an unknown stretch, from the last whole file to that line`, async () => {
      const path = claudeFixture(m)
      const row = (at: number, provider = "claude") => (gaps ? gapLine(at, provider) : `${JSON.stringify({ provider, slot: null, at })}\n`)
      m.write(historyPath(m), historyLine("claude", "work", T + 1000) + (gaps ? historyLine("claude", "work", T + 2500) : ""))
      const base = gaps ? gapsPath(m) : historyPath(m)
      m.write(`${base}.${uuid(1)}.segment`, gaps ? row(T + 2500) : historyLine("claude", "work", T + 2500))
      m.write(`${base}.${uuid(2)}.segment`, `${row(T + 3000)}${" ".repeat(32 * MiB)}\n${row(T + 4500, retained)}`)
      switched(m, "claude", "home", T + 3500, 2)
      switched(m, "claude", "home", T + 4900, 2)
      appendFileSync(path, jsonl([claudeReply("still-unknown", T + 4600, 11), claudeReply("recovered", T + 5000, 7)]))
      await counted({ slots: { home: [7, 0, 0, 0], work: WORK }, unattributed: sum(BEFORE, HOME, [11, 0, 0, 0]), skipped: 1 })
    })
  }
}
