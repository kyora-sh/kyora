import { afterEach, beforeEach } from "bun:test"
import { dlopen, FFIType } from "bun:ffi"
import { closeSync, constants, openSync, rmdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Machine } from "./machine"
import { startVendor, type Vendor } from "./vendor"

export const CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828"
/** auth.json's scopes: the account login of today's grok, of pre-OIDC builds and of an enterprise deployment, and the stored API key */
export const ACCOUNT = `https://auth.x.ai::${CLIENT_ID}`
export const LEGACY = "https://accounts.x.ai/sign-in"
export const ENTERPRISE = "https://idp.acme.example::cli"
export const API_KEY = "xai::api_key"

export type Entries = Record<string, Record<string, unknown>>

/** an account login as `grok login` stores it: session token `fake-session-<token>`, refresh token `fake-refresh-<token>` */
export const session = (email: string, token: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  key: `fake-session-${token}`,
  auth_mode: "oidc",
  create_time: "2026-10-01T00:00:00Z",
  user_id: `user-${token}`,
  email,
  first_name: "Fixture",
  last_name: "User",
  coding_data_retention_opt_out: true,
  refresh_token: `fake-refresh-${token}`,
  expires_at: "2099-01-01T00:00:00Z",
  oidc_issuer: "https://auth.x.ai",
  oidc_client_id: CLIENT_ID,
  ...extra,
})

export const apiKey = (key: string) => ({ key, auth_mode: "api_key", create_time: "2026-10-01T00:00:00Z", user_id: "" })

/** printed as `1h ago` */
export const expired = () => ({ expires_at: new Date(Date.now() - 3_600_000).toISOString() })

/** a slot's auth.json: the login first, then the key */
export const slotText = (entries: Entries): string => `${JSON.stringify(entries, null, 2)}\n`

/** auth.json as grok writes it: scopes sorted, no newline at the end */
export const liveText = (entries: Entries): string => JSON.stringify(Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)

export const authFile = (m: Machine): string => join(m.env.GROK_HOME!, "auth.json")
export const loginLock = (m: Machine): string => `${authFile(m)}.lock`
export const logIntoGrok = (m: Machine, entries: Entries): string => m.write(authFile(m), slotText(entries), 0o600)
export const liveLogin = (m: Machine): Entries => m.json(authFile(m))

/** a slot holding `entries`, named after the email of its login */
export function putGrokSlot(m: Machine, name: string, entries: Entries, identity: object = { account: Object.values(entries)[0]?.email }): void {
  m.putSlot("grok", name, identity, { "auth.json": slotText(entries) })
}

export const slotFile = (m: Machine, name: string): string => m.slot("grok", name, "auth.json")
export const slotLogin = (m: Machine, name: string): Entries => m.json(slotFile(m, name))

/** takes kyora-switch's lock on the grok slots as another kyora-switch would, until the returned function is called */
export function holdSlots(m: Machine): () => void {
  const marker = m.write(m.slot("grok", ".switch.lock.d", `${process.pid}-0199a000-0000-7000-8000-000000000001`), "")
  return () => {
    rmSync(marker)
    // from here on the directory may be the next holder's
    try {
      rmdirSync(dirname(marker))
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code!)) throw error
    }
  }
}

/** whether some process holds flock(2) on `path` */
export function isLocked(path: string): boolean {
  const { flock } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols
  const fd = openSync(path, constants.O_RDWR)
  try {
    return flock(fd, 2 | 4) !== 0
  } finally {
    closeSync(fd)
  }
}

export interface GrokVendor extends Omit<Vendor, "answer"> {
  /** refresh tokens /token still honours: each renews once, into `<token>-2` */
  valid: Set<string>
  /** answers /token in place of a renewal */
  reply?: () => Response
  /** runs while /token is being answered */
  during?: () => void | Promise<void>
  /** the refresh tokens /token was sent */
  spent(): string[]
}

/** xAI's token and usage endpoints on loopback; usage knows only sessions renewed here (`-2`) or by grok (`-grok`), a quarter used */
export function useGrokVendor(m: Machine): GrokVendor {
  const xai = {} as GrokVendor
  const sent = (body: string) => new URLSearchParams(body).get("refresh_token")!
  beforeEach(() => {
    const vendor = startVendor(async (seen) => {
      if (seen.path !== "/token") return /-(2|grok)$/.test(seen.headers.authorization ?? "") ? Response.json({ config: { creditUsagePercent: 25 } }) : new Response(null, { status: 401 })
      await xai.during?.()
      if (xai.reply) return xai.reply()
      const token = sent(seen.body)
      if (!xai.valid.delete(token)) return Response.json({ error: "invalid_grant" }, { status: 400 })
      return Response.json({ access_token: `${token.replace("refresh", "session")}-2`, refresh_token: `${token}-2`, expires_in: 3600 })
    })
    Object.assign(xai, vendor, { valid: new Set(), reply: undefined, during: undefined, spent: () => vendor.seen.filter((seen) => seen.path === "/token").map((seen) => sent(seen.body)) })
    m.env.KYORA_GROK_TOKEN_URL = `${vendor.url}/token`
    m.env.KYORA_GROK_USAGE_URL = `${vendor.url}/usage`
  })
  afterEach(() => xai.stop())
  return xai
}
