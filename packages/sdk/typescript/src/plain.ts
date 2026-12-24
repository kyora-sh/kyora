/**
 * Whether anything stands between `fetch` and the network: a test double, a proxy, a tracer, certificates
 * of the user's own. The addon goes past all of them, so it runs a call only when there is none. What
 * can't be told counts as something.
 */

type Loose = Record<PropertyKey, any>

const here = globalThis as Loose
const deno = here.Deno as Loose | undefined
const builtin = (name: string): Loose | undefined => here.process?.getBuiltinModule?.(name)
/** a test runner can run this in a global of its own, while the runtime's `fetch` looks at the main one */
const main: Loose = (!deno && builtin("node:vm")?.runInThisContext("globalThis")) || here

const text = (value: unknown): string => (typeof value === "function" ? Function.prototype.toString.call(value) : "")

/** how the runtime's own functions begin, as far as versions were looked at */
const OWN = deno
  ? { fetch: /^function fetch\([^)]*\)\s*\{\s*return lazyFetch\(\)\.fetch\(/, setTimeout: /^function setTimeout\([^]*\._apiEnabled\(/ }
  : here.Bun
    ? { fetch: /^function fetch\(\) \{\s*\[native code\]\s*\}$/, setTimeout: /^function setTimeout\(\) \{\s*\[native code\]\s*\}$/ }
    : {
        fetch: /^function fetch\(input, init = undefined\) \{[^]* = require\('internal\/deps\/undici\/undici'\);/,
        setTimeout: /^function setTimeout\(callback, after, [^)]*\) \{\s+validateFunction\(callback, 'callback'\);/,
      }

const SETTINGS = deno || here.Bun
  ? ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "DENO_TLS_CA_STORE", "OTEL_DENO"]
  : ["NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_DEBUG"]
/** also flags of a later version, by what they are likely to be called */
const FLAG = /^--?[^=]*(proxy|cert|ca(=|$)|tls|ssl|fips|dns|network|http|fetch|permission|config-file)/i

let started: boolean | undefined
/** whether the runtime was started without settings for its network */
function unset(): boolean {
  if (started !== undefined) return started
  if (deno && SETTINGS.some((name) => deno.permissions.querySync({ name: "env", variable: name }).state !== "granted")) return (started = false)
  const { env = {}, execArgv = [] } = here.process ?? {}
  return (started = !SETTINGS.some((name) => env[name]) && ![...execArgv, ...(env.NODE_OPTIONS ?? "").split(/\s+/)].some((flag) => FLAG.test(flag)))
}

/** where Node's `fetch` tells tracers of its requests */
const CHANNELS = [
  ...["create", "bodySent", "bodyChunkSent", "bodyChunkReceived", "headers", "trailers", "error"].map((name) => `undici:request:${name}`),
  ...["beforeConnect", "connected", "connectError", "sendHeaders"].map((name) => `undici:client:${name}`),
  "undici:proxy:connected",
  "net.client.socket",
]
const DISPATCHERS = [1, 2, 3, 4, 5].map((version) => Symbol.for(`undici.globalDispatcher.${version}`))
const channels: Loose[] = deno || here.Bun ? [] : CHANNELS.map((name) => builtin("node:diagnostics_channel")?.channel(name)).filter((channel) => channel !== undefined)
const seen: unknown[] = []

/** whether it is the dispatcher Node makes for itself, with nothing set */
function untouched(dispatcher: Loose): boolean {
  const made = text(dispatcher.constructor)
  if (made.includes('__name(this, "Dispatcher1Wrapper")')) return true
  const kept = Object.getOwnPropertySymbols(dispatcher).map((symbol) => [symbol.description, dispatcher[symbol]] as const)
  const plain = kept.every(([name, value]) => (name === "options" ? Object.values(value).every((option) => option == null) : name === "factory" ? text(value).startsWith("function defaultFactory(") : true))
  return made.includes('__name(this, "Agent")') && plain && kept.some(([name]) => name === "options")
}

function dispatchers(scope: Loose): boolean {
  return DISPATCHERS.every((symbol, at) => {
    const dispatcher = scope[symbol]
    if (dispatcher === undefined) return true
    if (dispatcher !== seen[at] && !untouched(dispatcher)) return false
    seen[at] = dispatcher
    return dispatcher.dispatch === Object.getPrototypeOf(dispatcher).dispatch
  })
}

let tls: Loose | null | undefined
let certificates: unknown
/** whether servers are checked against the certificates that Node comes with */
function trusted(): boolean {
  if (deno) return true
  if (here.process?.env.NODE_TLS_REJECT_UNAUTHORIZED) return false
  tls ??= builtin("node:tls") ?? null
  if (!tls?.getCACertificates) return true
  const now = tls.getCACertificates("default")
  if (now === certificates) return true
  const own = tls.getCACertificates("bundled")
  if (now.length !== own.length || !now.every((one: string, at: number) => one === own[at])) return false
  certificates = now
  return true
}

let timer: unknown
/** whether waits are real */
function timed(): boolean {
  if (here.setTimeout === timer) return true
  if (!OWN.setTimeout.test(text(here.setTimeout))) return false
  timer = here.setTimeout
  return true
}

/** whether this is the runtime's own `fetch` */
export const own = (fetch: unknown): boolean => OWN.fetch.test(text(fetch))

/** whether a request of the runtime's own `fetch` would go straight to the server now */
export function plain(baseUrl: string): boolean {
  return unset() && timed() && !channels.some((channel) => channel.hasSubscribers) && dispatchers(main) && (main === here || (dispatchers(here) && main.Uint8Array === here.Uint8Array)) && (baseUrl.startsWith("http:") || trusted())
}
