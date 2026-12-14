import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { resolve, sep } from "node:path"
import pkg from "../package.json"
import { cost, openrouterPrices, priceFor, type Parts, type Price, type PriceList } from "./prices"
import { openCache, scanProvider, type ScanCounts } from "./tokens-local"
import { PROVIDER_IDS, type ProviderId } from "./types"

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i

/**
 * An ISO 8601 time, or `now`: with an offset (or Z) as it says, without one in this machine's
 * local time, a date alone at its local midnight. Anything else, or a day that does not exist, throws.
 */
export function parseTime(value: string, now = Date.now()): number {
  const text = value.trim()
  if (text.toLowerCase() === "now") return now
  const match = ISO.exec(text)
  if (!match) throw new Error(`"${value}" is not an ISO 8601 time (like 2026-12-03T08:00:00+02:00) or now`)
  const [, y, mo, d, h = "0", mi = "0", s = "0", fraction = "", zone] = match
  const parts = [Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number(fraction.padEnd(3, "0").slice(0, 3))] as const
  const check = new Date(Date.UTC(...parts))
  if (check.getUTCFullYear() !== parts[0] || check.getUTCMonth() !== parts[1] || check.getUTCDate() !== parts[2] || parts[3] > 23 || parts[4] > 59 || parts[5] > 59) {
    throw new Error(`"${value}" names a time that does not exist`)
  }
  if (!zone) return new Date(...parts).getTime()
  if (zone.toUpperCase() === "Z") return check.getTime()
  const sign = zone[0] === "-" ? -1 : 1
  const [hours, minutes] = [Number(zone.slice(1, 3)), Number(zone.slice(-2))]
  if (hours > 23 || minutes > 59) throw new Error(`"${value}" has an offset that does not exist`)
  return check.getTime() - sign * (hours * 60 + minutes) * 60_000
}

export interface ReportOptions {
  since: number
  until: number
  providers?: readonly ProviderId[]
  /** only sessions whose working directory is this one or inside it */
  project?: string
  prices?: PriceList
}

type Counts = Parts & { total_tokens: number }
const zero = (): Counts => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 0 })
function add(target: Counts, event: { input: number; output: number; cacheRead: number; cacheWrite: number }): void {
  target.input_tokens += event.input
  target.output_tokens += event.output
  target.cache_read_tokens += event.cacheRead
  target.cache_write_tokens += event.cacheWrite
  target.total_tokens += event.input + event.output + event.cacheRead + event.cacheWrite
}

/** who served a model: its name says it for the known families, else the harness's own */
export function providerOf(harness: ProviderId, model: string | null, scope: string | null): string {
  const name = (model ?? "").toLowerCase()
  if (name.includes("/")) return name.split("/")[0]!
  if (name.startsWith("claude")) return "anthropic"
  if (/^(gpt|o\d|codex|chatgpt)/.test(name)) return "openai"
  if (name.startsWith("gemini") || name.startsWith("gemma")) return "google"
  if (name.startsWith("grok")) return "xai"
  if (name.startsWith("llama") || name.startsWith("muse")) return "meta"
  if (harness === "opencode" && scope) return scope
  return { claude: "anthropic", codex: "openai", grok: "xai", agy: "google", muse: "meta", opencode: "opencode" }[harness]
}

/** an id that names a session without saying anything about it */
const opaque = (harness: string, id: string) => createHash("sha256").update(`${harness}\0${id}`).digest("hex").slice(0, 16)

interface Session { harness: ProviderId; id: string; parent: string | null; subagent: boolean; project: string | null; first: number; last: number; counts: Counts }

const real = (path: string) => { try { return realpathSync(path) } catch { return resolve(path) } }

/**
 * Every reply on this machine in [since, until), by the time its own log line gives: a session that
 * began before the window counts only its replies inside it. A reply logged in more than one file
 * (a copied subagent log, a fork, a resumed session) counts once, for the session that logged it first.
 * Replies whose logs give no time are stated apart and in no total.
 */
