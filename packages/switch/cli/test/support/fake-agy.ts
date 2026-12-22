/**
 * `agy` over the JSON file FAKE_KEYCHAIN; FAKE_AGY_LOG gets every argv. `login --status` names the account of the unified
 * login there (refresh token fake-refresh-<name> or fake-refresh-<name>-<n>: <name>@example.test) and exits 1 without one,
 * as it does for a login called `revoked`, whose session marker it drops. FAKE_AGY_STATUS is printed in place of the answer,
 * FAKE_AGY_STATUS_AFTER_USAGE from the first quota call on, FAKE_AGY_STATUS_EXIT is the exit code; FAKE_AGY_ACCOUNT names
 * another account; FAKE_AGY_RENEW=<name> rotates that login first, FAKE_AGY_WRITES is a login another app puts there first.
 * `usage --json` and `-p /usage --output-format json` print FAKE_AGY_USAGE and exit FAKE_AGY_USAGE_EXIT. `models` puts
 * FAKE_AGY_MODELS in the older item and exits FAKE_AGY_MODELS_EXIT.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const env = process.env
const args = process.argv.slice(2).join(" ")
const log = env.FAKE_AGY_LOG!
const askedUsage = existsSync(log) && readFileSync(log, "utf8").includes("usage")
appendFileSync(log, `${JSON.stringify(process.argv.slice(2))}\n`)

const file = env.FAKE_KEYCHAIN!
const items: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
const PREFIX = "go-keyring-base64:"
const UNIFIED = "gemini/antigravity-unified"

function put(item: string, value: string): void {
  items[item] = value
  writeFileSync(file, JSON.stringify(items))
}

function answer(text: string, code: string | undefined): never {
  if (text) process.stdout.write(`${text}\n`)
  process.exit(Number(code ?? "0"))
}

function status(): never {
  if (env.FAKE_AGY_WRITES) put(UNIFIED, env.FAKE_AGY_WRITES)
  const printed = (askedUsage ? env.FAKE_AGY_STATUS_AFTER_USAGE : undefined) ?? env.FAKE_AGY_STATUS
  if (printed !== undefined) answer(printed, env.FAKE_AGY_STATUS_EXIT)
  const held = items[UNIFIED]
  if (held === undefined) process.exit(1)
  const doc = JSON.parse(Buffer.from(held.slice(PREFIX.length), "base64").toString("utf8"))
  const name = doc.token.refresh_token.replace("fake-refresh-", "").replace(/-\d$/, "")
  if (name === "revoked") {
    rmSync(join(env.ANTIGRAVITY_GEMINI_DIR!, "antigravity-unified-session"), { force: true })
    process.exit(1)
  }
  if (env.FAKE_AGY_RENEW === name) {
    doc.token.access_token = `fake-renewed-${name}`
    doc.token.refresh_token = `fake-refresh-${name}-2`
    put(UNIFIED, `${PREFIX}${Buffer.from(JSON.stringify(doc)).toString("base64")}`)
  }
  answer(`Signed in as ${env.FAKE_AGY_ACCOUNT ?? `${name}@example.test`}.`, env.FAKE_AGY_STATUS_EXIT)
}

if (args === "login --status") status()
if (args === "usage --json" || args === "-p /usage --output-format json") answer(env.FAKE_AGY_USAGE ?? "", env.FAKE_AGY_USAGE_EXIT)
if (args === "models") {
  if (env.FAKE_AGY_MODELS) put("gemini/antigravity", env.FAKE_AGY_MODELS)
  answer("", env.FAKE_AGY_MODELS_EXIT)
}
process.exit(2)
