import { join } from "node:path"
import { afterEach, beforeEach } from "bun:test"
import type { Machine } from "./machine"
import { startVendor, type Vendor } from "./vendor"

export const CLAUDE_KEYCHAIN = "Claude Code-credentials"
export const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"

export const inAnHour = () => Date.now() + 3_600_000
/** printed as `1h ago` */
export const anHourAgo = () => Date.now() - 3_600_000

/** Claude Code's credential blob */
export const credentials = (refresh: string, expiresAt: number): string =>
  JSON.stringify({ claudeAiOauth: { accessToken: `AT-${refresh}`, refreshToken: refresh, expiresAt, scopes: ["user:inference"] } })

/** the account slice of .claude.json, as a slot's account.json holds it */
export const account = (email: string): string => `${JSON.stringify({ oauthAccount: { emailAddress: email } }, null, 2)}\n`

export const liveCredentials = (m: Machine): string => join(m.env.CLAUDE_CONFIG_DIR!, ".credentials.json")
export const claudeConfig = (m: Machine): string => join(m.env.CLAUDE_CONFIG_DIR!, ".claude.json")

export function logIntoClaude(m: Machine, email: string, refresh: string, expiresAt = inAnHour()): void {
  m.write(liveCredentials(m), credentials(refresh, expiresAt), 0o600)
  m.write(claudeConfig(m), account(email))
}

export function putClaudeSlot(m: Machine, name: string, email: string, refresh: string, expiresAt = inAnHour(), meta: object = {}): void {
  m.putSlot("claude", name, { account: email }, { "credentials.json": credentials(refresh, expiresAt), "account.json": account(email) }, meta)
}

export const slotCredentials = (m: Machine, name: string): string => m.slot("claude", name, "credentials.json")
export const refreshTokenIn = (m: Machine, path: string): string => m.json(path).claudeAiOauth.refreshToken

export interface ClaudeVendor extends Omit<Vendor, "answer"> {
  /** refresh tokens /token still honours: each renews once, into `<token>-2` */
  valid: Set<string>
  /** answers /token in place of a renewal */
  reply?: () => Response
  /** runs while /token is being answered */
  during?: () => void
  /** the refresh tokens /token was sent */
  spent(): string[]
}

/** Claude's token and usage endpoints on loopback; usage has nothing to report */
export function useClaudeVendor(m: Machine): ClaudeVendor {
  const claude = {} as ClaudeVendor
  beforeEach(() => {
    const vendor = startVendor((seen) => {
      if (seen.path !== "/token") return Response.json({})
      claude.during?.()
      if (claude.reply) return claude.reply()
      const { refresh_token } = JSON.parse(seen.body) as { refresh_token: string }
      if (!claude.valid.delete(refresh_token)) return Response.json({ error: "invalid_grant" }, { status: 400 })
      claude.valid.add(`${refresh_token}-2`)
      return Response.json({ access_token: `AT-${refresh_token}-2`, refresh_token: `${refresh_token}-2`, expires_in: 28_800 })
    })
    Object.assign(claude, vendor, {
      valid: new Set(),
      reply: undefined,
      during: undefined,
      spent: () => vendor.seen.filter((seen) => seen.path === "/token").map((seen) => JSON.parse(seen.body).refresh_token),
    })
    m.env.KYORA_CLAUDE_TOKEN_URL = `${vendor.url}/token`
    m.env.KYORA_CLAUDE_USAGE_URL = `${vendor.url}/usage`
  })
  afterEach(() => claude.stop())
  return claude
}
