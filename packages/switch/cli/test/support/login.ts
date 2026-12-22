import { createHash } from "node:crypto"
import { join } from "node:path"
import type { Machine } from "./machine"

/** an unsigned token with these claims, which is all the CLI reads of one */
export const jwt = (claims: object): string => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`

/** how kyora session and kyora-switch name a refresh token without holding it */
export const fingerprint = (secret: string): string => createHash("sha256").update(`kyora-slot:${secret}`).digest("hex").slice(0, 24)

/** a Codex auth.json for `email`, on the pro plan */
export const codexAuth = (email: string, refresh: string, access = `${refresh}-access`): string =>
  JSON.stringify({ tokens: { id_token: jwt({ email, "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } }), access_token: access, refresh_token: refresh } })

export const codexLive = (m: Machine): string => join(m.env.CODEX_HOME!, "auth.json")

export const logIntoCodex = (m: Machine, email: string, refresh: string, access?: string): string => m.write(codexLive(m), codexAuth(email, refresh, access))

/** a Codex slot as a save long ago would have left it; `meta` adds or replaces slot.json fields */
export function putCodexSlot(m: Machine, name: string, email: string, refresh: string, options: { access?: string; meta?: object } = {}): void {
  m.putSlot("codex", name, { account: email, plan: "pro" }, { "auth.json": codexAuth(email, refresh, options.access) }, options.meta)
}

/** the marker `kyora session creds sync` puts in slot.json */
export const cloudOwned = (refresh: string): object => ({ cloudOwned: { at: 5, by: "kyora session creds sync", fingerprint: fingerprint(refresh) } })

export const codexTokens = (m: Machine, name: string): { access_token: string; refresh_token: string } => m.json(m.slot("codex", name, "auth.json")).tokens
