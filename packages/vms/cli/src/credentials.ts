import { chmod, mkdir, open, rename, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DEFAULT_URL, isCloudOrigin, LEGACY_CLOUD_URL, originOf } from "./client-config"
import { note } from "./output"
import { isFile, readText } from "./runtime"

/** an org token (`kyora vms org use` or `login --org`): it acts as the org, minted by `actor` */
export interface StoredOrgLogin {
  token: string
  id: string
  login: string
  actor: string
  expiresAt?: string | null
}

/** one `kyora vms login`, keyed by origin in credentials.json */
export interface StoredLogin {
  /** the personal token; empty when this origin only has org logins */
  token: string
  login: string
  url: string
  expiresAt?: string | null
  /** org tokens, by the org's handle */
  orgs?: Record<string, StoredOrgLogin>
  /** the org (handle) the CLI acts as here; absent: the personal token */
  use?: string
}

export type Credentials = Record<string, StoredLogin>

const isOrgLogin = (value: unknown): value is StoredOrgLogin =>
  typeof value === "object" && value !== null && typeof (value as StoredOrgLogin).token === "string" && (value as StoredOrgLogin).token.length > 0 && typeof (value as StoredOrgLogin).login === "string"

/** the token a login means: the org in use (when its token is stored), else the personal one; null: neither */
export function activeLogin(login: StoredLogin): { token: string; org: StoredOrgLogin | null } | null {
  const org = login.use ? login.orgs?.[login.use] : undefined
  if (org) return { token: org.token, org }
  return login.token ? { token: login.token, org: null } : null
}

/** meant for any kyora client that signs in to kyora cloud, hence not under kyora-vms/ */
export const credentialsPath = (configBase: string) => join(configBase, "kyora", "credentials.json")

/** a personal token, or at least one org token (an org's member with no access of their own has only those) */
const isLogin = (value: unknown): value is StoredLogin =>
  typeof value === "object" && value !== null && typeof (value as StoredLogin).token === "string" &&
  ((value as StoredLogin).token.length > 0 || Object.values((value as StoredLogin).orgs ?? {}).some(isOrgLogin))

/** the file as it is, so entries this CLI does not understand survive a rewrite */
async function readRaw(path: string): Promise<Record<string, unknown>> {
  if (!(await isFile(path))) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(await readText(path))
  } catch {
    // a damaged file is ignored, loudly, rather than failing every command
    note(`ignoring ${path}: it is not valid JSON (\`kyora vms login\` writes a fresh one)`)
    return {}
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
}

function loginsIn(raw: Record<string, unknown>): Credentials {
  const logins: Credentials = {}
  for (const [origin, value] of Object.entries(raw)) {
    if (!isLogin(value)) continue
    const orgs = Object.fromEntries(Object.entries(value.orgs ?? {}).filter(([, org]) => isOrgLogin(org)))
    logins[origin] = { ...value, login: typeof value.login === "string" ? value.login : "?", orgs, ...(typeof value.use === "string" && orgs[value.use] ? { use: value.use } : { use: undefined }) }
    if (logins[origin]!.use === undefined) delete logins[origin]!.use
  }
  return logins
}

export const readCredentials = async (path: string): Promise<Credentials> => loginsIn(await readRaw(path))

export function loginOrigins(url: string): string[] {
  const origin = originOf(url)
  if (!isCloudOrigin(origin)) return [origin]
  return [origin, origin === DEFAULT_URL ? LEGACY_CLOUD_URL : DEFAULT_URL]
}

const samePerson = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a !== "" && a !== "?" && a.toLowerCase() === b.toLowerCase()

/** the first of one person's two tokens, unless it expired and the second is still good */
function better<T extends { token: string; expiresAt?: string | null }>(first: T, second: T | undefined): T {
  const live = (login: T) => !!login.token && (!login.expiresAt || !(Date.parse(login.expiresAt) <= Date.now()))
  return second?.token && (!first.token || (!live(first) && live(second))) ? second : first
}

