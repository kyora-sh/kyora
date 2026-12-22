import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeAgyLogin, refreshAgyLogin } from "./agy"

let dir: string
const VARS = ["ANTIGRAVITY_GEMINI_DIR", "KYORA_AGY_TOKEN_URL", "KYORA_AGY_USAGE_URL", "KYORA_AGY_OAUTH_CLIENT_SECRET", "KYORA_SWITCH_DIR"]
const previous = Object.fromEntries(VARS.map((name) => [name, process.env[name]]))
const servers: { stop: (force?: boolean) => void }[] = []

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")

/** an agy login as go-keyring stores it, with fake tokens only */
function login(name: string): string {
  return encodeAgyLogin({
    token: { access_token: `fake-access-${name}`, token_type: "Bearer", refresh_token: `fake-refresh-${name}`, expiry: "2099-01-01T10:00:00.123456789+02:00" },
    auth_method: "consumer",
    id_token: `${segment({ alg: "RS256" })}.${segment({ email: `${name}@example.test`, sub: `sub-${name}`, azp: "fake-client.apps.example", aud: "fake-client.apps.example" })}.fake-signature`,
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kyora-switch-agy-"))
  for (const name of VARS) delete process.env[name]
  process.env.KYORA_SWITCH_DIR = join(dir, "switch")
  process.env.ANTIGRAVITY_GEMINI_DIR = join(dir, "gemini")
})

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
  for (const name of VARS) {
    if (previous[name] === undefined) delete process.env[name]
    else process.env[name] = previous[name]
  }
  rmSync(dir, { recursive: true, force: true })
})

function tokenServer(answer: (form: URLSearchParams) => Response) {
  const forms: URLSearchParams[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const form = new URLSearchParams(await request.text())
      forms.push(form)
      return answer(form)
    },
  })
  servers.push(server)
  process.env.KYORA_AGY_TOKEN_URL = server.url.href
  return forms
}

test("refresh sends a configured client secret, and a client refusal without one says how to give it", async () => {
  const forms = tokenServer(() => Response.json({ error: "invalid_client" }, { status: 401 }))
  const refused = await refreshAgyLogin(login("work"))
  expect("failure" in refused && refused.failure).toContain("KYORA_AGY_OAUTH_CLIENT_SECRET")
  expect(forms[0]!.has("client_secret")).toBe(false)
  process.env.KYORA_AGY_OAUTH_CLIENT_SECRET = "fake-secret"
  const again = await refreshAgyLogin(login("work"))
  expect(forms[1]!.get("client_secret")).toBe("fake-secret")
  expect("failure" in again && again.failure).not.toContain("KYORA_AGY_OAUTH_CLIENT_SECRET")
  expect(JSON.stringify(again)).not.toContain("fake-refresh")
})
