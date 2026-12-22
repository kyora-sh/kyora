import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readSnapshot, withSwitchLock, writeSnapshot } from "../store"
import { syncLiveSlot } from "../sync"
import { GROK_DEFAULT_SCOPE, grokProvider } from "./grok"

let dir: string
const VARS = ["GROK_HOME", "GROK_AUTH_PATH", "GROK_AUTH", "XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "GROK_OIDC_ISSUER", "GROK_OIDC_CLIENT_ID", "GROK_OAUTH2_ISSUER", "GROK_OAUTH2_CLIENT_ID", "KYORA_SWITCH_DIR", "KYORA_GROK_TOKEN_URL", "KYORA_GROK_USAGE_URL"]
const previous = Object.fromEntries(VARS.map((name) => [name, process.env[name]]))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kyora-switch-grok-"))
  for (const name of VARS) delete process.env[name]
  process.env.GROK_HOME = join(dir, "grok")
  process.env.KYORA_SWITCH_DIR = join(dir, "slots")
})

afterEach(async () => {
  for (const name of VARS) {
    if (previous[name] === undefined) delete process.env[name]
    else process.env[name] = previous[name]
  }
  await rm(dir, { recursive: true, force: true })
})

async function seed(token: string): Promise<void> {
  const entry = { key: `fake-session-${token}`, auth_mode: "oidc", create_time: "2026-10-01T00:00:00Z", user_id: "user-a", email: "a@acme.dev", refresh_token: `fake-refresh-${token}`, oidc_issuer: "https://auth.x.ai" }
  await mkdir(join(dir, "grok"), { recursive: true })
  await writeFile(join(dir, "grok", "auth.json"), JSON.stringify({ [GROK_DEFAULT_SCOPE]: entry }))
}

const refreshTokenOf = async (name: string) => JSON.parse((await readSnapshot("grok", name))!.files["auth.json"]!)[GROK_DEFAULT_SCOPE].refresh_token

/** what `sync` prints this state as takes a minute's wait to see from outside; test/grok.test.ts has the read commands */
test("a sync that cannot take the slots leaves the live login's copy to the next one, and says so", async () => {
  await seed("a")
  await writeSnapshot("a", (await grokProvider.capture())!)
  await seed("a2")
  let release!: () => void
  const holding = withSwitchLock("grok", () => new Promise<void>((resolve) => (release = resolve)))
  try {
    const state = await syncLiveSlot(grokProvider, 100)
    expect(state.busy).toBe(true)
    expect(state.synced).toBeNull()
    expect(await refreshTokenOf("a")).toBe("fake-refresh-a")
  } finally {
    release()
    await holding
  }
  expect((await syncLiveSlot(grokProvider)).synced).toBe("a")
  expect(await refreshTokenOf("a")).toBe("fake-refresh-a2")
})