/** a login as commands see it: `origin` is the key to save it back under, `merged` the other host's key once its tokens are all in here */
export interface FoundLogin {
  origin: string
  stored: StoredLogin | undefined
  merged?: string
}

/** both kyora cloud hosts' entries as one when they are one person's */
export async function readLogin(path: string, url: string): Promise<FoundLogin> {
  const raw = await readRaw(path)
  const logins = loginsIn(raw)
  const [origin, other] = loginOrigins(url).filter((candidate) => logins[candidate])
  // a new kyora cloud login goes where every version of the CLI looks for it
  if (!origin) return { origin: isCloudOrigin(originOf(url)) ? LEGACY_CLOUD_URL : originOf(url), stored: undefined }
  const stored = logins[origin]!
  const rest = other ? logins[other]! : undefined
  if (!rest || !samePerson(stored.login, rest.login)) return { origin, stored }
  const theirs = Object.entries(rest.orgs ?? {})
  const own = theirs.filter(([, org]) => samePerson(org.actor, stored.login))
  const orgs = { ...stored.orgs }
  for (const [name, org] of own) orgs[name] = orgs[name] && samePerson(orgs[name].actor, stored.login) ? better(orgs[name], org) : (orgs[name] ?? org)
  const { token, expiresAt } = better(stored, rest)
  const use = (raw[origin] as StoredLogin).use
  const all = own.length === theirs.length && own.every(([name, org]) => samePerson(orgs[name]!.actor, org.actor))
  return { origin, stored: { ...stored, token, expiresAt, orgs, ...(use && orgs[use] ? { use } : {}) }, ...(all ? { merged: other } : {}) }
}

/** what a new login as `person` keeps: on kyora cloud only that person's tokens, from either host; elsewhere all of them */
export async function readLoginOf(path: string, url: string, person: string | undefined): Promise<FoundLogin> {
  const found = await readLogin(path, url)
  if (!isCloudOrigin(originOf(url)) || !found.stored) return found
  const orgsOf = (login: StoredLogin) => Object.fromEntries(Object.entries(login.orgs ?? {}).filter(([, org]) => samePerson(org.actor, person)))
  if (samePerson(found.stored.login, person)) return { ...found, stored: { ...found.stored, orgs: orgsOf(found.stored) } }
  const other = loginOrigins(url).find((origin) => origin !== found.origin)!
  const theirs = (await readCredentials(path))[other]
  if (!theirs || !samePerson(theirs.login, person)) return { origin: found.origin, stored: undefined }
  const orgs = orgsOf(theirs)
  return { origin: found.origin, stored: { ...theirs, orgs }, ...(Object.keys(orgs).length === Object.keys(theirs.orgs ?? {}).length ? { merged: other } : {}) }
}

/**
 * Written to a temp file created 0600 and renamed over the old one, in a 0700
 * directory, so the token is never readable by anyone else, not even half-written.
 */
async function writeRaw(path: string, content: Record<string, unknown>): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  if (Object.keys(content).length === 0) {
    await rm(path, { force: true })
    return
  }
  const temp = join(dir, `.credentials.${process.pid}.${Date.now()}.tmp`)
  const handle = await open(temp, "wx", 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(content, null, 2)}\n`)
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export async function saveLogin(path: string, origin: string, login: StoredLogin, merged?: string): Promise<void> {
  const content = await readRaw(path)
  content[origin] = login
  if (merged) delete content[merged]
  await writeRaw(path, content)
}

/** false when there was nothing stored for that origin */
export async function removeLogin(path: string, origin: string): Promise<boolean> {
  const content = await readRaw(path)
  const origins = loginOrigins(origin)
  if (!origins.some(candidate => candidate in content)) return false
  for (const candidate of origins) delete content[candidate]
  await writeRaw(path, content)
  return true
}
