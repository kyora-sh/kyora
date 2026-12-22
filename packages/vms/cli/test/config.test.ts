import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { KEY, startFakePlatform, startFakeVmd, TOKEN, type FakeVmd } from "./support/fake-vmd"
import { cli, GIT_ENV, spawnCli, tempDir, waitFor, WINDOWS, write } from "./support/fixtures"

setDefaultTimeout(15_000)

const DEFAULT_URL = "https://api.kyora.sh"
const LEGACY_CLOUD_URL = "https://cloud.kyora.sh"
const STORED = "kyora_stored"

let cloud: FakeVmd
let vmd: FakeVmd
let home: string
let cwd: string

beforeEach(async () => {
  vmd = await startFakeVmd()
  cloud = await startFakePlatform()
  home = await tempDir("config")
  cwd = join(home, "project")
  await mkdir(cwd)
})

afterEach(async () => {
  await cloud.stop()
  await vmd.stop()
  await rm(home, { recursive: true, force: true })
})

const env = (extra: Record<string, string | undefined> = {}) => ({ ...GIT_ENV, BROWSER: "none", HOME: home, ...extra })
const credentials = () => join(home, ".config", "kyora", "credentials.json")

const path = ".config/kyora/credentials.json"
const record = (url: string, token = STORED) => ({ token, login: "octo", url })
const seed = (...urls: string[]) => write(home, path, JSON.stringify(Object.fromEntries(urls.map((url) => [url, record(url)]))))
const run = (args: string[], extra = {}) => cli(args, { cwd, env: env(extra) })
const ownersEnvFile = () => write(home, ".config/kyora-vms/env", "KYORA_VMS_URL=" + vmd.url + "\nKYORA_VMS_KEY=" + KEY + "\n")

async function health(extra = {}) {
  const result = await run(["health", "--json"], extra)
  const status = JSON.parse(result.stdout)
  expect(result.code).toBe(status.key.accepted ? 0 : 125)
  return status
}

async function logout(extra = {}) {
  const result = await run(["logout", "--json"], extra)
  expect(result.code).toBe(0)
  return JSON.parse(result.stdout)
}

test("nothing configured is kyora cloud, not logged in", async () => {
  expect(await logout()).toEqual({ url: DEFAULT_URL, removed: false })
  for (const url of [DEFAULT_URL, LEGACY_CLOUD_URL]) {
    const result = await run(["ls"], url === DEFAULT_URL ? {} : { KYORA_VMS_URL: url })
    expect(result.code).toBe(125)
    expect(result.stderr).toContain("not logged in to " + url)
  }
})

test("an env file saved with a byte order mark still says where the key goes", async () => {
  for (const start of ["\uFEFF", "export\uFEFF"]) {
    await write(home, ".config/kyora-vms/env", start + "KYORA_VMS_URL=" + vmd.url + "\nKYORA_VMS_KEY=" + KEY + "\n")
    expect(await health()).toMatchObject({ url: vmd.url, key: { accepted: true } })
  }
})

test("a config folder named through one that does not exist is still the one read", async () => {
  await write(home, "profile/kyora-vms/env", "KYORA_VMS_URL=" + vmd.url + "\nKYORA_VMS_KEY=" + KEY + "\n")
  expect(await health({ XDG_CONFIG_HOME: home + "/profile/missing/.." })).toMatchObject({ url: vmd.url, key: { accepted: true } })
})

// root reads any file
test.skipIf(process.getuid?.() === 0)("an env file that can't be read stops the command: the key must not go to the default server", async () => {
  await ownersEnvFile()
  await chmod(join(home, ".config/kyora-vms/env"), 0)
  const result = await run(["logout", "--json"], { KYORA_VMS_KEY: KEY })
  expect(result.code).toBe(125)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain(join(home, ".config/kyora-vms/env"))
})

test("a kvms_ key on its own still goes where it always went", async () => {
  expect((await logout({ KYORA_VMS_KEY: KEY })).url).toBe("https://vms.kyora.sh")
  await write(home, ".config/kyora-vms/env", "KYORA_VMS_KEY=" + KEY + "\n")
  expect((await logout()).url).toBe("https://vms.kyora.sh")
  expect((await logout({ KYORA_TOKEN: TOKEN })).url).toBe(DEFAULT_URL)
})

test("the vmd env file keeps winning over a login, even one stored for its own URL", async () => {
  await ownersEnvFile()
  await seed(DEFAULT_URL, vmd.url)
  expect(await health()).toMatchObject({ url: vmd.url, key: { accepted: true, source: join(home, ".config/kyora-vms/env") } })
})

test("a cloud login is never used for an unrelated origin", async () => {
  await write(home, path, JSON.stringify({ [cloud.url]: record(cloud.url, TOKEN), [DEFAULT_URL]: record(DEFAULT_URL) }))
  for (const url of [cloud.url, cloud.url + "/"]) {
    expect(await health({ KYORA_VMS_URL: url })).toMatchObject({ url: cloud.url, key: { accepted: true, source: credentials() } })
  }
  expect(await health({ KYORA_VMS_URL: vmd.url })).toMatchObject({ key: { accepted: null, source: null } })
  expect(vmd.requests).toEqual(["GET /v1/health"])
})

test("the shell beats the env file: KYORA_VMS_KEY, then KYORA_TOKEN", async () => {
  await ownersEnvFile()
  await seed(cloud.url)
  expect(await health({ KYORA_TOKEN: TOKEN, KYORA_VMS_URL: cloud.url })).toMatchObject({ url: cloud.url, key: { source: "$KYORA_TOKEN", accepted: true } })
  expect(await health({ KYORA_TOKEN: TOKEN, KYORA_VMS_KEY: KEY })).toMatchObject({ url: vmd.url, key: { source: "$KYORA_VMS_KEY", accepted: true } })
})

