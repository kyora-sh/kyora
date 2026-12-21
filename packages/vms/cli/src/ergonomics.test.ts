import { expect, test } from "bun:test"
import type { Sandbox } from "./api"
import { friendlyName, resolveSandbox, shortIds, validName } from "./names"

const box = (id: string, name?: string) => ({ id, name } as Sandbox)

test("names validate and generated names are friendly", () => {
  for (const name of ["brisk-otter", "a", "a".repeat(32), "a-0"]) expect(validName(name)).toBe(name)
  for (const name of ["", "UPPER", "with_space", "a".repeat(33), "a.b", "a/b"]) expect(() => validName(name)).toThrow("name must")
  for (let i = 0; i < 100; i++) expect(friendlyName()).toMatch(/^[a-z]+-[a-z]+$/)
})

test("resolution: exact name/id, unique prefixes, ambiguity and missing", () => {
  const sandboxes = [box("sb_abc111", "brisk-otter"), box("sb_abc222", "calm-fox"), box("sb_def333")]
  expect(resolveSandbox(sandboxes, "brisk-otter")).toBe(sandboxes[0]!)
  expect(resolveSandbox(sandboxes, "sb_abc111")).toBe(sandboxes[0]!)
  expect(resolveSandbox(sandboxes, "sb_def")).toBe(sandboxes[2]!)
  expect(() => resolveSandbox(sandboxes, "sb_abc")).toThrow("brisk-otter  sb_abc111\n  calm-fox  sb_abc222")
  expect(() => resolveSandbox(sandboxes, "missing")).toThrow("no sandbox")
  expect(() => resolveSandbox(sandboxes, "")).toThrow("must not be empty")
  const ids = shortIds(sandboxes)
  expect(new Set(ids).size).toBe(3)
  ids.forEach((id, i) => expect(resolveSandbox(sandboxes, id)).toBe(sandboxes[i]!))
})
