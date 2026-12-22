import { afterEach, beforeEach, expect, test } from "bun:test"
import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { credentials } from "./support/claude"
import { PROGRAM } from "./support/command"
import { cloudOwned, fingerprint, jwt } from "./support/login"
import { LOCK_FILE, useMachine } from "./support/machine"
import { startVendor, type Vendor } from "./support/vendor"

const m = useMachine()

const HELP = `kyora-switch: hot-swap Claude Code, Codex, OpenCode, Muse, Grok Build and Antigravity logins

usage:
  kyora-switch claude save <slot>       store the Claude account you are logged into
  kyora-switch claude load <slot>       log Claude Code back into a stored account
  kyora-switch claude list              slots for Claude Code
  kyora-switch claude usage             how much quota each stored account has left
  kyora-switch claude refresh           renew the live login and stale slots, then show usage
  kyora-switch claude sync              copy the live login back into its slot
  kyora-switch claude clear             sign out locally, without revoking the account
  kyora-switch claude rm <slot>         delete a slot
  kyora-switch claude rename <a> <b>    rename a slot

  kyora-switch codex save <slot>        same commands for Codex
  kyora-switch codex load <slot>

  kyora-switch opencode save <slot>     and for OpenCode Go / Zen keys, leaving
  kyora-switch opencode load <slot>     every other opencode provider login alone

  kyora-switch muse save <slot>         same commands for Muse
  kyora-switch muse load <slot>
  kyora-switch muse team <slot> <id>    the dev.meta.ai team whose usage the slot shows
  kyora-switch muse team <slot> [unset] show the slot's team, or clear it
  kyora-switch muse web-login <slot>    keep a dev.meta.ai browser session for the slot's usage
  kyora-switch muse web-logout <slot>   forget the slot's browser session

  kyora-switch grok save <slot>         and for Grok Build
  kyora-switch grok load <slot>

  kyora-switch agy save <slot>          and for Antigravity (agy): manual loads only,
  kyora-switch agy load <slot>          never switched automatically

  kyora-switch tokens --since <time>    tokens every harness on this machine used since then,
                                        by message time, per model, hour and session
  kyora-switch status                   which account each CLI is logged into, and its data collection
  kyora-switch usage                    remaining quota across every stored account
  kyora-switch refresh                  renew the live logins and stale slots, then show usage
  kyora-switch sync                     copy each live login back into its slot
  kyora-switch doctor                   where each CLI keeps its auth on this machine
  kyora-switch private on|off           hide account emails everywhere, show only the plan

status, list, usage and load update the slot for the current local login.
Only refresh renews logins: usage reads quota and never calls a token server.
A renewal that failed is retried after an hour, or at once by
\`kyora-switch <cli> refresh\`; a refused refresh token only after a new save.

A slot uploaded with \`kyora session creds sync\` is in use by kyora cloud until
\`kyora session creds return\`: local sync and refresh skip it,
and load, save and rename refuse it (load and save take --force).

options:
  --json         machine-readable output (list, status, usage)
  --refresh      usage: run refresh first
  --no-renew     accepted and ignored: usage never renews a login
  --force        load or save a slot in use by kyora cloud, or load agy while it runs
  --private      hide account emails for this command (KYORA_SWITCH_PRIVATE=1 too)
  --reveal       show them for this command, even in private mode
  --since, --until  tokens: an ISO 8601 time (local time without an offset) or now
  --prices openrouter  tokens --since: price each model at OpenRouter's public list
  --project <dir>  tokens --since: only sessions run in this directory or below it
  -y, --yes      skip the confirmation on rm
  -h, --help     this help

Slots live in ~/.kyora/switch/<provider> (override with KYORA_SWITCH_DIR). Every
load backs the outgoing login up first, so a switch made before saving is still
recoverable.
`

test("the whole help text, which names the program that printed it", async () => {
  expect(await m.run("--help")).toMatchObject({ code: 0, out: HELP.replaceAll("kyora-switch", PROGRAM), err: "" })
})

