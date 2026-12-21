import { expect, setDefaultTimeout, test } from "bun:test"
import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { WindowsNames } from "../../shared/windows-names"
import { type Sandbox, VmsClient } from "./api"
import type { Listing } from "./pack"
import { startFakePlatform, TOKEN } from "../test/support/fake-vmd"
import { write } from "../test/support/fixtures"
import { root, server, useWindows } from "../test/support/windows"
import { push } from "./transfer"

setDefaultTimeout(30_000)
useWindows()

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

test("the client's sandbox carries its os", async () => {
  const made: Sandbox = await new VmsClient({ url: server.url.toString(), key: "kyora_test" }).create({ os: "windows" })
  const os: "macos" | "windows" | undefined = made.os
  expect(os).toBe("windows")
})

test("a push to a Windows sandbox refuses two names that differ only in case before it sends a part, in shards or not; a Linux one takes both and is asked nothing more", async () => {
  const cloud = await startFakePlatform()
  try {
    await write(root, "one.txt", "one\n")
    const abs = join(root, "one.txt")
    const stats = await lstat(abs)
    const listing: Listing = { mode: "walk", bytes: 2 * stats.size, entries: ["src/Readme.md", "src/README.md"].map((rel) => ({ rel, abs, stats })) }
    const api = new VmsClient({ url: cloud.url, key: TOKEN })
    const { id } = await api.create({})
    cloud.options.uploadOs = "windows"
    for (const shards of [1, 2]) await expect(push(api, id, listing, "/work", { shards })).rejects.toThrow("src/README.md and src/Readme.md are one name on Windows")
    expect(cloud.requests.filter((request) => request.includes("/parts/") || request.endsWith("/complete"))).toEqual([])
    delete cloud.options.uploadOs
    cloud.requests.length = 0
    expect((await push(api, id, listing, "/work", { shards: 2 })).shards).toBe(2)
    expect(cloud.requests.filter((request) => !request.includes("/uploads"))).toEqual([])
  } finally {
    await cloud.stop()
  }
})

for (const code of ["macos_not_enabled", "windows_not_enabled"]) {
  test(`${code} says to leave out --os, not that --network open is refused`, async () => {
    const refusing = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: code, message: "not enabled for this account" }, { status: 403 }) })
    try {
      const error = await new VmsClient({ url: refusing.url.toString(), key: "kyora_test" }).create({ os: "windows" }).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ status: 403, code })
      expect((error as Error).message).toContain("leave out --os for a Linux sandbox")
      expect((error as Error).message).not.toContain("--network open")
    } finally {
      refusing.stop(true)
    }
  })
}

test("a restore takes no os", () => {
  type RestoreSpec = NonNullable<Parameters<VmsClient["restore"]>[1]>
  // @ts-expect-error the snapshot's own os boots
  const spec: RestoreSpec = { os: "windows" }
  expect(Object.keys(spec)).toEqual(["os"])
})
