import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { VmsClient } from "./api"
import { loadConfig } from "./config"
import { readCredentials, saveLogin } from "./credentials"
import { whoami } from "./login"
import { orgList, orgUse } from "./orgs"

/** `kyora vms org ls` / `org use` against a small fake kyora cloud: which stored token commands send */
const PERSONAL = "kyora_personal_000000000000000000000000000000"
const MINTED = "kyora_orgtoken_11111111111111111111111111111"

let home: string
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "kyora-vms-test-orgs-")) })
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

const credentials = () => join(home, ".config", "kyora", "credentials.json")
const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
  const log = console.log
  console.log = () => {}
  try {
    return await work()
  } finally {
    console.log = log
  }
}

test("whoami and org ls use a legacy login at the default API host", async () => {
  const origin = "https://cloud.kyora.sh"
  await saveLogin(credentials(), origin, { token: PERSONAL, login: "alice", url: origin, orgs: { acme: { token: MINTED, id: "usr_acme", login: "acme", actor: "alice" } }, use: "acme" })
  const current = await loadConfig({ HOME: home }, home)
  expect(current).toMatchObject({ url: "https://api.kyora.sh", key: MINTED, org: "acme", keySource: credentials() })
  const api = new VmsClient(current)
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    const me = url.endsWith("/me")
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${me ? MINTED : PERSONAL}`) return new Response(null, { status: 401 })
    return Response.json(me ? { kind: "org", login: "acme" } : { orgs: [] })
  }) as typeof fetch
  try {
    expect(await quietly(() => whoami(api, current, true))).toBe(0)
    expect(await quietly(() => orgList(api, current, true))).toBe(0)
    expect(calls).toEqual(["https://api.kyora.sh/v1/me", "https://api.kyora.sh/v1/orgs"])
    await quietly(() => orgUse(current, "personal", false))
    expect((await loadConfig({ HOME: home }, home)).key).toBe(PERSONAL)
    expect(Object.keys(await readCredentials(credentials()))).toEqual([origin])
  } finally {
    globalThis.fetch = original
  }
})
