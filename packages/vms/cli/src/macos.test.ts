import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { type CreateSpec, type Sandbox } from "./api"
import { startFakePlatform, type FakeVmd } from "./testing/fake-vmd"
import { cli, makeRepo, platformEnv, tempDir } from "./testing/fixtures"

setDefaultTimeout(30_000)

let root: string
let cloud: FakeVmd

beforeEach(async () => {
  root = await tempDir("macos")
  cloud = await startFakePlatform()
})
afterEach(async () => {
  await cloud.stop()
  await rm(root, { recursive: true, force: true })
})

const env = (extra: Record<string, string> = {}) => platformEnv(cloud.url, { HOME: root, ...extra })

test("create --os macos asks for a macOS sandbox and leaves a Linux KYORA_VMS_IMAGE out", async () => {
  const result = await cli(["create", "--os", "macos"], { cwd: root, env: env({ KYORA_VMS_IMAGE: "desktop" }) })
  expect(result.code).toBe(0)
  expect(cloud.created).toHaveLength(1)
  expect(cloud.created[0]).toMatchObject({ os: "macos" })
  expect(cloud.created[0]!.image).toBeUndefined()
  expect((await cli(["create", "--os", "macos", "--cpus", "12", "--memory", "32G"], { cwd: root, env: env() })).code).toBe(0)
  expect(cloud.created[1]).toMatchObject({ os: "macos", vcpus: 12, memoryMb: 32768 })
})

test("a kyora.image.lock pinning an account image named macos-15 never turns --os macos --image macos-15 into it", async () => {
  await Bun.write(join(root, "kyora.image.lock"), JSON.stringify({ version: 1, images: { "macos-15": { ref: "macos-15@1", digest: `sha256:${"0".repeat(64)}` } } }))
  const result = await cli(["create", "--os", "macos", "--image", "macos-15"], { cwd: root, env: env() })
  expect(result.code).toBe(0)
  expect(cloud.created[0]).toMatchObject({ os: "macos", image: "macos-15" })
})

test("run --os macos uploads the tree, runs the command and brings --out back, as on Linux", async () => {
  const repo = await makeRepo(root)
  const result = await cli(["run", "--os", "macos", "--out", "target/release/app", "--", "sh", "-c", "mkdir -p target/release && cp src/main.rs target/release/app"], { cwd: repo, env: env({ KYORA_VMS_IMAGE: "desktop" }) })
  expect(result.code).toBe(0)
  expect(cloud.created).toHaveLength(1)
  expect(cloud.created[0]).toMatchObject({ os: "macos" })
  expect(cloud.created[0]!.image).toBeUndefined()
  expect(await Bun.file(join(repo, "target/release/app")).text()).toBe('fn main() { println!("hi") }\n')
  expect(cloud.requests.filter((request) => request.startsWith("GET /v1/sandboxes/") && request.endsWith("/files"))).toHaveLength(1)
})

test("the library's types carry macos", () => {
  const spec: CreateSpec = { os: "macos" }
  const os: Sandbox["os"] = "macos"
  expect([spec.os, os]).toEqual(["macos", "macos"])
})
