import { expect, test } from "bun:test"
import { useMachine, type Env } from "./support/machine"

const m = useMachine()

/** the scope xAI's own Grok Build client keeps its login under in auth.json */
const GROK_SCOPE = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"
const grokLogin = (extra: object) => ({ [GROK_SCOPE]: { key: "fake-key", auth_mode: "oidc", user_id: "u1", create_time: "2026-10-01T00:00:00Z", email: "work@example.test", ...extra } })
const settings = {
  claude: () => `${m.env.CLAUDE_CONFIG_DIR}/settings.json`,
  muse: () => `${m.env.XDG_CONFIG_HOME}/muse/settings.json`,
  grok: () => `${m.env.GROK_HOME}/config.toml`,
  agy: () => `${m.env.ANTIGRAVITY_GEMINI_DIR}/antigravity-cli/settings.json`,
}
const AGY_TERMS = " · interactions per the Antigravity terms, toggle: /config in agy"
const CLAUDE_TRAINING = " · training: account setting, not readable locally"

/** what `status --json` says of a provider's data collection */
async function collected(provider: string, env: Env = {}): Promise<{ training: string; telemetry: string; detail: string }> {
  const rows = JSON.parse((await m.runWith(env, "status", "--json")).out) as { provider: string; dataCollection: { training: string; telemetry: string; detail: string } }[]
  return rows.find((row) => row.provider === provider)!.dataCollection
}

test("status prints every provider's data collection under its login, with nothing set", async () => {
  expect(await m.run("status")).toMatchObject({
    code: 0,
    out: [
      "claude   not logged in: run `claude` and use /login",
      `         data collection: telemetry on (default; DISABLE_TELEMETRY unset)${CLAUDE_TRAINING}`,
      "codex    not logged in: run `codex login`",
      "         data collection: training: account setting (chatgpt.com data controls), not readable locally",
      "opencode not logged in: run `opencode auth login` and pick OpenCode Go",
      "         data collection: no local setting: the model provider's terms apply",
      "muse     not logged in: run `muse login`",
      "         data collection: contributor mode unset, Muse's default (~/.config/muse/settings.json)",
      "grok     not logged in: run `grok login`",
      "         data collection: training: no login · telemetry on (default; [features] telemetry unset)",
      "agy      not logged in: run `agy` and sign in",
      `         data collection: telemetry on (default; enableTelemetry unset in ~/.gemini/antigravity-cli/settings.json)${AGY_TERMS}`,
      "",
    ].join("\n"),
    err: "",
  })
})

test("agy: telemetry is on while enableTelemetry is unset, and follows it once set", async () => {
  expect(await collected("agy")).toEqual({ training: "unknown", telemetry: "on", detail: `telemetry on (default; enableTelemetry unset in ~/.gemini/antigravity-cli/settings.json)${AGY_TERMS}` })
  m.write(settings.agy(), { enableTelemetry: false })
  expect(await collected("agy")).toEqual({ training: "unknown", telemetry: "off", detail: `telemetry off (enableTelemetry in ~/.gemini/antigravity-cli/settings.json)${AGY_TERMS}` })
  m.write(settings.agy(), { enableTelemetry: true })
  expect(await collected("agy")).toEqual({ training: "unknown", telemetry: "on", detail: `telemetry on (enableTelemetry in ~/.gemini/antigravity-cli/settings.json)${AGY_TERMS}` })
  m.write(settings.agy(), { enableTelemetry: "false" })
  expect(await collected("agy")).toEqual({ training: "unknown", telemetry: "unknown", detail: `telemetry unknown (unexpected value; enableTelemetry in ~/.gemini/antigravity-cli/settings.json)${AGY_TERMS}` })
})

test("agy's settings follow an absolute ANTIGRAVITY_GEMINI_DIR only, and a path outside HOME is shown whole", async () => {
  const absolute = await collected("agy", { ANTIGRAVITY_GEMINI_DIR: m.at("gem") })
  expect(absolute.detail).toStartWith(`telemetry on (default; enableTelemetry unset in ${m.at("gem", "antigravity-cli", "settings.json")})`)
  for (const ANTIGRAVITY_GEMINI_DIR of ["relative", "", undefined]) {
    expect((await collected("agy", { ANTIGRAVITY_GEMINI_DIR })).detail).toStartWith("telemetry on (default; enableTelemetry unset in ~/.gemini/antigravity-cli/settings.json)")
  }
})

test("grok: training is the login's own choice", async () => {
  const live = async (extra: object) => {
    m.write(`${m.env.GROK_HOME}/auth.json`, grokLogin(extra))
    return await collected("grok")
  }
  const telemetry = " · telemetry on (default; [features] telemetry unset)"
  expect(await live({ coding_data_retention_opt_out: true })).toEqual({ training: "opted-out", telemetry: "on", detail: `training opted out (account, auth.json)${telemetry}` })
  expect(await live({ coding_data_retention_opt_out: false })).toEqual({ training: "opted-in", telemetry: "on", detail: `training opted in (account, auth.json)${telemetry}` })
  expect(await live({ is_zdr: true, coding_data_retention_opt_out: false })).toEqual({ training: "opted-out", telemetry: "on", detail: `ZDR (account, auth.json)${telemetry}` })
  expect(await live({})).toEqual({ training: "unknown", telemetry: "on", detail: `training: not recorded in this login${telemetry}` })
})

