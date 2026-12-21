import { expect, test } from "bun:test"
import { parseSupportArgs } from "./support"

test("support parses new, list, show and reply arguments and rejects incomplete commands", () => {
  expect(parseSupportArgs(["new", "--subject", "Raise my limit", "--category", "spend_limit", "--message", "Please raise it"]).values.category).toBe("spend_limit")
  expect(parseSupportArgs(["ls", "--json"]).values.json).toBe(true)
  expect(parseSupportArgs(["show", "sup_abc"]).positionals).toEqual(["show", "sup_abc"])
  expect(parseSupportArgs(["reply", "sup_abc", "--message", "Details"]).values.message).toBe("Details")
  expect(parseSupportArgs(["--help"]).values.help).toBe(true)
  for (const args of [[], ["new"], ["new", "--subject", "Hi", "--message", "Yo", "--category", "unknown"], ["ls", "extra"], ["show"], ["show", "../../admin"], ["reply", "sup_abc"], ["ls", "--message", "Hello"], ["reply", "sup_abc", "--subject", "No", "--message", "Hello"], ["new", "--subject", "x".repeat(201), "--message", "Hello"], ["reply", "sup_abc", "--message", "x".repeat(10_001)]]) expect(() => parseSupportArgs(args)).toThrow()
})

test("support accepts valid show cursors and rejects invalid or misplaced cursors", () => {
  for (const before of ["1", "2147483647"]) expect(parseSupportArgs(["show", "sup_abc", "--before", before]).values.before).toBe(before)
  for (const before of ["", "0", "-1", "abc", "1.5", "2147483648"]) expect(() => parseSupportArgs(["show", "sup_abc", "--before", before])).toThrow()
  for (const args of [["ls"], ["new", "--subject", "Hi", "--message", "Help"], ["reply", "sup_abc", "--message", "Details"]]) expect(() => parseSupportArgs([...args, "--before", "52"])).toThrow()
})
