import { createHash } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { NO_BUNFIG } from "./command"
import type { Machine } from "./machine"

const SERVICE = "gemini"
const PREFIX = "go-keyring-base64:"

export const EXPIRED = "2001-01-01T00:00:00Z"

type Doc = Record<string, any>

/** a login document as go-keyring stores it for agy */
export const encodeLogin = (doc: object): string => `${PREFIX}${Buffer.from(JSON.stringify(doc)).toString("base64")}`

export function decodeLogin(blob: string | undefined): Doc {
  if (!blob?.startsWith(PREFIX)) throw new Error(`not a go-keyring value: ${blob}`)
  return JSON.parse(Buffer.from(blob.slice(PREFIX.length), "base64").toString("utf8")) as Doc
}

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")

export const idToken = (claims: object): string => `${segment({ alg: "RS256" })}.${segment(claims)}.fake-signature`

/** agy's older login, one per Google account, with fake tokens only */
export function login(name: string, extra: { expiry?: string; email?: string | null; refresh?: string } = {}): string {
  return encodeLogin({
    token: { access_token: `fake-access-${name}`, token_type: "Bearer", refresh_token: extra.refresh ?? `fake-refresh-${name}`, expiry: extra.expiry ?? "2099-01-01T10:00:00.123456789+02:00" },
    auth_method: "consumer",
    id_token: idToken({ ...(extra.email === null ? {} : { email: extra.email ?? `${name}@example.test` }), sub: `sub-${name}`, azp: "fake-client.apps.example", aud: "fake-client.apps.example" }),
  })
}

/** the unified login agy shares across its apps, with fake tokens only */
export function unifiedLogin(name: string, extra: { expiry?: string; access?: string; refresh?: string; email?: string | null; padding?: string } = {}): string {
  return encodeLogin({
    token: { access_token: extra.access ?? `fake-access-${name}`, token_type: "Bearer", refresh_token: extra.refresh ?? `fake-refresh-${name}`, expiry: extra.expiry ?? "2099-01-01T10:00:00Z" },
    auth_method: "unified",
    ...(extra.padding ? { padding: extra.padding } : {}),
    ...(extra.email === null ? {} : { id_token_email: extra.email ?? `${name}@example.test` }),
  })
}

/** what slot.json says of a unified account */
export function unifiedIdentity(email: string): { id: string; name: string } {
  const hash = createHash("sha256").update(`agy:unified:${email}`).digest("hex")
  return { id: `agy:unified:${hash}`, name: `unified account #${hash.slice(0, 8)}` }
}

/** the fingerprint of a login's refresh token (or of all of it), as slot.json keeps it */
export const fingerprint = (secret: string): string => createHash("sha256").update(`kyora-slot:${secret}`).digest("hex").slice(0, 24)

/** agy's two Keychain items, its session marker, and its slots and backups on a machine */
export class Agy {
  constructor(private readonly m: Machine) {}

  /** puts the fake `agy` on the PATH */
  install(): void {
    this.m.env.FAKE_AGY_LOG = this.m.at("agy.log")
    this.m.tool("agy", `exec "${process.execPath}" --no-env-file --config=${NO_BUNFIG} "${join(import.meta.dir, "fake-agy.ts")}" "$@"`)
  }

  /** every `agy` command line so far */
  get calls(): string[] {
    return this.m.exists("agy.log") ? this.m.read("agy.log").trim().split("\n").map((line) => (JSON.parse(line) as string[]).join(" ")) : []
  }

  get live(): string | undefined {
    return this.m.keychainItem(SERVICE, "antigravity")
  }

  set live(blob: string | undefined) {
    this.m.setKeychainItem(SERVICE, blob ?? null, "antigravity")
  }

  get unified(): string | undefined {
    return this.m.keychainItem(SERVICE, "antigravity-unified")
  }

  set unified(blob: string | undefined) {
    this.m.setKeychainItem(SERVICE, blob ?? null, "antigravity-unified")
  }

  get marker(): string {
    return `${this.m.env.ANTIGRAVITY_GEMINI_DIR}/antigravity-unified-session`
  }

  startUnifiedSession(): void {
    this.m.write(this.marker, "", 0o600)
  }

  /** a slot's stored login: `keychain.txt` of the older form, `unified.txt` of the unified one */
  stored(slot: string, file: "keychain.txt" | "unified.txt"): string {
    return this.m.read(this.m.slot("agy", slot, file))
  }

  files(slot: string): string[] {
    return readdirSync(this.m.slot("agy", slot)).sort()
  }

  /** the logins in the backups, oldest first */
  backups(file: "keychain.txt" | "unified.txt", kind: "backups" | "sync-backups" = "backups"): string[] {
    const root = this.m.slot(kind, "agy")
    return existsSync(root) ? readdirSync(root).sort().map((stamp) => this.m.read(join(root, stamp, file))) : []
  }
}