test("grok: telemetry follows config.toml, then GROK_TELEMETRY_ENABLED, then DISABLE_TELEMETRY", async () => {
  const none = { training: "unknown", telemetry: "off" }
  expect(await collected("grok", { DISABLE_TELEMETRY: "1" })).toEqual({ ...none, detail: "training: no login · telemetry off (DISABLE_TELEMETRY)" })
  expect(await collected("grok", { DISABLE_TELEMETRY: "0" })).toMatchObject({ telemetry: "on" })
  expect(await collected("grok", { GROK_TELEMETRY_ENABLED: "0", DISABLE_TELEMETRY: "" })).toEqual({ ...none, detail: "training: no login · telemetry off (GROK_TELEMETRY_ENABLED)" })
  expect(await collected("grok", { GROK_TELEMETRY_ENABLED: "1", DISABLE_TELEMETRY: "1" })).toEqual({ ...none, telemetry: "on", detail: "training: no login · telemetry on (GROK_TELEMETRY_ENABLED)" })
  m.write(settings.grok(), "[features]\ntelemetry = false\n")
  expect(await collected("grok", { GROK_TELEMETRY_ENABLED: "1" })).toEqual({ ...none, detail: "training: no login · telemetry off ([features] telemetry)" })
})

test("claude: telemetry is off through either variable, in the environment or settings.json", async () => {
  expect(await collected("claude", { DISABLE_TELEMETRY: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "false" })).toEqual({ training: "unknown", telemetry: "on", detail: `telemetry on (default; DISABLE_TELEMETRY unset)${CLAUDE_TRAINING}` })
  expect(await collected("claude", { DISABLE_TELEMETRY: "1" })).toEqual({ training: "unknown", telemetry: "off", detail: `telemetry off (DISABLE_TELEMETRY)${CLAUDE_TRAINING}` })
  m.write(settings.claude(), { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } })
  expect(await collected("claude")).toEqual({ training: "unknown", telemetry: "off", detail: `telemetry off (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC)${CLAUDE_TRAINING}` })
})

test("a settings file that is there but cannot be read is unknown, never the default", async () => {
  m.write(settings.agy(), '{"enableTelemetry": false,')
  m.write(settings.claude(), "{not json")
  m.write(settings.muse(), "[1]")
  m.write(settings.grok(), "[features\n")
  const status = await m.run("status")
  expect(status.code).toBe(0)
  expect(status.out.split("\n").filter((line) => line.includes("data collection:"))).toEqual([
    `         data collection: telemetry unknown (~/.claude/settings.json unreadable)${CLAUDE_TRAINING}`,
    "         data collection: training: account setting (chatgpt.com data controls), not readable locally",
    "         data collection: no local setting: the model provider's terms apply",
    "         data collection: contributor mode unknown (~/.config/muse/settings.json unreadable)",
    "         data collection: training: no login · telemetry unknown (config.toml unreadable)",
    `         data collection: telemetry unknown (~/.gemini/antigravity-cli/settings.json unreadable)${AGY_TERMS}`,
  ])
  for (const provider of ["claude", "muse", "grok", "agy"]) expect(await collected(provider)).toMatchObject({ training: "unknown", telemetry: "unknown" })
})

test("muse reads contributor mode; codex and opencode keep nothing locally", async () => {
  expect(await collected("muse")).toEqual({ training: "unknown", telemetry: "unknown", detail: "contributor mode unset, Muse's default (~/.config/muse/settings.json)" })
  m.write(settings.muse(), { contributor_mode_enabled: false })
  expect(await collected("muse")).toEqual({ training: "opted-out", telemetry: "unknown", detail: "contributor mode off (~/.config/muse/settings.json)" })
  m.write(settings.muse(), { contributor_mode_enabled: true })
  expect(await collected("muse")).toEqual({ training: "opted-in", telemetry: "unknown", detail: "contributor mode on (~/.config/muse/settings.json)" })
  expect(await collected("codex")).toEqual({ training: "unknown", telemetry: "unknown", detail: "training: account setting (chatgpt.com data controls), not readable locally" })
  expect(await collected("opencode")).toEqual({ training: "unknown", telemetry: "unknown", detail: "no local setting: the model provider's terms apply" })
})

test("grok list shows each slot's own training choice", async () => {
  const slot = (name: string, extra: object) => m.putSlot("grok", name, { account: `${name}@example.test` }, { "auth.json": grokLogin({ email: `${name}@example.test`, ...extra }) })
  slot("out", { coding_data_retention_opt_out: true })
  slot("in", { coding_data_retention_opt_out: false })
  slot("plain", {})
  expect(await m.run("grok", "list")).toMatchObject({
    code: 0,
    out: ["in       in@example.test  training opted in", "out      out@example.test  training opted out", "plain    plain@example.test", ""].join("\n"),
  })
})
