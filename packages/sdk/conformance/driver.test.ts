import { expect, test } from "bun:test"
import { run } from "./driver.js"

for (const [fault, expected] of [
  ["method", "describe methods"],
  ["result", "health.json call 1 (health): Error: outcome: expected"],
  ["extra", "request 2: Error: expected no further request, got GET /v1/health"],
  ["missing", "request 1: expected GET /v1/health, got no request"],
  ["path", "request 1: Error: path: expected"],
] as const) {
  test(`rejects adapter fault: ${fault}`, async () => {
    await expect(run(`bun "${import.meta.dir}/fixtures/faulty.ts" ${fault}`, "health")).rejects.toThrow(expected)
  })
}
