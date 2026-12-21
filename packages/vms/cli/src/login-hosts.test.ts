import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { VmsClient, type DevicePoll } from "./api"
import { DEFAULT_URL, LEGACY_CLOUD_URL } from "./client-config"
import { loadConfig } from "./config"
import { readCredentials, removeLogin, type StoredLogin } from "./credentials"
import { login } from "./login"
import { orgUse } from "./orgs"
import { tempDir, write } from "../test/support/fixtures"

let home: string
let printed: ReturnType<typeof spyOn>[]
beforeEach(async () => {
  home = await tempDir("login-hosts")
  printed = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})]
})
afterEach(async () => {
  for (const spy of printed) spy.mockRestore()
  await rm(home, { recursive: true, force: true })
})

const path = () => join(home, ".config/kyora/credentials.json")
const configFor = (url?: string) => loadConfig({ HOME: home, KYORA_VMS_URL: url }, home)
const keyAt = async (url?: string) => (await configFor(url)).key
const seed = (logins: Record<string, StoredLogin>) => write(home, ".config/kyora/credentials.json", JSON.stringify(logins))
const org = (name: string, actor: string) => ({ [name]: { token: `kyora_${actor}_${name}`, id: name, login: name, actor } })
const personal = (person: string, url: string, extra: Partial<StoredLogin> = {}): StoredLogin => ({ token: `kyora_${person}`, login: person, url, ...extra })

async function signIn(url: string, person: string, name?: string) {
  const poll: DevicePoll = name
    ? { status: "approved", token: `kyora_${person}_${name}`, login: name, expiresAt: null, org: { id: name, login: name }, actor: person }
    : { status: "approved", token: `kyora_${person}`, login: person, expiresAt: null }
  const api = { url, kind: async () => "platform", deviceStart: async () => ({ deviceCode: "d", userCode: "U", verifyUrl: "none", expiresIn: 60, interval: 1 }), devicePoll: async () => poll }
  await login(api as unknown as VmsClient, await configFor(url), true, name)
}

for (const [from, to] of [[LEGACY_CLOUD_URL, DEFAULT_URL], [DEFAULT_URL, LEGACY_CLOUD_URL]] as const) {
  test(`${from} to ${to}: one person's personal and org logins stay together`, async () => {
    await seed({ [from]: personal("alice", from, { use: "acme", orgs: org("acme", "alice") }) })
    expect(await keyAt(to)).toBe("kyora_alice_acme")
    await signIn(to, "alice", "bravo")
    expect(Object.keys(await readCredentials(path()))).toHaveLength(1)
    expect([await keyAt(from), await keyAt(to)]).toEqual(["kyora_alice_bravo", "kyora_alice_bravo"])
    await orgUse(await configFor(to), "acme", true)
    expect(await keyAt(from)).toBe("kyora_alice_acme")
    await signIn(to, "alice")
    expect(await keyAt(from)).toBe("kyora_alice")
    await orgUse(await configFor(from), "bravo", true)
    expect(await keyAt(to)).toBe("kyora_alice_bravo")
  })

  test(`${from} to ${to}: another person's login keeps none of the first one's tokens`, async () => {
    await seed({ [from]: personal("alice", from, { orgs: org("acme", "alice") }) })
    await signIn(to, "bob", "bravo")
    expect(await Bun.file(path()).text()).not.toContain("alice")
    await expect(orgUse(await configFor(to), "personal", true)).rejects.toThrow("no personal login")
    await signIn(to, "bob")
    expect([await keyAt(from), await keyAt(to)]).toEqual(["kyora_bob", "kyora_bob"])
  })
}

test("two people's entries stay apart, and logout removes both", async () => {
  const both = { [LEGACY_CLOUD_URL]: personal("alice", LEGACY_CLOUD_URL), [DEFAULT_URL]: personal("bob", DEFAULT_URL) }
  await seed(both)
  await signIn(DEFAULT_URL, "bob", "bravo")
  expect([await keyAt(LEGACY_CLOUD_URL), await keyAt()]).toEqual(["kyora_alice", "kyora_bob_bravo"])
  for (const url of [LEGACY_CLOUD_URL, DEFAULT_URL]) {
    await seed(both)
    expect(await removeLogin(path(), url)).toBe(true)
    expect(await readCredentials(path())).toEqual({})
  }
})

test("a new login is stored where older versions of the CLI read it", async () => {
  await signIn(DEFAULT_URL, "alice")
  expect(Object.keys(await readCredentials(path()))).toEqual([LEGACY_CLOUD_URL])
  expect(await keyAt()).toBe("kyora_alice")
})

describe("files with an entry for each host", () => {
  const [api, cloud] = [DEFAULT_URL, LEGACY_CLOUD_URL]

  for (const [here, there] of [[api, cloud], [cloud, api]] as const) {
    test.each([["alice", "alice"], ["alice", "bob"], ["bob", "bob"], ["?", "?"]])(`${here}: login and org use leave the other host's entry of %s, its org token by %s, alone`, async (name, actor) => {
      const other = personal(name, there, { expiresAt: "2020-01-01T00:00:00.000Z", use: "acme", orgs: org("acme", actor) })
      await seed({ [here]: personal("carol", here, { orgs: org("zed", "alice") }), [there]: other })
      await signIn(here, "alice", "bravo")
      await orgUse(await configFor(here), "zed", true)
      expect(await keyAt(here)).toBe("kyora_alice_zed")
      await expect(orgUse(await configFor(here), "personal", true)).rejects.toThrow("no personal login")
      await signIn(here, "alice")
      await orgUse(await configFor(here), "bravo", true)
      await orgUse(await configFor(here), "personal", true)
      expect(await keyAt(here)).toBe("kyora_alice")
      expect((await readCredentials(path()))[there]).toEqual(other)
    })
  }

  test("malformed names count as unknown", async () => {
    await write(home, ".config/kyora/credentials.json", JSON.stringify({ [api]: { ...personal("alice", api), orgs: { acme: { ...org("acme", "alice").acme, actor: 42 } } }, [cloud]: { ...personal("alice", cloud), login: 42 } }))
    await signIn(api, "alice", "bravo")
    expect(await keyAt()).toBe("kyora_alice_bravo")
  })
})

test("a login to another server keeps its org tokens as before", async () => {
  const url = "https://kyora.example.test"
  await seed({ [url]: personal("alice", url, { orgs: org("acme", "?") }) })
  await signIn(url, "alice")
  await orgUse(await configFor(url), "acme", true)
  expect(await keyAt(url)).toBe("kyora_?_acme")
})

test.each([[true, "both hosts"], [false, "one host, by an older version"]])("a logout while org use mints a token stands (%p: %s)", async (both) => {
  const left: Record<string, StoredLogin> = both ? {} : { [LEGACY_CLOUD_URL]: personal("alice", LEGACY_CLOUD_URL, { orgs: {} }) }
  await seed({ [DEFAULT_URL]: personal("alice", DEFAULT_URL), [LEGACY_CLOUD_URL]: personal("alice", LEGACY_CLOUD_URL) })
  const mint = spyOn(VmsClient.prototype, "orgToken").mockImplementation(async () => {
    if (both) await removeLogin(path(), DEFAULT_URL)
    else await seed(left)
    return { token: "kyora_late", org: { id: "acme", login: "acme" }, actor: "alice", expiresAt: null } as unknown as Awaited<ReturnType<VmsClient["orgToken"]>>
  })
  try {
    await expect(orgUse(await configFor(), "acme", true)).rejects.toThrow("changed meanwhile")
    expect(await readCredentials(path())).toEqual(left)
  } finally {
    mint.mockRestore()
  }
})
