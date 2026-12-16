import { AGY_UNAUTHORIZED, agyUsage, parseAgyQuota, vendorUrl, type LiveUsage } from "@kyora-sh/usage"
import { createHash } from "node:crypto"
import { readdirSync, statSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { jwtPayload } from "../identity"
import { writeFileAtomic } from "../fsx"
import { keychainDelete, keychainRead, keychainSupported, keychainWritable, keychainWrite } from "../keychain"
import { tokenRequest } from "../renewal"
import { run } from "../runtime"
import { writeBackup } from "../store"
import type { Identity, Provider, QuotaUnavailable, Renewal, Snapshot } from "../types"

/** the macOS keychain item agy keeps its login in, through go-keyring */
export const AGY_KEYCHAIN_SERVICE = "gemini"
export const AGY_KEYCHAIN_ACCOUNT = "antigravity"
/** the account of the item agy keeps a unified login in, under the same service and in the same encoding */
export const AGY_UNIFIED_ACCOUNT = "antigravity-unified"
const KEYCHAIN_FILE = "keychain.txt"
const UNIFIED_FILE = "unified.txt"
const PREFIX = "go-keyring-base64:"
/** golang.org/x/oauth2 renews a token this long before it expires */
const EXPIRY_DELTA_MS = 10_000

export const AGY_ENV_NOTE =
  "AGY_LLM_GATEWAY_API_KEY, AGY_ADC_AUTH or GOOGLE_CLOUD_PROJECT is set: agy may sign in with that instead of the keychain login, so slot switches may not change what agy runs as"

/** `$ANTIGRAVITY_GEMINI_DIR` when it is an absolute path, else `~/.gemini`, as agy resolves it */
export function agyGeminiDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.ANTIGRAVITY_GEMINI_DIR
  return dir && isAbsolute(dir) ? dir : join(homedir(), ".gemini")
}

/** agy's app data: settings.json and the conversations it records */
export function agyDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(agyGeminiDir(env), "antigravity-cli")
}

const unifiedMarker = (): string => join(agyGeminiDir(), "antigravity-unified-session")

function unifiedSession(): boolean {
  return statSync(unifiedMarker(), { throwIfNoEntry: false })?.isFile() ?? false
}

const REFERENCE_PREFIX = "agy:unified:"

/** a slot that names a unified account without holding its login: only a saved login carries the account's email */
export function isAgyReference(slot: Pick<Snapshot, "provider" | "identity">): boolean {
  return slot.provider === "agy" && slot.identity.account === undefined && typeof slot.identity.id === "string" && slot.identity.id.startsWith(REFERENCE_PREFIX)
}

const isUnified = (slot: Pick<Snapshot, "identity">): boolean => slot.identity.id?.startsWith(REFERENCE_PREFIX) ?? false

/** agy's older and unified logins are never each other's slot, even when they share an account or a refresh token */
export const sameLoginForm = (a: Pick<Snapshot, "identity">, b: Pick<Snapshot, "identity">): boolean => isUnified(a) === isUnified(b)

/** a save may renew a slot in its own form or turn a reference into a login, never drop a login of another form */
export const replaceableAgySlot = (previous: Pick<Snapshot, "provider" | "identity">, next: Snapshot): boolean =>
  sameLoginForm(previous, next) && (isAgyReference(previous) || !isAgyReference(next))

const unifiedHash = (email: string): string => createHash("sha256").update(REFERENCE_PREFIX + email.toLowerCase()).digest("hex")

/** the email of the account agy says it is signed in as, or null when it is signed out */
async function unifiedEmail(): Promise<string | null> {
  const { code, stdout, stderr } = await run(["agy", "login", "--status"], { timeoutMs: 10_000 })
  if (code === 1) return null
  const lines = stripVTControlCharacters(`${stdout}\n${stderr}`).split(/\r?\n/)
  const accounts = lines.flatMap((line) => {
    const match = /^Signed in as ([^\s@()]+@[^\s@()]+\.[^\s@().]+)(?: \([^()]+\))?\.$/.exec(line.trim())
    return match ? [match[1]!] : []
  })
  if (code !== 0 || accounts.length !== 1) throw new Error("could not identify the unified Antigravity account with `agy login --status`")
  return accounts[0]!
}

