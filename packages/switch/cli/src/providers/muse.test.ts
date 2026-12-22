import { expect, test } from "bun:test"
import { keychainSupported } from "../keychain"
import { readStableMusePair } from "./muse"

test("the keychain is unreachable from tests, whatever directory they run in", () => {
  expect(keychainSupported()).toBe(false)
})

test("capture pair is stable on the first try", async () => {
  let files = 0
  const pair = await readStableMusePair(async () => { files++; return "file-a" }, async () => "blob-a", true)
  expect(pair).toEqual({ text: "file-a", blob: "blob-a" })
  expect(files).toBe(2)
})

test("capture pair without keychain support reads the file once", async () => {
  let files = 0
  const pair = await readStableMusePair(async () => { files++; return "file-a" }, async () => { throw new Error("must not be called") }, false)
  expect(pair).toEqual({ text: "file-a", blob: null })
  expect(files).toBe(1)
})
