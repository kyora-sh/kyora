/** US dollars per million tokens; null where the list gives no price for that kind */
export interface Price {
  input: number | null
  output: number | null
  cache_read: number | null
  cache_write: number | null
  /** the OpenRouter model id the price is listed under */
  id: string
}

export interface PriceList {
  source: "openrouter"
  url: string
  checked_at: string
  models: Map<string, Price>
}

export const OPENROUTER_MODELS = "https://openrouter.ai/api/v1/models"

const perMillion = (value: unknown): number | null => {
  const number = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 1e6 * 1e6) / 1e6 : null
}

/** OpenRouter's public model list: no key, no query, nothing about this machine is sent */
export async function openrouterPrices(url = process.env.KYORA_OPENROUTER_MODELS_URL || OPENROUTER_MODELS): Promise<PriceList> {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`OpenRouter's model list answered ${response.status}`)
  const body = await response.json() as { data?: unknown }
  if (!Array.isArray(body.data)) throw new Error("OpenRouter's model list has no data array")
  const models = new Map<string, Price>()
  for (const raw of body.data) {
    const model = raw as { id?: unknown; canonical_slug?: unknown; pricing?: Record<string, unknown> }
    if (typeof model.id !== "string" || !model.pricing) continue
    const price: Price = {
      input: perMillion(model.pricing.prompt),
      output: perMillion(model.pricing.completion),
      cache_read: perMillion(model.pricing.input_cache_read),
      cache_write: perMillion(model.pricing.input_cache_write),
      id: model.id,
    }
    models.set(model.id.toLowerCase(), price)
    if (typeof model.canonical_slug === "string" && !models.has(model.canonical_slug.toLowerCase())) models.set(model.canonical_slug.toLowerCase(), price)
  }
  return { source: "openrouter", url, checked_at: new Date().toISOString(), models }
}

/** OpenRouter's name for each provider a model can come from */
const VENDORS: Record<string, string> = { anthropic: "anthropic", openai: "openai", google: "google", xai: "x-ai", "x-ai": "x-ai", meta: "meta-llama" }

/**
 * The OpenRouter ids a model's name maps to, in order: the name as it is, without a release date
 * (`-20250929`) or an effort suffix (`-high`, `-tiered-xhigh`), and Claude's `5-5` as OpenRouter's `5.5`,
 * each under the provider's vendor prefix. Only exact ids match: a model with no listed id has no price.
 */
export function openrouterIds(model: string, provider: string): string[] {
  const name = model.toLowerCase()
  if (name.includes("/")) return [name]
  const vendor = VENDORS[provider]
  if (!vendor) return []
  const bases = new Set<string>([name])
  const undated = name.replace(/-\d{8}$/, "")
  bases.add(undated)
  bases.add(undated.replace(/(?:-tiered)?-(?:minimal|low|medium|high|xhigh|max)$/, ""))
  for (const base of [...bases]) if (base.startsWith("claude-")) bases.add(base.replace(/-(\d+)-(\d+)$/, "-$1.$2"))
  return [...bases].map(base => `${vendor}/${base}`)
}

export function priceFor(list: PriceList, model: string, provider: string): Price | null {
  for (const id of openrouterIds(model, provider)) {
    const price = list.models.get(id)
    if (price) return price
  }
  return null
}

export interface Parts { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }

/** the cost of these tokens at this price, or null when a kind with tokens has no price */
export function cost(parts: Parts, price: Price): number | null {
  const kinds = [[parts.input_tokens, price.input], [parts.output_tokens, price.output], [parts.cache_read_tokens, price.cache_read], [parts.cache_write_tokens, price.cache_write]] as const
  let total = 0
  for (const [tokens, rate] of kinds) {
    if (!tokens) continue
    if (rate === null) return null
    total += tokens * rate / 1e6
  }
  return total
}