/** the account agy itself reports, whatever the keychain holds */
export async function unifiedReference(): Promise<Snapshot | null> {
  const email = await unifiedEmail()
  if (email === null) return null
  const hash = unifiedHash(email)
  return { provider: "agy", identity: { id: REFERENCE_PREFIX + hash, name: `unified account #${hash.slice(0, 8)}` }, files: {}, capturedAt: Date.now() }
}

const readUnified = (): Promise<string | null> => keychainRead(AGY_KEYCHAIN_SERVICE, AGY_UNIFIED_ACCOUNT)

/** a unified item that can be put back as it is: go-keyring's encoding around a login with a refresh token, of a size the keychain takes */
const loadable = (blob: string): boolean => blob.startsWith(PREFIX) && keychainWritable(blob, AGY_KEYCHAIN_SERVICE, AGY_UNIFIED_ACCOUNT) && Boolean(str(record(decodeAgyLogin(blob)?.token)?.refresh_token))

/** the unified login agy holds, or a reference to its account when agy keeps the login where this cannot read it */
async function captureUnified(): Promise<Snapshot | null> {
  const blob = await readUnified()
  if (blob === null || !loadable(blob)) return await unifiedReference()
  const doc = decodeAgyLogin(blob)
  let email = emailOf(doc)
  if (!email) {
    email = (await unifiedEmail()) ?? undefined
    if (!email || (await readUnified()) !== blob) throw new Error("could not tell which account the unified Antigravity login belongs to, try again")
  }
  return { provider: "agy", identity: { account: email, id: REFERENCE_PREFIX + unifiedHash(email) }, files: { [UNIFIED_FILE]: blob }, capturedAt: Date.now() }
}

async function putUnified(blob: string | null): Promise<void> {
  if (blob === null) await keychainDelete(AGY_KEYCHAIN_SERVICE, AGY_UNIFIED_ACCOUNT)
  else await keychainWrite(blob, AGY_KEYCHAIN_SERVICE, AGY_UNIFIED_ACCOUNT, { ascii: true })
}

const emailOf = (doc: Doc | null): string | undefined => str(doc?.id_token_email) ?? str(claimsOf(doc).email)