// every command over the same slots of three providers, one after the other: what each prints, to the byte

const FAR = Date.parse("2099-01-01T00:00:00Z")
let vendor: Vendor
let session: number
let weekly: number

beforeEach(() => {
  // half a minute over what is printed, so the time the commands take does not show
  session = Date.now() + (150 * 60 + 30) * 1000
  weekly = Date.now() + (73 * 60 + 30) * 60_000
  const at = (time: number) => new Date(time).toISOString()
  vendor = startVendor(({ path }) => {
    if (path === "/claude") return Response.json({ limits: [{ kind: "session", percent: 50, resets_at: at(session) }, { kind: "weekly_all", percent: 32, resets_at: at(weekly) }, { kind: "weekly_scoped", percent: 62, resets_at: at(weekly), scope: { model: { display_name: "Fable" } } }] })
    if (path === "/codex") return Response.json({ rate_limit: { primary_window: { used_percent: 74, limit_window_seconds: 604_800, reset_at: Math.floor(weekly / 1000) } } })
    return Response.json({ usage: { rolling: { percent: 12, status: "ok", resetsAt: at(session) }, weekly: { percent: 41, status: "ok", resetsAt: at(weekly) }, monthly: { percent: 63, status: "ok", resetsAt: at(weekly) } } })
  })
  Object.assign(m.env, { KYORA_CLAUDE_USAGE_URL: `${vendor.url}/claude`, KYORA_CODEX_USAGE_URL: `${vendor.url}/codex`, KYORA_OPENCODE_USAGE_URL: `${vendor.url}/opencode` })
})
afterEach(() => vendor.stop())

/** runs one command and checks all it prints; a backup's path is compared without its time */
async function prints(args: string, out: string, err = "", code = 0): Promise<void> {
  const run = await m.run(...args.split(" ").filter(Boolean))
  expect([args, run.code, run.out, run.err.replace(/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z/g, "<time>")]).toEqual([args, code, out && `${out}\n`, err && `[kyora-switch] ${err}\n`])
}

const CLAUDE_QUOTA = "38% left   session 50% used, resets in 2h 30m · weekly 32% used, resets in 3d · weekly Fable 62% used, resets in 3d"
const CODEX_QUOTA = "26% left   7d 74% used, resets in 3d"
const OPENCODE_QUOTA = "37% left   5h 12% used, resets in 2h 30m · weekly 41% used, resets in 3d · monthly 63% used, resets in 3d"
const TAKE_BACK = "`kyora session creds return --slot cloud` takes it back"
const NO_LOGINS = "muse: Muse\nmuse: nothing logged in and no slots saved\n\ngrok: Grok Build\ngrok: nothing logged in and no slots saved\n\nagy: Antigravity\nagy: nothing logged in and no slots saved"
const [KEY_A, KEY_B] = ["key …aaaa #7aeb21e1 · Go", "key …bbbb #f8a67241 · Go"]

const COLLECTION = {
  claude: "telemetry on (default; DISABLE_TELEMETRY unset) · training: account setting, not readable locally",
  codex: "training: account setting (chatgpt.com data controls), not readable locally",
  opencode: "no local setting: the model provider's terms apply",
  muse: "contributor mode unset, Muse's default (~/.config/muse/settings.json)",
  grok: "training: no login · telemetry on (default; [features] telemetry unset)",
  agy: "telemetry on (default; enableTelemetry unset in ~/.gemini/antigravity-cli/settings.json) · interactions per the Antigravity terms, toggle: /config in agy",
}
const status = (claude: string, codex: string, opencode: string) => [
  `claude   ${claude}`, COLLECTION.claude, `codex    ${codex}`, COLLECTION.codex, `opencode ${opencode}`, COLLECTION.opencode,
  "muse     not logged in: run `muse login`", COLLECTION.muse, "grok     not logged in: run `grok login`", COLLECTION.grok, "agy      not logged in: run `agy` and sign in", COLLECTION.agy,
].map((line, index) => (index % 2 ? `         data collection: ${line}` : line)).join("\n")

