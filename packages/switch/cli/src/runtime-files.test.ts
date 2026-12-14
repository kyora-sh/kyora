import { expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "./fsx"

test("concurrent saves use separate private files and replace whole documents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kyora-switch-save-"))
  try {
    const path = join(dir, "settings.json")
    const contents = Array.from({ length: 10 }, (_, index) => JSON.stringify({ index }))
    const results = await Promise.allSettled(contents.map((text) => writeFileAtomic(path, text)))
    expect(results.every((result) => result.status === "fulfilled")).toBe(true)
    expect(contents).toContain(await readFile(path, "utf8"))
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(await readdir(dir)).toEqual(["settings.json"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("slot changes still exclude one another when native flock is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kyora-switch-lock-"))
  try {
    const script = `import { mock } from "bun:test"
      import { mkdir } from "node:fs/promises"
      const runtime = await import("./runtime.ts")
      mock.module("./runtime.ts", () => ({ ...runtime, loadFlock: () => null }))
      const { withSwitchLock, SwitchLockBusy } = await import("./store.ts")
      await mkdir(process.env.KYORA_SWITCH_DIR + "/claude")
      let entered, release
      const started = new Promise((resolve) => entered = resolve)
      const held = withSwitchLock("claude", () => new Promise((resolve) => { release = resolve; entered() }))
      await started
      let busy = false
      try { await withSwitchLock("claude", async () => {}, 50) } catch (error) { busy = error instanceof SwitchLockBusy }
      release()
      await held
      if (!busy) process.exit(1)`
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: import.meta.dir, env: { ...process.env, KYORA_SWITCH_DIR: dir }, stdout: "ignore", stderr: "pipe",
    })
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("oversized Keychain writes fail before starting a process", () => {
  const modulePath = join(import.meta.dir, "keychain.ts")
  const script = `import { keychainWrite, KeychainTooLarge } from ${JSON.stringify(modulePath)}
    try { await keychainWrite("x".repeat(4096), "fixture", "fixture") }
    catch (error) { if (error instanceof KeychainTooLarge) process.exit(0) }
    process.exit(1)`
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    env: { PATH: "/nonexistent", NODE_ENV: "test" },
    stdout: "ignore",
    stderr: "ignore",
  })
  expect(result.exitCode).toBe(0)
})