/** the live unified item, refusing one that was not saved and could not be put back */
async function replaceableUnified(): Promise<string | null> {
  const blob = await readUnified()
  if (blob !== null && !loadable(blob)) throw new Error("the login agy holds now is in a form kyora-switch cannot back up, so it was left alone: to change accounts, sign in through agy")
  return blob
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Puts a unified login live and has agy confirm the account. If agy does not, the item that was
 * live goes back exactly as it was, after a backup of any login agy wrote meanwhile: one that cannot
 * be backed up stays live, since it may be the only copy of a rotated token.
 * agy drops its unified-session marker along with a login it refuses, so the marker goes back too.
 */
async function restoreUnified(snapshot: Snapshot, blob: string): Promise<Snapshot | void> {
  const before = await replaceableUnified()
  const marker = await readFile(unifiedMarker(), "utf8")
  try {
    await putUnified(blob)
    const email = await unifiedEmail()
    if (email === null) throw new Error("agy does not accept the login in this slot: sign in to that account in agy and save it again")
    if (REFERENCE_PREFIX + unifiedHash(email) !== snapshot.identity.id) throw new Error("agy is signed in to another account after the load, so it may keep its login outside the keychain")
    const now = await captureUnified()
    if (!now?.files[UNIFIED_FILE] || now.identity.id !== snapshot.identity.id) throw new Error("the Antigravity login changed while it was being loaded")
    if (now.files[UNIFIED_FILE] !== blob) return now
  } catch (error) {
    const now = await readUnified().catch((failure) => {
      throw new Error(`${messageOf(error)}; the live login could not be read (${messageOf(failure)}), so it was left as it is${before === null ? "" : "; the previous login is in the agy backups"}`)
    })
    let kept = ""
    if (now && now !== blob && now !== before) {
      const email = emailOf(decodeAgyLogin(now))
      try {
        kept = `; the login agy wrote meanwhile is in ${await writeBackup({ ...snapshot, identity: email ? { account: email } : {}, files: { [UNIFIED_FILE]: now } })}`
      } catch (failure) {
        throw new Error(`${messageOf(error)}; agy wrote a new login meanwhile that could not be backed up (${messageOf(failure)}), so it was left live${before === null ? "" : "; the previous login is in the agy backups"}`)
      }
    }
    const failures: string[] = []
    if (now !== before) await putUnified(before).catch((failure) => failures.push(messageOf(failure)))
    if (!unifiedSession()) await writeFileAtomic(unifiedMarker(), marker, 0o600).catch((failure) => failures.push(messageOf(failure)))
    const back = failures.length === 0 ? "the previous login is back in place" : `the previous login could not be put back (${failures.join("; ")}): it is in the agy backups`
    throw new Error(`${messageOf(error)}; ${back}${kept}`)
  }
}

function requireLegacySession(): void {
  if (unifiedSession()) throw new Error("agy uses a unified login now and this slot holds the older form. Sign in to the account in agy and save it under a new slot name.")
}

type Doc = Record<string, unknown>

function record(value: unknown): Doc | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Doc) : undefined
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined)

/** the JSON document a go-keyring value holds: `go-keyring-base64:` and base64, or the JSON itself */
export function decodeAgyLogin(blob: string | undefined): Doc | null {
  if (blob === undefined) return null
  const text = blob.startsWith(PREFIX) ? Buffer.from(blob.slice(PREFIX.length), "base64").toString("utf8") : blob
  try {
    return record(JSON.parse(text)) ?? null
  } catch {
    return null
  }
}

export function encodeAgyLogin(doc: Doc): string {
  return `${PREFIX}${Buffer.from(JSON.stringify(doc), "utf8").toString("base64")}`
}

const loginOf = (snapshot: Snapshot): Doc | null => decodeAgyLogin(snapshot.files[UNIFIED_FILE] ?? snapshot.files[KEYCHAIN_FILE])

function claimsOf(doc: Doc | null): Doc {
  const idToken = str(doc?.id_token)
  return (idToken && jwtPayload(idToken)) || {}
}

/** the Google account a login signs in as: the email of its ID token, else its subject */
export function agyIdentity(doc: Doc | null): Identity {
  const claims = claimsOf(doc)
  const account = str(claims.email)
  const subject = str(claims.sub)
  return { ...(account ? { account } : {}), ...(!account && subject ? { id: `google ${subject}` } : {}) }
}

const MARKER_PREFIX = "keyring-marker-"

/** the marker agy leaves while it bypasses the keychain and keeps its login in a file, when there is one */
export function agyKeyringBypass(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of [agyDir(env), agyGeminiDir(env)]) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    const marker = names.sort().find((name) => name.startsWith(MARKER_PREFIX))
    if (marker) return join(dir, marker)
  }
  return undefined
}

export const agyBypassNote = (marker: string): string =>
  `agy's keyring-bypass marker is at ${marker}: agy may keep its login in a file instead of the keychain, so slot switches may not change what agy runs as`

function agyNotes(snapshot?: Snapshot | null): string[] {
  const notes = agyGatewayEnv() ? [AGY_ENV_NOTE] : []
  if (snapshot && isAgyReference(snapshot)) return [...notes, "This login is not in the keychain item kyora-switch can save, so the slot is an account reference only. To change accounts, sign in through agy."]
  const marker = agyKeyringBypass()
  return marker ? [...notes, agyBypassNote(marker)] : notes
}