/** `usage` of all: per provider its slots as `<mark> <name>`, account and an optional note */
type Row = [name: string, account: string, note?: string]
const usage = (width: number, claude: Row[], codex: Row[], opencode: Row[]) => {
  const block = (rows: Row[], quota: string) => rows.map(([name, account, note]) => [`${name.padEnd(width + 2)}  ${account}`, quota, ...(note ? [note] : [])].join(`\n${" ".repeat(width + 4)}`)).join("\n")
  return `claude: Claude Code\n${block(claude, CLAUDE_QUOTA)}\n\ncodex: Codex\n${block(codex, CODEX_QUOTA)}\n\nopencode: OpenCode\n${block(opencode, OPENCODE_QUOTA)}\n\n${NO_LOGINS}`
}
const CLOUD: Row = ["  cloud", "cloud@work.example · Acme · max  (kyora cloud)", `in use by kyora cloud; ${TAKE_BACK}`]

const doctor = (claude: [string, number], codex: [string, number], opencode: [string, number]) => {
  const block = (title: string, lines: string[], [login, slots]: [string, number]) => [title, ...lines.map((line) => `  ${line}`), `  status:  ${login}`, "  running: no", `  slots:   ${slots}`].join("\n")
  return [
    `slots: ${m.slot()}`,
    block("claude: Claude Code", [join(m.env.CLAUDE_CONFIG_DIR!, ".credentials.json"), join(m.env.CLAUDE_CONFIG_DIR!, ".claude.json")], claude),
    block("codex: Codex", [join(m.env.CODEX_HOME!, "auth.json")], codex),
    block("opencode: OpenCode", [join(m.env.XDG_DATA_HOME!, "opencode", "auth.json")], opencode),
    block("muse: Muse", [join(m.env.XDG_CONFIG_HOME!, "muse", "auth.json")], ["not logged in: run `muse login`", 0]),
    block("grok: Grok Build", [join(m.env.GROK_HOME!, "auth.json"), "precedence: GROK_AUTH, then the account login in auth.json, then XAI_API_KEY (else GROK_CODE_XAI_API_KEY), then the key `grok login --api-key` stored"], ["not logged in: run `grok login`", 0]),
    block("agy: Antigravity", ["macOS keychain (not available on this platform)"], ["not logged in: run `agy` and sign in", 0]),
  ].join("\n\n")
}

/** saves two or three slots of each provider, the last one live: claude home, codex work, opencode home */
async function saveSlots(): Promise<void> {
  const save = (provider: string, name: string, account: string) => prints(`${provider} save ${name}`, `saved ${provider} "${name}": ${account}\n  ${m.slot(provider, name)}`)
  for (const [name, email] of [["work", "alice@work.example"], ["cloud", "cloud@work.example"], ["home", "alice@home.example"]] as const) {
    m.write(`${m.env.CLAUDE_CONFIG_DIR}/.credentials.json`, credentials(`fixture-claude-${name}`, FAR))
    m.write(`${m.env.CLAUDE_CONFIG_DIR}/.claude.json`, { oauthAccount: { emailAddress: email, organizationName: "Acme", seatTier: "max" }, userID: "fixture-install" })
    await save("claude", name, `${email} · Acme · max`)
  }
  m.write(m.slot("claude", "cloud", "slot.json"), { ...m.json(m.slot("claude", "cloud", "slot.json")), ...cloudOwned("fixture-claude-cloud") })
  for (const [name, email, id] of [["home", "alice@home.example", "acct-b"], ["work", "alice@work.example", "acct-a"]] as const) {
    const claims = { chatgpt_plan_type: "pro", chatgpt_account_id: id }
    m.write(`${m.env.CODEX_HOME}/auth.json`, { tokens: { id_token: jwt({ email, "https://api.openai.com/auth": claims }), access_token: jwt({ exp: FAR / 1000 }), refresh_token: `fixture-codex-${name}`, account_id: id } })
    await save("codex", name, `${email} · pro`)
  }
  for (const [name, key, account] of [["work", "fixture-go-key-aaaa", KEY_A], ["home", "fixture-go-key-bbbb", KEY_B]] as const) {
    m.write(`${m.env.XDG_DATA_HOME}/opencode/auth.json`, { "opencode-go": { type: "api", key }, openai: { type: "api", key: "fixture-openai" } })
    await save("opencode", name, account!)
  }
}

