import { expect, test } from "bun:test"
import { WindowsNames } from "../../shared/windows-names"
import type { Sandbox, VmsClient } from "./api"

test("Windows rejects device names, ambiguous directories and file-directory conflicts", () => {
  for (const name of ["NUL.txt", "a/con/b", "COM1", "aux .txt", "LPT².log", "a/prn", "a/.. /b"]) {
    expect(new WindowsNames().fault(name, false)).not.toBeNull()
  }
  for (const name of ["COM10", "console", "null", "src/main.rs", "dir/NULfile.txt"]) {
    expect(new WindowsNames().fault(name, false)).toBeNull()
  }
  for (const [first, second] of [["Docs/a", "docs/b"], ["Docs", "Docs/file"], ["Docs/file", "Docs"]] as const) {
    const names = new WindowsNames()
    expect(names.fault(first, false)).toBeNull()
    expect(names.fault(second, false)).not.toBeNull()
  }
  const names = new WindowsNames()
  expect(names.fault("Docs/a", false)).toBeNull()
  expect(names.fault("Docs/b", false)).toBeNull()
  expect(names.fault("Docs/", true)).toBeNull()
  expect(names.fault("docs/", true)).not.toBeNull()
})

test("the sandbox os type and restore spec", () => {
  const sandbox: Pick<Sandbox, "os"> = { os: "windows" }
  const os: "macos" | "windows" | undefined = sandbox.os
  expect(os).toBe("windows")
  type RestoreSpec = NonNullable<Parameters<VmsClient["restore"]>[1]>
  // @ts-expect-error the snapshot's own os boots
  const spec: RestoreSpec = { os: "windows" }
  expect(Object.keys(spec)).toEqual(["os"])
})
