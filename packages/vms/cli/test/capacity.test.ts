import { expect, test } from "bun:test"
import { failure, notes, useScenarios } from "./support/scenario"

const scenario = useScenarios()

for (const [code, hint] of [
  ["no_capacity", "no capacity is available for that right now; `kyora vms regions` shows the room in each region; ask for less or retry later"],
  ["unschedulable", "the requested size exceeds available capacity, so waiting would not help; ask for less (--cpus, --memory, --disk)"],
  ["queue_limit", "you already have that many creates waiting for capacity; let them finish or stop some"],
  ["queue_full", "the queue for capacity is full; retry in a minute"],
  ["region_unavailable", "capacity is unavailable in that region; `kyora vms regions` lists the regions; --region global uses capacity in any region"],
]) {
  test(`${code} retains its capacity remedy`, async () => {
    for (const extra of [{}, { retryable: true }]) {
      const { vms } = await scenario({ intercept: () => failure(503, code!, "capacity unavailable", extra) })
      const result = await vms("ls")
      expect(result.code).toBe(125)
      expect(notes(result.stderr)).toEqual([`list sandboxes: capacity unavailable; ${hint}`])
    }
  })
}

test("a final refusal keeps its own advice without the capacity hint", async () => {
  const message = "a lifetime of 36000 s is unavailable here (longest: 8h); choose a shorter --ttl"
  const { vms } = await scenario({ intercept: () => failure(503, "no_capacity", message, { retryable: false }) })
  const result = await vms("ls")
  expect(result.code).toBe(125)
  expect(notes(result.stderr)).toEqual([`list sandboxes: ${message}`])
})