test("status, list, usage, sync and doctor over saved slots, open and private", async () => {
  await saveSlots()
  await prints("", status('alice@home.example · Acme · max  (slot "home")', 'alice@work.example · pro  (slot "work")', `${KEY_B}  (slot "home")`))
  await prints("status --private", status('••• · max  (slot "home")', '••• · pro  (slot "work")', '••• · Go  (slot "home")'))
  const about = (provider: keyof typeof COLLECTION, telemetry = "unknown") => ({ dataCollection: { training: "unknown", telemetry, detail: COLLECTION[provider] } })
  await prints("status --json", JSON.stringify([
    { provider: "claude", identity: { account: "alice@home.example", org: "Acme", plan: "max" }, slot: "home", ...about("claude", "on") },
    { provider: "codex", identity: { account: "alice@work.example", plan: "pro" }, slot: "work", ...about("codex") },
    { provider: "opencode", identity: { account: "key …bbbb #f8a67241", plan: "Go" }, slot: "home", ...about("opencode") },
    { provider: "muse", identity: null, slot: null, ...about("muse") },
    { provider: "grok", identity: null, slot: null, ...about("grok", "on") },
    { provider: "agy", identity: null, slot: null, ...about("agy", "on") },
  ], null, 2))
  await prints("claude", "cloud    cloud@work.example · Acme · max  (kyora cloud)\nhome     alice@home.example · Acme · max  (active)\nwork     alice@work.example · Acme · max")
  await prints("opencode ls", `home     ${KEY_B}  (active)\nwork     ${KEY_A}`)
  const saved = (name: string, email: string) => {
    const at = m.json(m.slot("codex", name, "slot.json")).createdAt
    return { name, provider: "codex", identity: { account: email, plan: "pro" }, createdAt: at, updatedAt: at, live: fingerprint(`fixture-codex-${name}`) }
  }
  await prints("codex list --json", JSON.stringify([saved("home", "alice@home.example"), saved("work", "alice@work.example")], null, 2))

  const all = usage(5,
    [CLOUD, ["* home", "alice@home.example · Acme · max"], ["  work", "alice@work.example · Acme · max"]],
    [["  home", "alice@home.example · pro"], ["* work", "alice@work.example · pro"]],
    [["* home", KEY_B], ["  work", KEY_A]])
  await prints("usage", all)
  await prints("usage --private", all.replace(/(\S+ #\S+|\S+@\S+)( · Acme)?/g, "•••").replaceAll("key •••", "•••"))
  await prints("claude usage", all.slice(all.indexOf("\n") + 1, all.indexOf("\n\n")))
  await prints("refresh", all)

  const row = (provider: string, slot: string, account: string, live: boolean, quota: object, extra: object = {}) => ({ provider, slot, account, live, quota, ...extra })
  const expiresAt = { expiresAt: FAR }
  const claude = { remainingPct: 38, detail: "session 50% used · weekly 32% used · weekly Fable 62% used", windows: [{ label: "session", usedPct: 50, resetsAt: session, active: false }, { label: "weekly", usedPct: 32, resetsAt: weekly, active: false }, { label: "weekly Fable", usedPct: 62, resetsAt: weekly, active: false }] }
  const codex = { remainingPct: 26, detail: "7d 74% used", windows: [{ label: "7d", usedPct: 74, resetsAt: Math.floor(weekly / 1000) * 1000 }] }
  const opencode = { remainingPct: 37, detail: "5h 12% used · weekly 41% used · monthly 63% used", windows: [{ label: "5h", usedPct: 12, resetsAt: session }, { label: "weekly", usedPct: 41, resetsAt: weekly }, { label: "monthly", usedPct: 63, resetsAt: weekly }] }
  await prints("usage --json", JSON.stringify({
    claude: [
      row("claude", "cloud", "cloud@work.example · Acme · max", false, claude, { ...expiresAt, cloudOwned: true, note: `in use by kyora cloud; ${TAKE_BACK}` }),
      row("claude", "home", "alice@home.example · Acme · max", true, claude, expiresAt), row("claude", "work", "alice@work.example · Acme · max", false, claude, expiresAt),
    ],
    codex: [row("codex", "home", "alice@home.example · pro", false, codex, expiresAt), row("codex", "work", "alice@work.example · pro", true, codex, expiresAt)],
    opencode: [row("opencode", "home", KEY_B!, true, opencode), row("opencode", "work", KEY_A!, false, opencode)],
    muse: [], grok: [], agy: [],
  }, null, 2))
  await prints("codex usage --json --private", JSON.stringify({ codex: [row("codex", "home", "••• · pro", false, codex, expiresAt), row("codex", "work", "••• · pro", true, codex, expiresAt)] }, null, 2))

  await prints("sync", [
    "claude   already current: alice@home.example · Acme · max", "codex    already current: alice@work.example · pro", `opencode already current: ${KEY_B}`,
    "muse     not logged in: nothing to sync", "grok     not logged in: nothing to sync", "agy      not logged in: nothing to sync",
  ].join("\n"))
  await prints("claude sync", "claude   already current: alice@home.example · Acme · max")
  await prints("doctor", doctor(["alice@home.example · Acme · max", 3], ["alice@work.example · pro", 2], [KEY_B!, 2]))
}, 20_000)

test("load, save, clear, rename and rm through three providers, and what they leave behind", async () => {
  await saveSlots()
  const saves = (provider: string, name: string, account: string) => prints(`${provider} save ${name}`, `saved ${provider} "${name}": ${account}\n  ${m.slot(provider, name)}`)
  const clears = (provider: string, account: string, login: string, err = "") =>
    prints(`${provider} clear`, `${provider} signed out locally: ${account}\n  the account keeps its session, so a saved slot still loads; ${login} for another one`, err)
  const WORK = "alice@work.example · Acme · max"
  await prints("claude load work", `claude → "work": ${WORK}`)
  await saves("claude", "copy", WORK)
  await prints("claude load cloud", "", `"cloud" is in use by kyora cloud. ${TAKE_BACK} first; --force loads it anyway and may sign out the cloud session`, 2)
  await prints("claude save cloud", "", `"cloud" is in use by kyora cloud. ${TAKE_BACK} first; --force saves anyway`, 2)

  await clears("codex", "alice@work.example · pro", "run `codex login`")
  await prints("status", status(`${WORK}  (slot "copy")`, "not logged in: run `codex login`", `${KEY_B}  (slot "home")`))
  await prints("codex clear", "codex is already signed out: run `codex login`")
  await prints("codex load home", 'codex → "home": alice@home.example · pro')
  await saves("codex", "spare", "alice@home.example · pro")
  await saves("codex", "home", "alice@home.example · pro")

  const opencodeLogin = "run `opencode auth login` and pick OpenCode Go"
  await prints("opencode load work", `opencode → "work": ${KEY_A}`)
  await prints("opencode list", `home     ${KEY_B}\nwork     ${KEY_A}  (active)`)
  await saves("opencode", "mirror", KEY_A!)
  await clears("opencode", KEY_A!, opencodeLogin, `${KEY_A} was in no slot; it is in ${m.slot("backups", "opencode", "<time>")}`)
  await prints("opencode clear", `opencode is already signed out: ${opencodeLogin}`)
  await prints("opencode save none", "", `OpenCode is not logged in: ${opencodeLogin}`, 2)
  await prints("opencode load mirror", `opencode → "mirror": ${KEY_A}`)

  await clears("claude", WORK, "run `claude` and use /login")
  await prints("claude clear", "claude is already signed out: run `claude` and use /login")
  await prints("claude save signed-out", "", "Claude Code is not logged in: run `claude` and use /login", 2)
  await prints("claude load copy", `claude → "copy": ${WORK}`)
  await prints("claude rename home personal", 'renamed claude "home" to "personal"')
  await prints("claude rename cloud x", "", `"cloud" is in use by kyora cloud; ${TAKE_BACK} first`, 2)
  await prints("claude list", `cloud    cloud@work.example · Acme · max  (kyora cloud)\ncopy     ${WORK}  (active)\npersonal alice@home.example · Acme · max\nwork     ${WORK}`)
  await prints("claude rm personal -y", 'deleted claude "personal"')

  await prints("private on", "private mode on: accounts show their plan only (--reveal for one command)")
  await prints("usage", usage(6,
    [["  cloud", "••• · max  (kyora cloud)", CLOUD[2]], ["* copy", "••• · max"], ["  work", "••• · max"]],
    [["* home", "••• · pro"], ["  spare", "••• · pro"], ["  work", "••• · pro"]],
    [["* live", "••• · Go", "not saved to a slot"], ["  home", "••• · Go"], ["  mirror", "••• · Go"], ["  work", "••• · Go"]]))
  await prints("claude list --reveal", `cloud    cloud@work.example · Acme · max  (kyora cloud)\ncopy     ${WORK}  (active)\nwork     ${WORK}`)
  await prints("private off", "private mode off")
  await prints("doctor", doctor([WORK, 3], ["alice@home.example · pro", 3], [KEY_A!, 3]))

  // a backup of each login a load or clear replaced, and nothing only its owner may not read
  const files = { claude: ["account.json", "credentials.json", "slot.json"], codex: ["auth.json", "slot.json"], opencode: ["auth.json", "slot.json"] }
  const holds = (provider: keyof typeof files, ...dirs: string[]) => dirs.flatMap((dir) => files[provider].map((file) => `${dir}/${file} 600`))
  const locks = (provider: string) => LOCK_FILE.map((file) => `${provider}/${file} 600`)
  expect(tree(m.slot())).toEqual([
    ...holds("claude", "backups/claude/<0>", "backups/claude/<1>"), ...holds("codex", "backups/codex/<0>"), ...holds("opencode", "backups/opencode/<0>", "backups/opencode/<1>"),
    ...locks("claude"), ...holds("claude", "claude/cloud", "claude/copy", "claude/work"),
    ...locks("codex"), ...holds("codex", "codex/home", "codex/spare", "codex/work"),
    ...locks("opencode"), ...holds("opencode", "opencode/home", "opencode/mirror", "opencode/work"),
    "settings.json 600", "switch-history.gaps.jsonl 600", "switch-history.jsonl 600",
  ])
}, 20_000)

/** every file under `dir` with its permissions, a backup named by its place in time; every directory is the owner's alone */
function tree(dir: string, prefix = ""): string[] {
  const names = readdirSync(dir).sort()
  const stamps = names.filter((name) => /^\d{4}-\d\d-\d\dT/.test(name))
  return names.flatMap((name) => {
    const info = lstatSync(`${dir}/${name}`)
    const mode = m.mode(`${dir}/${name}`).toString(8)
    const shown = `${prefix}${stamps.includes(name) ? `<${stamps.indexOf(name)}>` : name}`
    if (!info.isDirectory()) return [`${shown} ${mode}`]
    expect([shown, mode]).toEqual([shown, "700"])
    return tree(`${dir}/${name}`, `${shown}/`)
  })
}