export async function usageReport(options: ReportOptions) {
  const providers = options.providers ?? PROVIDER_IDS
  const scan: ScanCounts = { filesRead: 0, filesCached: 0, skipped: 0 }
  const db = await openCache()
  const notes: string[] = []
  const totals = zero()
  const untimed = { ...zero(), replies: 0 }
  const outside = { ...zero(), replies: 0 }
  const models = new Map<string, { model: string; provider: string; harness: ProviderId; counts: Counts; replies: number }>()
  const hours = new Map<number, { counts: Counts; sessions: Set<string>; models: Map<string, Counts> }>()
  const sessions = new Map<string, Session>()
  try {
    for (const provider of providers) await scanProvider(db, provider, scan)
    const list = providers.map(provider => `'${provider}'`).join(", ")
    const info = new Map<string, { parent: string | null; subagent: boolean; project: string | null }>()
    for (const raw of db.query(`SELECT f.provider AS harness, s.id AS id, max(s.parent) AS parent, max(s.subagent) AS subagent, max(s.project) AS project
      FROM sessions s JOIN files f ON f.id = s.file WHERE f.active = 1 AND f.provider IN (${list}) GROUP BY f.provider, s.id`).iterate()) {
      const row = raw as { harness: string; id: string; parent: string | null; subagent: number; project: string | null }
      info.set(`${row.harness}\0${row.id}`, { parent: row.parent, subagent: Boolean(row.subagent), project: row.project })
    }
    const firstSeen = new Map<string, number>()
    for (const raw of db.query(`SELECT f.provider AS harness, e.session AS session, min(e.at) AS at FROM events e JOIN files f ON f.id = e.file
      WHERE f.active = 1 AND f.provider IN (${list}) AND e.session IS NOT NULL GROUP BY f.provider, e.session`).iterate()) {
      const row = raw as { harness: string; session: string; at: number | null }
      firstSeen.set(`${row.harness}\0${row.session}`, row.at ?? Infinity)
    }
    const project = options.project ? real(options.project) : null
    const inProject = (path: string | null) => path !== null && project !== null && (real(path) === project || real(path).startsWith(project.endsWith(sep) ? project : project + sep))

    type Row = { harness: ProviderId; key: string; at: number | null; input: number; output: number; cacheRead: number; cacheWrite: number; model: string | null; scope: string | null; session: string | null }
    let group: Row[] = []
    const settle = () => {
      if (!group.length) return
      const first = group[0]!
      const reply = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      let at: number | null = null
      let model: string | null = null
      let scope: string | null = null
      let owner: Row | undefined
      const rank = (row: Row) => [row.at ?? Infinity, row.session ? firstSeen.get(`${row.harness}\0${row.session}`) ?? Infinity : Infinity, row.session ?? "￿"] as const
      for (const row of group) {
        reply.input = Math.max(reply.input, row.input)
        reply.output = Math.max(reply.output, row.output)
        reply.cacheRead = Math.max(reply.cacheRead, row.cacheRead)
        reply.cacheWrite = Math.max(reply.cacheWrite, row.cacheWrite)
        if (row.at !== null) at = at === null ? row.at : Math.min(at, row.at)
        model ??= row.model
        scope ??= row.scope
        if (!owner) { owner = row; continue }
        const [a, b] = [rank(row), rank(owner)]
        if (a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2])))) owner = row
      }
      group = []
      const harness = first.harness
      const sessionKey = owner?.session ? `${harness}\0${owner.session}` : null
      const meta = sessionKey ? info.get(sessionKey) : undefined
      if (project !== null && !inProject(meta?.project ?? null)) return
      if (at === null) { add(untimed, reply); untimed.replies++; return }
      if (at < options.since || at >= options.until) return
      add(totals, reply)
      const name = model ?? "unknown"
      const provider = providerOf(harness, model, scope)
      const modelKey = `${harness}\0${provider}\0${name}`
      const byModel = models.get(modelKey) ?? { model: name, provider, harness, counts: zero(), replies: 0 }
      add(byModel.counts, reply); byModel.replies++
      models.set(modelKey, byModel)
      const hour = Math.floor(at / 3_600_000) * 3_600_000
      const byHour = hours.get(hour) ?? { counts: zero(), sessions: new Set(), models: new Map() }
      add(byHour.counts, reply)
      const hourModel = byHour.models.get(modelKey) ?? zero()
      add(hourModel, reply)
      byHour.models.set(modelKey, hourModel)
      const session = sessionKey ?? `${harness}\0unknown`
      byHour.sessions.add(session)
      hours.set(hour, byHour)
      const entry = sessions.get(session) ?? { harness, id: owner?.session ?? "unknown", parent: meta?.parent ?? null, subagent: meta?.subagent ?? false, project: meta?.project ?? null, first: at, last: at, counts: zero() }
      entry.first = Math.min(entry.first, at); entry.last = Math.max(entry.last, at)
      add(entry.counts, reply)
      sessions.set(session, entry)
    }
    // a reply's time is its earliest logged one: only replies whose earliest time is in the window, or that have none, are read
    const rows = db.query(`WITH keys AS (SELECT e.key FROM events e JOIN files f ON f.id = e.file WHERE f.active = 1 AND f.provider IN (${list})
        GROUP BY e.key HAVING min(e.at) IS NULL OR (min(e.at) >= ?1 AND min(e.at) < ?2))
      SELECT f.provider AS harness, e.key AS key, e.at AS at, e.input AS input, e.output AS output, e.cacheRead AS cacheRead, e.cacheWrite AS cacheWrite,
      e.model AS model, e.scope AS scope, e.session AS session FROM events e JOIN files f ON f.id = e.file
      WHERE f.active = 1 AND f.provider IN (${list}) AND e.key IN keys ORDER BY f.provider, e.key`)
    for (const raw of rows.iterate(options.since, options.until)) {
      const row = raw as Row
      if (group.length && (group[0]!.harness !== row.harness || group[0]!.key !== row.key)) settle()
      group.push(row)
    }
    settle()
    db.exec("COMMIT")
  } finally { db.close() }

  const prices = options.prices
  const priced = new Map<string, Price | null>()
  const unpriced = new Set<string>()
  const costOf = (modelKey: string, counts: Counts): number | null => {
    if (!prices) return null
    const model = models.get(modelKey)
    if (!model) return null
    if (!priced.has(modelKey)) priced.set(modelKey, model.model === "unknown" ? null : priceFor(prices, model.model, model.provider))
    const price = priced.get(modelKey)
    return price ? cost(counts, price) : null
  }
  const round = (value: number) => Math.round(value * 1e9) / 1e9
  const sumCosts = (entries: [string, Counts][]) => {
    let total = 0
    for (const [key, counts] of entries) {
      const value = costOf(key, counts)
      if (value === null) { if (counts.total_tokens) unpriced.add(key) } else total += value
    }
    return round(total)
  }

  const byModel = [...models.entries()].sort(([, a], [, b]) => b.counts.total_tokens - a.counts.total_tokens).map(([key, entry]) => {
    const value = costOf(key, entry.counts)
    const price = prices ? priced.get(key) ?? null : undefined
    return {
      model: entry.model, provider: entry.provider, harness: entry.harness, replies: entry.replies, ...entry.counts,
      ...(prices ? {
        price_usd_per_mtok: price ? { input: price.input, output: price.output, cache_read: price.cache_read, cache_write: price.cache_write, openrouter_id: price.id, source: "openrouter", checked_at: prices.checked_at } : null,
        api_cost_usd: value === null ? null : round(value),
      } : {}),
    }
  })
  const byHour = [...hours.entries()].sort(([a], [b]) => a - b).map(([hour, entry]) => ({
    hour: new Date(hour).toISOString(), ...entry.counts, active_sessions: entry.sessions.size,
    ...(prices ? { api_cost_usd: sumCosts([...entry.models.entries()]) } : {}),
  }))
  const bySession = [...sessions.values()].sort((a, b) => a.first - b.first).map(session => ({
    id: opaque(session.harness, session.id), harness: session.harness, kind: session.subagent ? "subagent" : "main",
    parent: session.parent ? opaque(session.harness, session.parent) : null,
    first_message_at: new Date(session.first).toISOString(), last_message_at: new Date(session.last).toISOString(), ...session.counts,
  }))
  const totalCost = prices ? sumCosts([...models.entries()].map(([key, entry]) => [key, entry.counts])) : undefined

  if (untimed.replies) notes.push(`${untimed.replies} replies (${untimed.total_tokens} tokens) have no time in their logs: stated under untimed, in no total`)
  if (scan.skipped) notes.push(`${scan.skipped} log lines or files could not be read whole (damaged, being written, or of an unknown layout): the totals may be short by them`)
  if (options.project) notes.push("scoped to one project directory: sessions whose logs record no working directory (agy, Muse, some OpenCode and Grok logs) are left out")
  if (prices) {
    notes.push(`prices: OpenRouter's public list at ${prices.checked_at}, per million tokens; a model maps to an OpenRouter id by its name without a release date or effort suffix, under its provider's prefix, exact ids only`)
    notes.push("cache writes are priced at OpenRouter's input_cache_write; for Anthropic that is the 5-minute write, and Claude Code's 1-hour writes cost more")
    for (const key of unpriced) {
      const model = models.get(key)!
      notes.push(`no public price for ${model.model} (${model.provider}, ${model.harness}): ${model.counts.total_tokens} tokens have a null cost and are left out of every api_cost_usd`)
    }
  }
  const main = bySession.filter(session => session.kind === "main").length
  return {
    tool: { name: pkg.name, version: pkg.version },
    generated_at: new Date().toISOString(),
    window: { since: new Date(options.since).toISOString(), until: new Date(options.until).toISOString() },
    harnesses: [...providers],
    scope: options.project ? "project" : "machine",
    sessions: { main, subagents: bySession.length - main },
    totals: { ...totals, replies: [...models.values()].reduce((sum, model) => sum + model.replies, 0), ...(prices ? { api_cost_usd: totalCost, api_cost_complete: unpriced.size === 0 } : {}) },
    untimed,
    ...(prices ? { prices: { source: prices.source, url: prices.url, checked_at: prices.checked_at } } : {}),
    by_model: byModel,
    by_hour: byHour,
    by_session: bySession,
    files: { read: scan.filesRead, cached: scan.filesCached, unreadable: scan.skipped },
    notes,
  }
}

