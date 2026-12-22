import { expect, test } from "bun:test"
import { sameFiles } from "./sync"
import type { Snapshot } from "./types"

function snapshot(account: string, token: string): Snapshot {
  return {
    provider: "codex",
    identity: { account, plan: "pro" },
    files: { "auth.json": JSON.stringify({ tokens: { access_token: token } }) },
    capturedAt: 1,
  }
}

test("sameFiles compares contents regardless of key order", () => {
  const a: Snapshot = { ...snapshot("a", "t"), files: { "x.json": "1", "y.json": "2" } }
  const b: Snapshot = { ...snapshot("a", "t"), files: { "y.json": "2", "x.json": "1" } }
  expect(sameFiles(a, b)).toBe(true)
  expect(sameFiles(a, { ...b, files: { "y.json": "2", "x.json": "9" } })).toBe(false)
  expect(sameFiles(a, { ...b, files: { "x.json": "1" } })).toBe(false)
})
