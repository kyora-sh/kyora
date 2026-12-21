import { afterEach, beforeEach, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { startFakePlatform, type FakeVmd } from "./support/fake-vmd"
import { cli, platformEnv, spawnCli, tempDir, waitFor, write } from "./support/fixtures"

let home: string
let cloud: FakeVmd
beforeEach(async () => {
  home = await tempDir("login-hosts")
  cloud = await startFakePlatform()
})
afterEach(async () => {
  await cloud.stop()
  await rm(home, { recursive: true, force: true })
})

const env = () => platformEnv(cloud.url, { KYORA_TOKEN: undefined, HOME: home })
const path = ".config/kyora/credentials.json"
const run = (...args: string[]) => cli(args, { env: env(), cwd: home })

test("a login to another server keeps its org tokens as before", async () => {
  const token = "kyora_?_acme"
  await write(home, path, JSON.stringify({ [cloud.url]: { url: cloud.url, login: "octo", token: "kyora_octo", orgs: { acme: { token, id: "acme", login: "acme", actor: "?" } } } }))
  const login = spawnCli(["login"], { env: env(), cwd: home })
  const device = await waitFor(() => cloud.devices[0])
  cloud.decide(device.userCode, "approved")
  expect((await login.done).code).toBe(0)
  expect((await run("org", "use", "acme")).code).toBe(0)
  expect((await Bun.file(join(home, path)).json())[cloud.url]).toMatchObject({ login: "octo", use: "acme", orgs: { acme: { token } } })
  cloud.tokens.add(token)
  const sent: (string | null)[] = []
  cloud.options.respond = (request) => {
    sent.push(request.headers.get("authorization"))
    return null
  }
  expect((await run("whoami")).code).toBe(0)
  expect(sent).toEqual(["Bearer " + token])
}, 15_000)

test.each([true, false])("logout while org use mints a token stands, another origin still present %p", async (other) => {
  const left = other ? { "https://other.example": { token: "kyora_alice", url: "https://other.example", login: "alice" } } : {}
  await write(home, path, JSON.stringify({ ...left, [cloud.url]: { url: cloud.url, token: "kyora_alice", login: "alice" } }))
  cloud.tokens.add("kyora_alice")
  let loggedOut = false
  cloud.options.respond = async (_, url) => {
    if (url.pathname !== "/v1/orgs/acme/tokens") return null
    loggedOut = (await run("logout")).code === 0
    return Response.json({ token: "kyora_late", org: { id: "acme", login: "acme" }, actor: "alice", expiresAt: null })
  }
  const result = await run("org", "use", "acme")
  expect(loggedOut).toBe(true)
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("changed meanwhile")
  const file = Bun.file(join(home, path))
  if (other) expect(await file.json()).toEqual(left)
  else expect(await file.exists()).toBe(false)
})