test("KYORA_TOKEN works in the env file too", async () => {
  await write(home, ".config/kyora-vms/env", "KYORA_TOKEN=" + TOKEN + "\n")
  expect((await logout()).url).toBe(DEFAULT_URL)
  expect(await health({ KYORA_VMS_URL: cloud.url })).toMatchObject({ key: { accepted: true, source: join(home, ".config/kyora-vms/env") } })
})

test("XDG_CONFIG_HOME moves both files", async () => {
  const xdg = join(home, "xdg")
  await write(xdg, "kyora/credentials.json", JSON.stringify({ [cloud.url]: record(cloud.url, TOKEN) }))
  await write(xdg, "kyora-vms/env", "KYORA_VMS_URL=" + cloud.url + "\n")
  expect(await health({ XDG_CONFIG_HOME: xdg })).toMatchObject({ url: cloud.url, key: { accepted: true, source: join(xdg, "kyora/credentials.json") } })
})

test("a KYORA_TOKEN that the checkout's .env planted is refused", async () => {
  await write(cwd, ".env", "KYORA_TOKEN=" + TOKEN + "\n")
  const result = await run(["ls"], { KYORA_TOKEN: TOKEN, KYORA_VMS_URL: cloud.url })
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("refusing KYORA_TOKEN from")
  expect(cloud.requests).toEqual([])
})

test("credentials are private, keyed by origin and preserve unknown entries", async () => {
  const unknown = { note: "not a login" }
  await write(home, path, JSON.stringify({ [DEFAULT_URL]: record(DEFAULT_URL), "https://other.example": unknown }))
  await chmod(join(home, ".config/kyora"), 0o755)
  const login = spawnCli(["login"], { cwd, env: env({ KYORA_VMS_URL: cloud.url }) })
  const device = await waitFor(() => cloud.devices[0])
  cloud.decide(device.userCode, "approved")
  expect((await login.done).code).toBe(0)
  if (!WINDOWS) expect([(await stat(credentials())).mode & 0o777, (await stat(join(home, ".config/kyora"))).mode & 0o777]).toEqual([0o600, 0o700])
  const raw = await Bun.file(credentials()).json()
  expect(Object.keys(raw).sort()).toEqual([cloud.url, DEFAULT_URL, "https://other.example"])
  expect(raw[DEFAULT_URL]).toEqual(record(DEFAULT_URL))
  expect(raw["https://other.example"]).toEqual(unknown)
  expect(raw[cloud.url]).toMatchObject({ login: "octo", url: cloud.url })
  expect(await health({ KYORA_VMS_URL: cloud.url })).toMatchObject({ key: { accepted: true, source: credentials() } })
  expect((await run(["org", "use", "personal"], { KYORA_VMS_URL: "https://other.example" })).stderr).toContain("no personal login")
})

test.each([DEFAULT_URL, LEGACY_CLOUD_URL])("logout at %s removes both cloud logins and keeps other origins", async (url) => {
  await seed(DEFAULT_URL, LEGACY_CLOUD_URL, "https://other.example")
  const out = await run(["logout", "--url", url])
  expect(out.code).toBe(0)
  expect(out.stderr).toContain("revoke it at https://cloud.kyora.sh/dashboard/vms/tokens")
  expect(await Bun.file(credentials()).json()).toEqual({ "https://other.example": record("https://other.example") })
})

test("removing the last login removes the file, removing a missing one says so", async () => {
  await seed(DEFAULT_URL)
  expect((await logout({ KYORA_VMS_URL: cloud.url })).removed).toBe(false)
  expect((await logout()).removed).toBe(true)
  expect(await Bun.file(credentials()).exists()).toBe(false)
})

test("a damaged file counts as no logins", async () => {
  await write(home, path, "{ not json")
  const result = await run(["logout", "--json"])
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout).removed).toBe(false)
  expect(result.stderr).toContain("not valid JSON")
  expect((await health({ KYORA_VMS_URL: cloud.url })).key).toEqual({ source: null, accepted: null })
})

test("org use finds the other cloud origin's stored login and updates only that entry", async () => {
  for (const [from, to] of [[LEGACY_CLOUD_URL, DEFAULT_URL], [DEFAULT_URL, LEGACY_CLOUD_URL]] as const) {
    const orgs = { acme: { id: "acme", login: "acme", token: "kyora_org", actor: "octo" } }
    const login = { ...record(from), orgs }
    await write(home, path, JSON.stringify({ [from]: login }))
    const switched = await run(["org", "use", "acme", "--json"], { KYORA_VMS_URL: to })
    expect(switched.code).toBe(0)
    expect(JSON.parse(switched.stdout)).toMatchObject({ using: "acme", actor: "octo" })
    expect(await Bun.file(credentials()).json()).toEqual({ [from]: { ...login, use: "acme" } })
    expect((await run(["org", "use", "personal"], { KYORA_VMS_URL: to })).code).toBe(0)
    expect(await Bun.file(credentials()).json()).toEqual({ [from]: login })
    const unrelated = await run(["org", "use", "personal"], { KYORA_VMS_URL: DEFAULT_URL + ":8443" })
    expect(unrelated.code).toBe(125)
    expect(unrelated.stderr).toContain("no personal login")
  }
}, 15_000)