export function agyGatewayEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AGY_LLM_GATEWAY_API_KEY || env.AGY_ADC_AUTH || env.GOOGLE_CLOUD_PROJECT)
}

/**
 * Trades the login's refresh token at Google's token endpoint for a new access token, as agy
 * does when its own runs out, for the OAuth client its ID token was issued to. A client secret,
 * when Google wants one for that client, comes from KYORA_AGY_OAUTH_CLIENT_SECRET.
 */
export async function refreshAgyLogin(blob: string): Promise<{ blob: string } | { failure: string; clientRefused?: true }> {
  const doc = decodeAgyLogin(blob)
  const token = record(doc?.token)
  const refreshToken = str(token?.refresh_token)
  if (!doc || !token) return { failure: "the stored login is unreadable: log in to agy again and save" }
  if (!refreshToken) return { failure: "no refresh token is stored: log in to agy again and save" }
  const claims = claimsOf(doc)
  const clientId = str(claims.azp) ?? str(claims.aud)
  if (!clientId) return { failure: "the stored login names no OAuth client: log in to agy again and save" }

  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId })
  const secret = process.env.KYORA_AGY_OAUTH_CLIENT_SECRET
  if (secret) form.set("client_secret", secret)
  const answer = await tokenRequest(vendorUrl("KYORA_AGY_TOKEN_URL", "https://oauth2.googleapis.com/token"), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  })
  if ("failure" in answer) {
    return !secret && /invalid_client|invalid_request|unauthorized_client/.test(answer.failure)
      ? { failure: `${answer.failure}; Google may want agy's client secret in KYORA_AGY_OAUTH_CLIENT_SECRET, or run agy once to renew it`, clientRefused: true }
      : answer
  }
  const data = answer.data
  const accessToken = str(data.access_token)
  if (!accessToken) return { failure: "the token server's answer had no access token" }
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : undefined
  const next: Doc = {
    ...doc,
    token: {
      ...token,
      access_token: accessToken,
      token_type: str(data.token_type) ?? token.token_type,
      refresh_token: str(data.refresh_token) ?? refreshToken,
      ...(expiresIn !== undefined ? { expiry: new Date(Date.now() + expiresIn * 1000).toISOString() } : {}),
    },
    ...(str(data.id_token) ? { id_token: data.id_token } : {}),
  }
  return { blob: encodeAgyLogin(next) }
}

type AgyRunner = { run: () => Promise<boolean>; read: () => Promise<string | null> }

const agyRunner: AgyRunner = {
  async run() {
    return (await run(["agy", "models"], { timeoutMs: 60_000 })).code === 0
  },
  read: () => (keychainSupported() && !unifiedSession() ? keychainRead(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT) : Promise.resolve(null)),
}

/**
 * Lets agy renew the live login itself, for a client Google will not renew without its secret:
 * `agy models` is the lightest call that makes agy talk to Google, and it sends no prompt. Only
 * the login agy holds can renew this way, so a saved slot that is not live is left as it was.
 */
export async function renewThroughAgy(blob: string, runner: AgyRunner = agyRunner): Promise<{ blob: string } | { failure: string } | undefined> {
  if ((await runner.read()) !== blob) return undefined
  if (!(await runner.run())) return { failure: "`agy models` failed, so agy could not renew the login: run `agy` and sign in if it asks" }
  const renewed = await runner.read()
  const expiry = Date.parse(str(record(decodeAgyLogin(renewed ?? undefined)?.token)?.expiry) ?? "")
  return renewed && renewed !== blob && expiry > Date.now() ? { blob: renewed } : { failure: "agy ran but left the login expired: run `agy` and sign in if it asks" }
}

type AgyUsageRunner = { usage: () => Promise<string | null>; read: () => Promise<string | null> }

