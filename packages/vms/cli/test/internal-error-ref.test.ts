import { expect, test } from "bun:test"
import { failure, ID, notes, useScenarios } from "./support/scenario"

const scenario = useScenarios()

test("an internal error prints only a plain reference token", async () => {
  const valid = "8f0a1b2c3d4e5f60-AMS"
  for (const ref of [valid, undefined, "<script>", "x".repeat(65)]) {
    const { vms } = await scenario({ intercept: () => failure(500, "internal", "internal error", { ref }) })
    const result = await vms("rm", ID)
    expect(result.code).toBe(125)
    expect(notes(result.stderr)).toEqual([`destroy ${ID}: internal error${ref === valid ? ` (ref ${ref})` : ""}`])
  }
})

for (const failures of [0, 1, 2]) {
  test(`destroy after run with ${failures} failures retries once at most and warns only if still running`, async () => {
    const times: number[] = []
    const { server, vms } = await scenario({ intercept: route => {
      if (!route.startsWith("DELETE /v1/sandboxes/sb_")) return null
      times.push(Date.now())
      return times.length <= failures ? failure(500, "internal", "internal error", { ref: `r${times.length}` }) : null
    } })
    const result = await vms("run", "--no-git", "--json", "--", "true")
    expect(result.code, result.stderr).toBe(0)
    const id = server.execs[0]!.id
    expect(times).toHaveLength(failures ? 2 : 1)
    if (failures) expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1950)
    else expect(Date.now() - times[0]!).toBeLessThan(1000)
    expect(server.destroyed).toEqual(failures === 2 ? [] : [id])
    if (failures < 2) expect(result.stderr).toBe("")
    else {
      expect(result.stderr).toContain(`WARNING: sandbox ${id} is still running`)
      expect(result.stderr).toContain("(ref r1)")
      expect(result.stderr).toContain("(ref r2)")
      expect(result.stderr).toContain(`keeps running and billing until \`kyora vms rm ${id}\` stops it`)
    }
  }, 10_000)
}
