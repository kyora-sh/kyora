import { expect, test } from "bun:test"
import { join, sep } from "node:path"
import { useMachine } from "./support/machine"
import { startVendor } from "./support/vendor"

const m = useMachine()

const authPath = () => join(m.env.CODEX_HOME!, "auth.json")
const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`
const auth = (email: string) => JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: jwt({ email, "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } }), account_id: "acct-1" } })

test("the login is read from CODEX_HOME, else from ~/.codex", async () => {
  m.write(m.at("elsewhere", "auth.json"), auth("work@acme.dev"))
  const moved = await m.runWith({ CODEX_HOME: m.at("elsewhere") }, "doctor")
  expect(moved.code).toBe(0)
  expect(moved.out).toContain(`\ncodex: Codex\n  ${m.at("elsewhere", "auth.json")}\n  status:  work@acme.dev · pro\n  running: no\n  slots:   0\n`)
  const home = await m.runWith({ CODEX_HOME: undefined }, "doctor")
  expect(home.out).toContain(`\ncodex: Codex\n  ${join(m.env.HOME!, ".codex", "auth.json")}\n  status:  not logged in: run \`codex login\`\n`)
})

test("without auth.json there is no login to save", async () => {
  expect(await m.run("codex", "save", "work")).toMatchObject({ code: 2, out: "", err: "[kyora-switch] Codex is not logged in: run `codex login`\n" })
  expect(m.exists(m.slot("codex", "work"))).toBe(false)
})

test("save keeps the login as it is, and load writes it back byte for byte at 0600", async () => {
  m.write(authPath(), auth("work@acme.dev"), 0o644)
  expect(await m.run("codex", "save", "work")).toMatchObject({ code: 0, out: `saved codex "work": work@acme.dev · pro\n  ${m.slot("codex", "work")}\n`, err: "" })
  expect(m.json(m.slot("codex", "work", "slot.json"))).toMatchObject({ name: "work", provider: "codex", identity: { account: "work@acme.dev", plan: "pro" } })
  expect(m.read(m.slot("codex", "work", "auth.json"))).toBe(auth("work@acme.dev"))
  expect(m.mode(m.slot("codex", "work", "auth.json"))).toBe(0o600)

  m.write(authPath(), auth("home@me.dev"), 0o644)
  const loaded = await m.run("codex", "load", "work")
  expect(loaded).toMatchObject({ code: 0, out: 'codex → "work": work@acme.dev · pro\n' })
  expect(loaded.err).toStartWith(`[kyora-switch] the login you just replaced (home@me.dev · pro) was in no slot; it is in ${m.slot("backups", "codex")}${sep}`)
  expect(m.read(authPath())).toBe(auth("work@acme.dev"))
  expect(m.mode(authPath())).toBe(0o600)
})

test("a corrupt auth.json is reported, never skipped", async () => {
  m.write(authPath(), "{not json")
  expect(await m.run("codex", "save", "work")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${authPath()} is not valid JSON\n` })
  expect(m.read(authPath())).toBe("{not json")
})

test("a slot with no auth file is not loaded, and the live login stays", async () => {
  m.putSlot("codex", "empty", { account: "work@acme.dev" })
  m.write(authPath(), auth("home@me.dev"))
  const refused = await m.run("codex", "load", "empty")
  expect(refused).toMatchObject({ code: 2, out: "" })
  expect(refused.err.replace(/(backups[\\/]codex[\\/])\S+/, "$1<stamp>")).toBe(`[kyora-switch] the login you just replaced (home@me.dev · pro) was in no slot; it is in ${m.slot("backups", "codex")}${sep}<stamp>\n[kyora-switch] slot has no Codex credentials\n`)
  expect(m.read(authPath())).toBe(auth("home@me.dev"))
})

test("clear removes auth.json and nothing else, and has nothing to do the second time", async () => {
  m.write(authPath(), auth("work@acme.dev"))
  m.write(`${m.env.CODEX_HOME}/config.toml`, 'model = "gpt-5.6-luna"\n')
  await m.run("codex", "save", "work")
  expect(await m.run("codex", "clear")).toMatchObject({
    code: 0,
    out: "codex signed out locally: work@acme.dev · pro\n  the account keeps its session, so a saved slot still loads; run `codex login` for another one\n",
    err: "",
  })
  expect(m.exists(authPath())).toBe(false)
  expect(m.read(`${m.env.CODEX_HOME}/config.toml`)).toBe('model = "gpt-5.6-luna"\n')

  expect(await m.run("codex", "clear")).toMatchObject({ code: 0, out: "codex is already signed out: run `codex login`\n", err: "" })
  expect(m.exists(authPath())).toBe(false)
})

test("usage asks ChatGPT with the login's own token and account, and reads the expiry out of the token", async () => {
  const vendor = startVendor(() => Response.json({ rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_at: 4_070_908_800 } } }))
  try {
    m.env.KYORA_CODEX_USAGE_URL = `${vendor.url}/usage`
    const token = jwt({ exp: 1789000000 })
    m.write(authPath(), { tokens: { access_token: token, account_id: "acct-1", id_token: "h..s" } })
    expect(JSON.parse((await m.run("codex", "usage", "--json")).out)).toEqual({
      codex: [{
        provider: "codex",
        slot: null,
        account: "acct-1",
        live: true,
        quota: { remainingPct: 70, detail: "5h 30% used", windows: [{ label: "5h", usedPct: 30, resetsAt: 4_070_908_800_000 }] },
        expiresAt: 1789000000000,
        renewal: "Codex renews it when it next runs",
        note: "not saved to a slot",
      }],
    })
    expect(vendor.seen).toHaveLength(1)
    expect(vendor.seen[0]).toMatchObject({ method: "GET", path: "/usage", body: "", headers: { authorization: `Bearer ${token}`, "chatgpt-account-id": "acct-1", accept: "application/json" } })
  } finally {
    vendor.stop()
  }
})

test("an expired access token is named with who renews it; one that is no JWT has no expiry", async () => {
  m.write(authPath(), { tokens: { access_token: jwt({ exp: Math.floor(Date.now() / 1000) - 7200 }), account_id: "acct-1" } })
  expect(await m.run("codex", "usage")).toMatchObject({
    code: 0,
    out: "* live  acct-1\n        access token expired 2h ago; Codex renews it when it next runs\n        not saved to a slot\n",
  })
  m.write(authPath(), { tokens: { access_token: "nope", account_id: "a" } })
  const [row] = JSON.parse((await m.run("codex", "usage", "--json")).out).codex
  expect(row).toEqual({ provider: "codex", slot: null, account: "a", live: true, quota: null, note: "not saved to a slot" })
  expect((await m.run("codex", "usage")).out).toBe("* live  a\n        no quota reported\n        not saved to a slot\n")
})