const agyUsageRunner: AgyUsageRunner = {
  async usage() {
    const { code, stdout } = await run(["agy", "-p", "/usage", "--output-format", "json"], { timeoutMs: 30_000 })
    return code === 0 ? stdout : null
  },
  read: () => agyRunner.read(),
}

/**
 * The live login's quota as agy's own `/usage` reports it, a local command that sends no prompt.
 * Code Assist names no project for a consumer login, so its quota calls refuse kyora-switch; agy
 * knows how to ask. Only for the login agy holds, and only while its token is valid, so reading
 * usage never makes agy renew a login.
 */
export async function agyQuotaThroughAgy(blob: string | undefined, runner: AgyUsageRunner = agyUsageRunner): Promise<LiveUsage | null> {
  if (blob === undefined || (await runner.read()) !== blob) return null
  return parseUsageOutput(await runner.usage())
}

function parseUsageOutput(out: string | null): LiveUsage | null {
  if (!out) return null
  try {
    const result = record(JSON.parse(out))
    const command = record(result?.command)
    if (result?.status && result.status !== "SUCCESS") return null
    if (command?.name && command.name !== "usage") return null
    return parseAgyQuota(command?.data ?? result)
  } catch {
    return null
  }
}

async function writeLive(blob: string): Promise<void> {
  requireLegacySession()
  if (!keychainSupported()) throw new Error("agy keeps its login in the macOS keychain, which kyora-switch cannot write on this platform")
  await keychainWrite(blob, AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, { ascii: true })
}

/** when the stored access token runs out: the Go time agy wrote, nanoseconds and offset included */
function expiryOf(snapshot: Snapshot): number | undefined {
  const expiry = str(record(loginOf(snapshot)?.token)?.expiry)
  const parsed = expiry ? Date.parse(expiry) : Number.NaN
  return Number.isNaN(parsed) ? undefined : parsed
}

function slotBlob(snapshot: Snapshot): string {
  const blob = snapshot.files[KEYCHAIN_FILE]
  if (blob === undefined) throw new Error("slot has no Antigravity login")
  return blob
}

