import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readSnapshot, SwitchLockBusy, withSwitchLock, writeSnapshot } from "./store"
import type { Snapshot } from "./types"

let dir: string
const previous = process.env.KYORA_SWITCH_DIR

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kyora-switch-test-"))
  process.env.KYORA_SWITCH_DIR = dir
})

afterEach(async () => {
  if (previous === undefined) delete process.env.KYORA_SWITCH_DIR
  else process.env.KYORA_SWITCH_DIR = previous
  await rm(dir, { recursive: true, force: true })
})

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    provider: "codex",
    identity: { account: "me@example.com", plan: "pro" },
    files: { "auth.json": '{"tokens":{}}' },
    capturedAt: 1,
    ...overrides,
  }
}

test("a failed save leaves the slot as it was and nothing beside it, and a long slot name still saves", async () => {
  const name = "n".repeat(218)
  await writeSnapshot(name, snapshot())
  await expect(writeSnapshot(name, snapshot({ files: { "auth.json": "new", ["f".repeat(300)]: "too long" } }))).rejects.toThrow()
  expect((await readSnapshot("codex", name))!.files).toEqual({ "auth.json": '{"tokens":{}}' })
  await writeSnapshot(name, snapshot({ files: { "auth.json": "new" } }))
  expect((await readSnapshot("codex", name))!.files).toEqual({ "auth.json": "new" })
  expect(await readdir(join(dir, "codex"))).toEqual([name])
})

test("the slot lock lets one holder per provider in at a time, names the holder to one that gives up, and leaves no lock directory behind", async () => {
  expect(await withSwitchLock("claude", async () => withSwitchLock("claude", async () => "nested", 100))).toBe("nested")
  expect(await readdir(dir)).toEqual(["claude"])
  expect(await readdir(join(dir, "claude"))).toEqual([".switch.lock"])
  await mkdir(join(dir, "codex"))
  const order: string[] = []
  let release!: () => void
  const held = withSwitchLock("claude", async () => {
    order.push("first in")
    await new Promise<void>((resolve) => (release = resolve))
    order.push("first out")
  })
  await Bun.sleep(20)
  await expect(withSwitchLock("claude", async () => order.push("never"), 100)).rejects.toThrow(new RegExp(`another kyora-switch \\(pid ${process.pid}\\) is changing claude slots`))
  await expect(withSwitchLock("claude", async () => {}, 100)).rejects.toBeInstanceOf(SwitchLockBusy)
  await withSwitchLock("codex", async () => order.push("codex"))
  const second = withSwitchLock("claude", async () => order.push("second in"))
  await Bun.sleep(100)
  release()
  await Promise.all([held, second])
  expect(order).toEqual(["first in", "codex", "first out", "second in"])
})
