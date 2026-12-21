import { afterAll, afterEach, beforeEach, expect } from "bun:test"
import { rm } from "node:fs/promises"
import { KEY, startFakePlatform, startFakeVmd, type FakeVmd } from "./fake-vmd"
import { baseEnv, tempDir, transcripts } from "./fixtures"

export let root: string
export let vmd: FakeVmd

export function useCli() {
  beforeEach(async () => {
    root = await tempDir("e2e")
    vmd = await startFakeVmd()
  })

  afterEach(async () => {
    await vmd.stop()
    await rm(root, { recursive: true, force: true })
  })

  afterAll(() => {
    // nothing any test printed, success or failure, may contain the key
    expect(transcripts.length).toBeGreaterThan(0)
    for (const text of transcripts) expect(text).not.toContain(KEY)
  })
}

export async function useQueuedPlatform() {
  await vmd.stop()
  vmd = await startFakePlatform({ queueAhead: 1, createWarnings: ["egressAllow is ignored with network open"] })
}

export const env = (extra: Record<string, string | undefined> = {}) => baseEnv(vmd.url, extra)