export type UsageReport = Awaited<ReturnType<typeof usageReport>>

export async function usageCommand(providers: readonly ProviderId[], args: { since?: string; until?: string; prices?: string; project?: string; json: boolean }): Promise<void> {
  if (!args.since) throw new Error("--until, --prices and --project need --since")
  const now = Date.now()
  const since = parseTime(args.since, now)
  const until = parseTime(args.until ?? "now", now)
  if (until <= since) throw new Error("--until must be later than --since")
  if (args.prices !== undefined && args.prices !== "openrouter") throw new Error(`--prices takes openrouter, not "${args.prices}"`)
  const prices = args.prices ? await openrouterPrices().catch((error: Error) => { throw new Error(`could not read OpenRouter's model list: ${error.message}`) }) : undefined
  const report = await usageReport({ since, until, providers, project: args.project, prices })
  if (args.json) return console.log(JSON.stringify(report, null, 2))
  const n = (value: number) => value.toLocaleString("en-US")
  const out = [
    `${report.window.since} to ${report.window.until} (${report.scope === "project" ? "one project" : "this machine"})`,
    `total ${n(report.totals.total_tokens)}: input ${n(report.totals.input_tokens)}, output ${n(report.totals.output_tokens)}, cache read ${n(report.totals.cache_read_tokens)}, cache write ${n(report.totals.cache_write_tokens)}`,
    `sessions: ${report.sessions.main} main, ${report.sessions.subagents} subagents`,
    ...(report.totals.api_cost_usd !== undefined ? [`API cost at OpenRouter prices: $${report.totals.api_cost_usd.toFixed(2)}${report.totals.api_cost_complete ? "" : " (some models unpriced, see notes)"}`] : []),
    "",
    ...report.by_model.map(model => `${model.harness.padEnd(9)}${model.model.padEnd(32)}${n(model.total_tokens).padStart(18)}`),
    ...(report.notes.length ? ["", ...report.notes] : []),
  ]
  console.log(out.join("\n"))
}
