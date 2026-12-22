import { afterEach, beforeEach } from "bun:test"
import { join } from "node:path"
import type { Machine } from "./machine"
import { startVendor, type Seen, type Vendor } from "./vendor"

export const MUSE_KEYCHAIN = "ai.meta.dev.credentials"
export const META_API_KEY_NOTE = "[kyora-switch] META_API_KEY is set: Muse uses it instead of the account login, so slot switches do not change what Muse runs as (unset META_API_KEY to use slots)\n"

/** epoch seconds; what is this far off is printed as `resets in 1h` */
export const inAnHour = () => Math.floor(Date.now() / 1000) + 3600

/** the login Muse keeps under `providers.meta`: access token `fake-<token>`, refresh token `fake-refresh-<token>` */
export const meta = (email: string, token: string, extra: object = {}): Record<string, unknown> => ({
  mechanism: "oauth",
  access_token: `fake-${token}`,
  refresh_token: `fake-refresh-${token}`,
  expires_at: 4_070_908_800,
  user_email: email,
  user_full_name: "Fixture User",
  subs_tier_name: "pro",
  is_subs_active: true,
  ...extra,
})

/** a stored API key (`muse auth set`), with no account behind it */
export const apiKey = (key: string): Record<string, unknown> => ({ mechanism: "api_key", api_key: key })

/** a slot's auth.json: the meta entry alone */
export const slotText = (login: object): string => `${JSON.stringify({ providers: { meta: login } }, null, 2)}\n`

export const authFile = (m: Machine): string => join(m.env.XDG_CONFIG_HOME!, "muse", "auth.json")
export const logIntoMuse = (m: Machine, login: object): string => m.write(authFile(m), { providers: { meta: login } }, 0o600)
export const slotFile = (m: Machine, name: string, file = "auth.json"): string => m.slot("muse", name, file)

/** a slot holding `login`, named after its email */
export function putMuseSlot(m: Machine, name: string, login: Record<string, unknown>, slot: object = {}): void {
  m.putSlot("muse", name, { account: login.user_email, plan: login.subs_tier_name ?? "api key" }, { "auth.json": slotText(login) }, slot)
}

/** the browser session of dev.meta.ai, as web-login stores it */
export const webSession = (extra: object = {}) => ({
  cookies: [
    { name: "llama_dev_sess", value: "fake-web-session", domain: "dev.meta.ai", path: "/", expires: inAnHour(), secure: true },
    { name: "datr", value: "fake-datr", domain: ".meta.ai", path: "/", secure: true },
  ],
  userAgent: "FakeChrome/1.0",
  savedAt: 1,
  ...extra,
})

export const webSessionFile = (m: Machine, slot: string): string => m.slot("web-sessions", "muse", `${slot}.json`)
export const putWebSession = (m: Machine, slot: string, session: object = webSession()): string => m.write(webSessionFile(m, slot), `${JSON.stringify(session)}\n`, 0o600)

export interface Portal extends Omit<Vendor, "answer"> {
  /** the login's teams; team 2 has used 80% of its window, every other one 10%, and each 30% of its week */
  teams: string[]
  /** whether a request is logged in */
  accepts: (seen: Seen) => boolean
  /** the status of a request that is not */
  refusal: number
  /** every request so far: its path and what it signed in with */
  asked(): string[]
}

export const byWebSession = (seen: Seen): boolean => (seen.headers.cookie ?? "").includes("llama_dev_sess=fake-web-session")

/** dev.meta.ai on loopback, which takes every request until told otherwise */
export function startPortal(m: Machine, portal = {} as Portal): Portal {
  const vendor = startVendor((seen) => {
    if (!portal.accepts(seen)) return Response.json({ error: "session required" }, { status: portal.refusal })
    if (seen.path === "/api/auth/me") return Response.json({ user_id: "fixture" })
    if (seen.path === "/api/portal/teams") return Response.json({ teams: portal.teams.map((team_id) => ({ team_id, team_name: "fixture" })) })
    const team = /^\/api\/portal\/teams\/([^/]+)\/subscription-quota$/.exec(seen.path)?.[1]
    if (!team || !portal.teams.includes(team)) return Response.json({ error: "not found" }, { status: 404 })
    return Response.json({
      subscription_quota: {
        tier: "Everyday Usage",
        window_weighted_limit: "100",
        window_weighted_used: team === "2" ? "80" : "10",
        window_duration_secs: 18_000,
        window_resets_at: inAnHour(),
        weekly_weighted_limit: "100",
        weekly_weighted_used: "30",
        weekly_resets_at: inAnHour(),
      },
    })
  })
  m.env.KYORA_MUSE_USAGE_URL = vendor.url
  return Object.assign(portal, vendor, {
    teams: ["1"],
    accepts: () => true,
    refusal: 401,
    asked: () => vendor.seen.splice(0).map(({ path, headers }) => `${path} ${headers.authorization ?? `cookie ${headers.cookie}`}`),
  })
}

/** a portal per test */
export function usePortal(m: Machine): Portal {
  const portal = {} as Portal
  beforeEach(() => void startPortal(m, portal))
  afterEach(() => portal.stop())
  return portal
}

/**
 * Runs `script` before the fake `security` answers a call of `kind` for Muse's item (`-i` for any), `$n` being how many
 * of them there were. It may change what the login stores hold, or exit in the call's place.
 */
export function beforeSecurity(m: Machine, kind: "find-generic-password" | "delete-generic-password" | "-i", script: string): void {
  const answer = m.write("security.sh", m.read("bin/security"), 0o755)
  const count = m.at("security.count")
  const ours = kind === "-i" ? "" : ' && [ "$3" = "meta" ]'
  m.tool("security", `if [ "$1" = "${kind}" ]${ours}; then\nn=0\n[ -e "${count}" ] && read -r n < "${count}"\nn=$((n + 1))\necho $n > "${count}"\n${script}\nfi\nexec "${answer}" "$@"`)
}
