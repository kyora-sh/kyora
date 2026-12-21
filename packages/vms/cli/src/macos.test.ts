import { expect, test } from "bun:test"
import { type CreateSpec, type Sandbox } from "./api"

test("the library's types carry macos", () => {
  const spec: CreateSpec = { os: "macos" }
  const os: Sandbox["os"] = "macos"
  expect([spec.os, os]).toEqual(["macos", "macos"])
})