export const agyProvider: Provider = {
  id: "agy",
  label: "Antigravity",
  processName: "agy",
  loadsOnlyWhenIdle: true,
  loginHint: "run `agy` and sign in",

  locations() {
    if (keychainSupported() && unifiedSession()) return [`macOS keychain: ${AGY_KEYCHAIN_SERVICE} (${AGY_UNIFIED_ACCOUNT})`, ...agyNotes()]
    const locations = keychainSupported() ? [`macOS keychain: ${AGY_KEYCHAIN_SERVICE} (${AGY_KEYCHAIN_ACCOUNT})`] : ["macOS keychain (not available on this platform)"]
    return [...locations, ...agyNotes()]
  },

  notes: agyNotes,

  async capture(): Promise<Snapshot | null> {
    if (!keychainSupported()) return null
    if (unifiedSession()) return await captureUnified()
    const blob = await keychainRead(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)
    if (blob === null) return null
    return { provider: "agy", identity: agyIdentity(decodeAgyLogin(blob)), files: { [KEYCHAIN_FILE]: blob }, capturedAt: Date.now() }
  },

  async forget(outgoing?: Snapshot): Promise<void> {
    if (!keychainSupported() || !outgoing) return
    const unified = outgoing.files[UNIFIED_FILE]
    const account = unified === undefined ? AGY_KEYCHAIN_ACCOUNT : AGY_UNIFIED_ACCOUNT
    if ((await keychainRead(AGY_KEYCHAIN_SERVICE, account)) !== (unified ?? outgoing.files[KEYCHAIN_FILE])) throw new Error("the Antigravity login changed meanwhile, so it was left as it is: try again")
    await keychainDelete(AGY_KEYCHAIN_SERVICE, account)
  },

  async checkRestore(snapshot: Snapshot): Promise<void> {
    const unified = snapshot.files[UNIFIED_FILE]
    if (unified !== undefined) {
      if (!keychainSupported()) throw new Error("agy keeps its login in the macOS keychain, which kyora-switch cannot write on this platform")
      if (!unifiedSession()) throw new Error("agy is not using a unified login now: sign in through agy once, then load this slot")
      if (!loadable(unified)) throw new Error("the stored login is unreadable: sign in to that account in agy and save it again")
      await replaceableUnified()
      return
    }
    requireLegacySession()
    slotBlob(snapshot)
    if (!keychainSupported()) throw new Error("agy keeps its login in the macOS keychain, which kyora-switch cannot write on this platform")
  },

  async restore(snapshot: Snapshot): Promise<Snapshot | void> {
    const unified = snapshot.files[UNIFIED_FILE]
    if (unified !== undefined) return await restoreUnified(snapshot, unified)
    await writeLive(slotBlob(snapshot))
  },

  credentialExpiry: expiryOf,

  grant(snapshot: Snapshot): string | undefined {
    return str(record(loginOf(snapshot)?.token)?.refresh_token) ?? snapshot.files[UNIFIED_FILE] ?? snapshot.files[KEYCHAIN_FILE]
  },

  renewsItself: (snapshot) => snapshot.files[UNIFIED_FILE] !== undefined,

  async refresh(snapshot: Snapshot): Promise<Renewal> {
    const blob = snapshot.files[KEYCHAIN_FILE]
    if (blob === undefined) return { failure: "no login is stored: log in to agy again and save" }
    if (unifiedSession()) return { failure: "agy uses a unified login now, so a login of the older form is left as it is" }
    const renewed = await refreshAgyLogin(blob)
    if ("blob" in renewed) return { snapshot: { ...snapshot, files: { ...snapshot.files, [KEYCHAIN_FILE]: renewed.blob } } }
    const viaAgy = renewed.clientRefused ? await renewThroughAgy(blob) : undefined
    if (viaAgy === undefined) return renewed.clientRefused ? { failure: `${renewed.failure.split(";")[0]}; without agy's client secret only the live login renews, through agy: load this slot, then refresh` } : renewed
    if ("failure" in viaAgy) return viaAgy
    return { snapshot: { ...snapshot, files: { ...snapshot.files, [KEYCHAIN_FILE]: viaAgy.blob } }, alreadyLive: true }
  },

  renewalMarginMs: () => EXPIRY_DELTA_MS,

  async writeRenewal(renewed: Snapshot): Promise<void> {
    await writeLive(slotBlob(renewed))
  },

  async quotaWithReason(snapshot: Snapshot): Promise<LiveUsage | QuotaUnavailable | null> {
    const unified = snapshot.files[UNIFIED_FILE]
    const live = keychainSupported() && unifiedSession()
    if (isAgyReference(snapshot) || (unified !== undefined && live && (await readUnified()) === unified)) {
      if (!live) return null
      const result = await run(["agy", "usage", "--json"], { timeoutMs: 30_000 })
      const quota = result.code === 0 && parseUsageOutput(result.stdout)
      if (!quota) return { unavailable: "could not read quota with `agy usage --json`" }
      const reported = await unifiedReference().catch(() => undefined)
      if (reported === undefined) return { unavailable: "could not confirm the account with `agy login --status`" }
      if (reported?.identity.id !== snapshot.identity.id) return { unavailable: "Antigravity account changed while reading quota" }
      return quota
    }
    const token = str(record(loginOf(snapshot)?.token)?.access_token)
    if (!token) return null
    const expiry = expiryOf(snapshot)
    if (expiry !== undefined && expiry <= Date.now()) return null
    const own = await agyQuotaThroughAgy(snapshot.files[KEYCHAIN_FILE])
    if (own) return own
    const usage = await agyUsage(token)
    if (usage === AGY_UNAUTHORIZED) return { unavailable: unified !== undefined ? "Google refused the stored access token: load this slot and run agy once" : "Google refused the stored access token: run agy once, or refresh this slot" }
    return usage
  },
}
