import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { useMachine } from "./support/machine"

const m = useMachine()

const jwt = (payload: object) => `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`
const key = (value: string) => ({ type: "api", key: value })
const named = (credential: string) => `key …${credential.slice(-4)} #${createHash("sha256").update(credential).digest("hex").slice(0, 8)}`

const codexAuth = (auth: unknown) => m.write(`${m.env.CODEX_HOME}/auth.json`, JSON.stringify(auth))
const opencodeAuth = (auth: unknown) => m.write(`${m.env.XDG_DATA_HOME}/opencode/auth.json`, JSON.stringify(auth))

function claudeAccount(oauthAccount: object): void {
  m.write(`${m.env.CLAUDE_CONFIG_DIR}/.credentials.json`, { claudeAiOauth: { accessToken: "fake-access", refreshToken: "fake-refresh" } })
  m.write(`${m.env.CLAUDE_CONFIG_DIR}/.claude.json`, { oauthAccount, userID: "u1" })
}

/** the login `status` finds for a provider: its --json identity, and its line for people */
async function identified(provider: string): Promise<{ identity: unknown; line: string | undefined }> {
  const rows = JSON.parse((await m.run("status", "--json")).out) as { provider: string; identity: unknown }[]
  const lines = (await m.run("status")).out.split("\n")
  return { identity: rows.find((row) => row.provider === provider)!.identity, line: lines.find((line) => line.startsWith(provider)) }
}

test("a Codex login is named by the account and plan in its id token", async () => {
  codexAuth({ OPENAI_API_KEY: null, tokens: { id_token: jwt({ email: "me@example.com", "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: "acct-1" } }), account_id: "acct-1" } })
  expect(await identified("codex")).toEqual({ identity: { account: "me@example.com", plan: "pro" }, line: "codex    me@example.com · pro  (no slot)" })
})

test("an id token is read as base64url without padding", async () => {
  const token = jwt({ email: "a@b.co", "https://api.openai.com/auth": { chatgpt_plan_type: "???~~~ é" } })
  const payload = token.split(".")[1]!
  expect([payload.includes("-"), payload.includes("_"), payload.length % 4 !== 0]).toEqual([true, true, true])
  codexAuth({ tokens: { id_token: token } })
  expect((await identified("codex")).identity).toEqual({ account: "a@b.co", plan: "???~~~ é" })
})

test("a Codex login without an email falls back to its account id, and says when it is an API key", async () => {
  codexAuth({ OPENAI_API_KEY: "sk-test", tokens: { account_id: "acct-2" } })
  expect(await identified("codex")).toEqual({ identity: { account: "acct-2", plan: "api key" }, line: "codex    acct-2 · api key  (no slot)" })
  codexAuth({ tokens: { id_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-claimed" } }), account_id: "acct-2" } })
  expect((await identified("codex")).identity).toEqual({ account: "acct-claimed" })
})

test("a Codex login that names nobody, or whose id token is garbage, is an unknown account and never a crash", async () => {
  for (const auth of [null, ...["broken", "not-a-jwt", "a.!!!.c", ""].map((id_token) => ({ tokens: { id_token } }))]) {
    codexAuth(auth)
    expect(await identified("codex")).toEqual({ identity: {}, line: "codex    unknown account  (no slot)" })
  }
})

test("a Claude login is named by the oauthAccount of .claude.json", async () => {
  claudeAccount({ emailAddress: "me@work.dev", organizationName: "Acme", seatTier: "max", billingType: "team" })
  expect(await identified("claude")).toEqual({ identity: { account: "me@work.dev", org: "Acme", plan: "max" }, line: "claude   me@work.dev · Acme · max  (no slot)" })
})

test("a Claude login without an email falls back to its account uuid, and without a seat tier to its billing", async () => {
  claudeAccount({ accountUuid: "uuid-1", billingType: "team" })
  expect(await identified("claude")).toEqual({ identity: { account: "uuid-1", plan: "team" }, line: "claude   uuid-1 · team  (no slot)" })
})

test("an OpenCode login is named by its Go key, or Zen's when there is no Go entry", async () => {
  opencodeAuth({ "opencode-go": key("sk-go-test-1234") })
  expect(await identified("opencode")).toEqual({ identity: { account: "key …1234 #e5a6a941", plan: "Go" }, line: "opencode key …1234 #e5a6a941 · Go  (no slot)" })
  opencodeAuth({ opencode: key("sk-zen-test-9876") })
  expect((await identified("opencode")).identity).toEqual({ account: named("sk-zen-test-9876"), plan: "Zen" })
  opencodeAuth({ opencode: key("sk-zen-test-9876"), "opencode-go": key("sk-go-test-1234") })
  expect((await identified("opencode")).identity).toEqual({ account: named("sk-go-test-1234"), plan: "Go + Zen" })
})

test("an OpenCode login without a key is named by its account id, else is an unknown account", async () => {
  opencodeAuth({ "opencode-go": { type: "api" } })
  expect(await identified("opencode")).toEqual({ identity: { plan: "Go" }, line: "opencode unknown account · Go  (no slot)" })
  opencodeAuth({ "opencode-go": { type: "oauth", accountId: "acct-5678" } })
  expect((await identified("opencode")).identity).toEqual({ account: named("acct-5678"), plan: "Go" })
})

test("no output and no slot.json carries more of an OpenCode key than its last four characters", async () => {
  opencodeAuth({ "opencode-go": key("sk-secret-middle-abcd") })
  const shown = [await m.run("opencode", "save", "work"), await m.run("status"), await m.run("status", "--json"), await m.run("opencode", "list", "--json"), await m.run("opencode", "usage"), await m.run("opencode", "sync")]
  for (const { all } of shown) {
    expect(all).toContain("…abcd")
    expect(all).not.toMatch(/secret|middle/)
  }
  expect(m.read(m.slot("opencode", "work", "slot.json"))).not.toMatch(/secret|middle/)
})

test("OpenCode keys that share their last four characters are two accounts", async () => {
  opencodeAuth({ "opencode-go": key("sk-go-first-abcd") })
  await m.run("opencode", "save", "first")
  opencodeAuth({ "opencode-go": key("sk-go-second-abcd") })
  expect((await m.run("opencode", "sync")).out).toBe(`opencode ${named("sk-go-second-abcd")} · Go is in no slot; save it first\n`)
  await m.run("opencode", "save", "second")
  expect((await m.run("opencode", "list")).out).toBe(`first    ${named("sk-go-first-abcd")} · Go\nsecond   ${named("sk-go-second-abcd")} · Go  (active)\n`)
  expect(m.json(m.slot("opencode", "first", "auth.json"))).toEqual({ "opencode-go": key("sk-go-first-abcd") })
})
