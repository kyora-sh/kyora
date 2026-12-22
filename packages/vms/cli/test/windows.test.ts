import { expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import { startFakePlatform } from "./support/fake-vmd"
import { cli, makeRepo, platformEnv, sh, write } from "./support/fixtures"
import { calls, root, server, useWindows } from "./support/windows"

setDefaultTimeout(30_000)
useWindows()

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

test("the created sandbox carries its os", async () => {
  const result = await run(["create", "--os", "windows", "--json"])
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout).os).toBe("windows")
})

test("a Windows push refuses case collisions across all shards before sending parts, Linux accepts both", async () => {
  const cloud = await startFakePlatform()
  try {
    await write(root, "src/Readme.md", "one\n")
    await write(root, "src/README.md", "one\n")
    sh(["git", "init", "-q"], root)
    sh(["git", "config", "core.ignorecase", "false"], root)
    sh(["git", "update-index", "--add", "src/Readme.md", "src/README.md"], root)
    const env = platformEnv(cloud.url)
    const id = (await cli(["create"], { cwd: root, env })).stdout.trim()
    const push = (shards: number) => cli(["push", id, root, "--shards", String(shards), "--json"], { cwd: root, env })
    cloud.options.uploadOs = "windows"
    for (const shards of [1, 2]) {
      const result = await push(shards)
      expect(result.code).toBe(125)
      expect(result.stderr).toContain("src/Readme.md and src/README.md are one name on Windows")
    }
    expect(cloud.requests.filter((request) => request.includes("/parts/") || request.endsWith("/complete"))).toEqual([])
    delete cloud.options.uploadOs
    cloud.requests.length = 0
    const result = await push(2)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).shards).toBe(2)
    expect(cloud.requests.filter((request) => !request.includes("/uploads"))).toEqual([])
  } finally {
    await cloud.stop()
  }
})

for (const code of ["macos_not_enabled", "windows_not_enabled"]) {
  test(`${code} says to leave out --os, not that --network open is refused`, async () => {
    const refusing = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: code, message: "not enabled for this account" }, { status: 403 }) })
    try {
      const result = await cli(["create", "--os", "windows"], { cwd: root, env: platformEnv(refusing.url.origin) })
      expect(result.code).toBe(125)
      expect(result.stderr).toContain("not enabled for this account")
      expect(result.stderr).toContain("leave out --os for a Linux sandbox")
      expect(result.stderr).not.toContain("--network open")
    } finally {
      refusing.stop(true)
    }
  })
}
