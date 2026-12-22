import { beforeEach, expect, test } from "bun:test"
import { mkdirSync, readdirSync, rmSync } from "node:fs"
import { useMachine } from "./support/machine"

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

test("`private on` persists (0600 settings), --reveal shows once, `private off` restores the old output exactly", async () => {
  const before = (await list()).out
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
  expect([true, false]).toContain(m.json(settings()).private)
  expect(m.mode(settings())).toBe(0o600)
  expect(readdirSync(m.slot()).filter((name) => name.includes("settings"))).toEqual(["settings.json"])
})
