import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test"
import type { Server } from "bun"
import { lstat, rm } from "node:fs/promises"
import { join } from "node:path"
import { WindowsNames } from "../../shared/windows-names"
import { type Sandbox, VmsClient } from "./api"
import type { Listing } from "./pack"
import { startFakePlatform, TOKEN } from "./testing/fake-vmd"
import { cli, makeRepo, platformEnv, tempDir, write } from "./testing/fixtures"
import { push } from "./transfer"

setDefaultTimeout(30_000)

let root: string
let server: Server<unknown>
const calls: Array<{ method: string; path: string; body: unknown }> = []

beforeEach(async () => {
  root = await tempDir("windows")
  calls.length = 0
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    const body = request.method === "POST" ? await request.json() : null
    calls.push({ method: request.method, path, body })
    if (path === "/v1/sandboxes" && request.method === "POST") {
      return Response.json({ id: "sb_win", name: "win", status: "running", os: "windows", network: "open", image: "windows-ci", vcpus: 4, memoryMb: 16384, diskGb: 150, createdAt: "2026-11-28T00:00:00.000Z", expiresAt: null }, { status: 201 })
    }
    return Response.json({ error: "not_found", message: "no such route" }, { status: 404 })
  } })
})
afterEach(async () => { server.stop(true); await rm(root, { recursive: true, force: true }) })
const run = (args: string[], env: Record<string, string> = {}) => cli(args, { cwd: root, env: platformEnv(server.url.toString(), { HOME: root, ...env }) })

test("create --os windows asks for a Windows sandbox and leaves a Linux KYORA_VMS_IMAGE out", async () => {
  const result = await run(["create", "--os", "windows"], { KYORA_VMS_IMAGE: "desktop" })
  expect(result.code).toBe(0)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/sandboxes", body: { os: "windows" } })
  expect((calls[0]!.body as Record<string, unknown>).image).toBeUndefined()
  calls.length = 0
  expect((await run(["create", "--os", "windows", "--cpus", "8", "--memory", "32G", "--image", "windows-ci"])).code).toBe(0)
  expect(calls[0]!.body).toMatchObject({ os: "windows", vcpus: 8, memoryMb: 32768, image: "windows-ci" })
})

test("Windows accepts the desktop image and a 4/12G machine", async () => {
  const result = await run(["create", "--os", "windows", "--cpus", "4", "--memory", "12G", "--image", "windows-desktop"])
  expect(result.code).toBe(0)
  expect(calls[0]!.body).toMatchObject({ os: "windows", vcpus: 4, memoryMb: 12288, image: "windows-desktop" })
})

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

test("--os takes linux, macos or windows", async () => {
  const bad = await run(["create", "--os", "darwin"])
  expect(bad.code).not.toBe(0)
  expect(bad.stderr).toContain("--os is linux, macos or windows")
  const linux = await run(["create", "--os", "linux"])
  expect(linux.code).toBe(0)
  expect((calls.at(-1)!.body as Record<string, unknown>).os).toBeUndefined()
})

test("run --os windows uploads the tree, runs the command and brings --out back, as on Linux", async () => {
  const cloud = await startFakePlatform()
  try {
    const repo = await makeRepo(root)
    const result = await cli(["run", "--os", "windows", "--out", "target/release/app.exe", "--", "sh", "-c", "mkdir -p target/release && cp src/main.rs target/release/app.exe"], { cwd: repo, env: platformEnv(cloud.url, { HOME: root, KYORA_VMS_IMAGE: "desktop" }) })
    expect(result.code).toBe(0)
    expect(cloud.created).toHaveLength(1)
    expect(cloud.created[0]).toMatchObject({ os: "windows" })
    expect(cloud.created[0]!.image).toBeUndefined()
    expect(await Bun.file(join(repo, "target/release/app.exe")).text()).toBe('fn main() { println!("hi") }\n')
  } finally {
    await cloud.stop()
  }
})

test("run --os windows refuses what a Windows guest can't take before it creates anything", async () => {
  await write(root, "tree/ok.txt", "ok\n")
  await write(root, "tree/logs/12:30.txt", "noon\n")
  for (const [args, said] of [
    [["--dir", "tree", "--no-git"], "logs/12:30.txt"],
    [["--out", "/tmp/app.exe"], "--out /tmp/app.exe: a Windows sandbox has files under /work only"],
    [["--out", "target\\app.exe"], "target\\app.exe: write it with /"],
    [["--cwd", "/tmp"], "--cwd /tmp: a Windows sandbox has no /tmp"],
    [["--git"], "--git sets up .git with sh, which a Windows sandbox doesn't have"],
  ] as const) {
    const refused = await run(["run", "--os", "windows", ...args, "--", "cmd", "/c", "dir"])
    expect([args, refused.code === 0, calls]).toEqual([args, false, []])
    expect(refused.stderr).toContain(said)
  }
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
