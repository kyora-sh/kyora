import { afterAll, afterEach, beforeEach, expect } from "bun:test"
import { rm } from "node:fs/promises"
import { KEY, startFakeVmd, type FakeVmd } from "./fake-vmd"
import { baseEnv, cli, KYORA_ENTRY, tempDir, transcripts } from "./fixtures"

export let root: string
let vmd: FakeVmd

export function useKyora() {
  beforeEach(async () => {
    root = await tempDir("kyora-vms")
    vmd = await startFakeVmd()
  })

  afterEach(async () => {
    await vmd.stop()
    await rm(root, { recursive: true, force: true })
  })

  afterAll(() => {
    for (const text of transcripts) expect(text).not.toContain(KEY)
  })
}

export const kyora = (args: string[], cwd?: string) => cli(args, { cwd, env: baseEnv(vmd.url), entry: KYORA_ENTRY })
export const alias = (args: string[], cwd?: string) => cli(args, { cwd, env: baseEnv(vmd.url) })
