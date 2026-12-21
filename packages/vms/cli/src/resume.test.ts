import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { startFakeVmd, type FakeVmd } from "../test/support/fake-vmd"
import { baseEnv, makeRepo, waitFor } from "../test/support/fixtures"
import { expected, FAST, root, spawnRaw, useResume } from "../test/support/resume"
import { formatBytes } from "./units"

setDefaultTimeout(40_000)
useResume()

describe("what the break leaves", () => {
  let vmd: FakeVmd
  const env = (extra: Record<string, string | undefined> = {}) => baseEnv(vmd.url, { ...FAST, ...extra })

  beforeEach(async () => {
    vmd = await startFakeVmd()
  })

  afterEach(async () => {
    await vmd.stop()
  })

  test("output the sandbox no longer holds is a gap: said on stderr, and the rest carries on", async () => {
    // cut right after the first line, before the burst
    vmd.options.cutAfter = [3]
    vmd.options.keepBytes = 1_000
    // the reattach only comes once the command is done: all but the last 1000 bytes of each stream are gone by then
    vmd.options.attach = async () => {
      await waitFor(() => [...vmd.commands.values()][0]?.exit, 15_000, "the command to finish")
      return null
    }
    const script = "echo head; sleep 0.3; i=0; while [ $i -lt 300 ]; do printf 'line %04d of the build\\n' $i; i=$((i+1)); done"
    const repo = await makeRepo(root)
    const result = await spawnRaw(["run", "--", "sh", "-c", script], env(), repo).done
    const want = expected(script).stdout

    expect(result.code).toBe(0)
    const head = result.stdout.subarray(0, result.stdout.length - 1_000)
    expect(want.subarray(0, head.length).equals(head)).toBe(true)
    expect(result.stdout.subarray(-1_000).equals(want.subarray(-1_000))).toBe(true)
    const lost = want.length - result.stdout.length
    expect(lost).toBeGreaterThan(4_000)
    expect(result.stdout.subarray(0, 5).toString()).toBe("head\n")
    expect(result.stderr).toContain(`[kyora-vms] ${formatBytes(lost)} of the command's stdout were dropped while nobody was attached`)
    expect(result.stderr).not.toContain("never arrived")
  })
})
