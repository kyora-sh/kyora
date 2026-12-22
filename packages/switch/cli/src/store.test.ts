import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SwitchLockBusy, withSwitchLock } from "./store"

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
