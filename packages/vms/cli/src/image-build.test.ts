import { expect, test } from "bun:test"
import { renderLog } from "./image-build"

test("renderLog: sys lines, a phase's output, the result, and anything else as it came", () => {
  expect(renderLog(JSON.stringify({ stream: "sys", data: "pack done" }))).toEqual({ text: "==> pack done" })
  expect(renderLog(JSON.stringify({ phase: "npm", step: null, stream: "out", data: "added 1 package" }))).toEqual({ text: "[npm] added 1 package" })
  expect(renderLog('{"fsBytes": 4194304}')).toEqual({ text: null, result: { fsBytes: 4194304 } })
  expect(renderLog("not json")).toEqual({ text: "not json" })
})
