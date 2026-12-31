/**
 * Whether anything stands between `fetch` and the network: a test double, a proxy, a tracer, certificates
 * of the user's own. The addon goes past all of them, so it runs a call only when there is none. What
 * can't be told counts as something.
 */

type Loose = Record<PropertyKey, any>

const here = globalThis as Loose
const deno = here.Deno as Loose | undefined
const builtin = (name: string): Loose | undefined => here.process?.getBuiltinModule?.(name)
/** what a script gives, nothing where none can run */
function script(how: "runInThisContext" | "runInNewContext", source: string): any {
  try {
    return builtin("node:vm")?.[how](source)
  } catch {}
}
/** a test runner can run this in a global of its own, with a copy of `process`, while the runtime's `fetch` looks at the main ones */
const main: Loose = (!deno && script("runInThisContext", "globalThis")) || here
const runtime: Loose = builtin("node:process") ?? here.process ?? {}

/** out of a new context, because libraries replace the one here so that their wrappers look like the runtime's own functions */
let toString: ((this: unknown) => string) | null | undefined
function text(value: unknown): string {
  if (typeof value !== "function") return ""
  if (toString === undefined) toString = script("runInNewContext", "Function.prototype.toString") ?? null
  return toString ? toString.call(value) : ""
}

/** how the runtime's own functions begin, as far as versions were looked at */
const OWN = deno
  ? { fetch: /^function fetch\([^)]*\)\s*\{\s*return lazyFetch\(\)\.fetch\(/, setTimeout: /^function setTimeout\([^]*\._apiEnabled\(/ }
  : here.Bun
    ? { fetch: /^function fetch\(\) \{\s*\[native code\]\s*\}$/, setTimeout: /^function setTimeout\(\) \{\s*\[native code\]\s*\}$/ }
    : {
        fetch: /^function fetch\(input, init = undefined\) \{[^]* = require\('internal\/deps\/undici\/undici'\);/,
        setTimeout: /^function setTimeout\(callback, after, [^)]*\) \{\s+validateFunction\(callback, 'callback'\);/,
      }

type Below = [module: string, name: string, own: RegExp]
/** what Node's `fetch` calls in Node's public modules, where anybody can put something else */
const CONNECTS: Below[] = [
  ["node:dns", "lookup", /^function lookup\(hostname, options, callback\) \{\s+let hints = 0;/],
  ["node:net", "connect", /^function connect\(\.\.\.args\) \{\s+const normalized = normalizeArgs\(args\);/],
  ["node:net", "Socket", /^function Socket\(options\) \{\s+if \(!\(this instanceof Socket\)\) return new Socket\(options\);/],
]
const SECURES: Below[] = [
  ["node:tls", "connect", /^function connect\(\.\.\.args\) \{\s+args = normalizeConnectArgs\(args\);/],
  ["node:tls", "createSecureContext", /^function createSecureContext\(options\) \{\s+(if \(!options\) options = kEmptyObject|options \|\|= kEmptyObject);/],
  ["node:tls", "checkServerIdentity", /^function checkServerIdentity\(hostname, cert\) \{\s+const subject = cert\.subject;/],
]
const SOCKET = /^function\(\.\.\.args\) \{\s+let normalized;/

/** functions that were looked at and are the runtime's own */
const known = new WeakSet()
function isOwn(value: any, own: RegExp): boolean {
  if (known.has(value)) return true
  if (!own.test(text(value))) return false
  known.add(value)
  return true
}

const SETTINGS = deno || here.Bun
  ? ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NODE_EXTRA_CA_CERTS", "DENO_CERT", "DENO_TLS_CA_STORE", "DENO_PERMISSION_BROKER_PATH", "DENO_AUDIT_PERMISSIONS", "OTEL_DENO", "OTEL_DENO_TRACING"]
  : ["NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_DEBUG", "SSL_CERT_FILE", "SSL_CERT_DIR", "OPENSSL_CONF"]
/** also flags of a later version, by what they are likely to be called */
const FLAG = /^--?[^=]*(proxy|cert|ca(=|$)|tls|ssl|fips|dns|network|http|fetch|permission|config-file)/i
/** about Node's own HTTP client and server, or without effect; AWS Lambda sets the first one */
const HARMLESS = /^--(max[-_]http[-_]header[-_]size|insecure[-_]http[-_]parser|experimental[-_]fetch)(=|$)/

function granted(name: string, variable?: string): boolean {
  const { state, partial } = deno!.permissions.querySync({ name, variable })
  return state === "granted" && !partial
}

let answered = false
/** for the engine to call when the server has answered it */
export const answer = (): void => void (answered = true)

let started: boolean | undefined
/**
 * Whether the runtime has no settings for its network. Node reads them when it starts, Deno at its first
 * request. One of the addon's stands for that once it is answered: until then settings can still come. A
 * program can delete them before this looks, so what still shows them is asked for too, here and below.
 * Some builds of Node trust what is in SSL_CERT_FILE, and their list of authorities is the bundled one
 * all the same.
 */
function unset(): boolean {
  if (started !== undefined && (!deno || answered)) return started
  if (deno && !granted("env") && !SETTINGS.every((name) => granted("env", name))) return (started = false)
  const { env = {}, execArgv = [], permission } = runtime
  // they are not for Deno
  const flags = deno ? execArgv : [...execArgv, ...(env.NODE_OPTIONS ?? "").split(/\s+/)]
  return (started = permission === undefined && !SETTINGS.some((name) => env[name]) && !flags.some((flag: string) => FLAG.test(flag) && !HARMLESS.test(flag)))
}

/** where Node's `fetch` tells tracers of its requests */
const CHANNELS = [
  ...["create", "bodySent", "bodyChunkSent", "bodyChunkReceived", "headers", "trailers", "error"].map((name) => `undici:request:${name}`),
  ...["beforeConnect", "connected", "connectError", "sendHeaders"].map((name) => `undici:client:${name}`),
  "undici:proxy:connected",
  "net.client.socket",
]
/** undici 8 as Node's `fetch` doesn't ask the first one, which is there for older copies of undici */
const DISPATCHERS = [1, 2, 3, 4, 5].slice(here.process?.versions?.undici?.startsWith("8.") ? 1 : 0).map((version) => Symbol.for(`undici.globalDispatcher.${version}`))
const channels: Loose[] = deno || here.Bun ? [] : CHANNELS.map((name) => builtin("node:diagnostics_channel")?.channel(name)).filter((channel) => channel !== undefined)
const DISPATCH = /^dispatch ?\(opts, handler\) \{\s+if \(!handler \|\| typeof handler !== ["']object["']\) \{/
const seen: unknown[] = []

/** the class as Node has it, or as undici's own package, which puts one there when it is loaded */
const AGENT = /^class (Agent )?extends DispatcherBase \{\s+(static \{\s+__name\(this, "Agent"\);|constructor \(\{ factory = defaultFactory,)/

/** whether it is an agent with nothing set */
function untouched(dispatcher: Loose): boolean {
  if (!AGENT.test(text(dispatcher.constructor))) return false
  const kept = new Map(Object.getOwnPropertySymbols(dispatcher).map((symbol) => [symbol.description, dispatcher[symbol]]))
  const options = kept.get("options")
  return options !== undefined && Object.values(options).every((option) => option == null || option === Infinity) && !kept.get("maxRedirections") && /^function defaultFactory ?\(/.test(text(kept.get("factory")))
}

function dispatchers(scope: Loose): boolean {
  return DISPATCHERS.every((symbol, at) => {
    const dispatcher = scope[symbol]
    if (dispatcher === undefined) return true
    if (dispatcher !== seen[at] && !untouched(dispatcher)) return false
    seen[at] = dispatcher
    return isOwn(dispatcher.dispatch, DISPATCH)
  })
}

const modules = new Map<string, Loose | undefined>()
function module(name: string): Loose | undefined {
  if (!modules.has(name)) modules.set(name, builtin(name))
  return modules.get(name)
}
const untouchedBelow = (functions: Below[]): boolean => functions.every(([from, name, own]) => isOwn(module(from)?.[name], own))

/** Whether requests may go to the server. Deno also holds the address that a name leads to against what is denied, which can't be asked for, so nothing may be. */
const allowed = (): boolean => !deno || granted("net")

/** whether connections are made as Node does it when nothing is set */
function connects(): boolean {
  if (deno || here.Bun) return true
  const net = module("node:net")!
  return untouchedBelow(CONNECTS) && isOwn(net.Socket.prototype.connect, SOCKET) && net.getDefaultAutoSelectFamily() && module("node:dns")!.getDefaultResultOrder() === "verbatim"
}

let certificates: unknown
/** whether servers are checked as Node does it when nothing is set */
function trusted(): boolean {
  if (deno || here.Bun) return true
  const tls = module("node:tls")!
  const crypto = module("node:crypto")!
  if (runtime.env.NODE_TLS_REJECT_UNAUTHORIZED || !untouchedBelow(SECURES)) return false
  if (tls.DEFAULT_MIN_VERSION !== "TLSv1.2" || tls.DEFAULT_MAX_VERSION !== "TLSv1.3" || tls.DEFAULT_ECDH_CURVE !== "auto") return false
  if (tls.DEFAULT_CIPHERS !== crypto.constants.defaultCoreCipherList || crypto.getFips()) return false
  if (!tls.getCACertificates) return true
  const now = tls.getCACertificates("default")
  if (now === certificates) return true
  const own = tls.getCACertificates("bundled")
  if (tls.getCACertificates("extra").length > 0) return false
  if (now.length !== own.length || !now.every((one: string, at: number) => one === own[at])) return false
  certificates = now
  return true
}

/** whether this is the runtime's own `fetch` */
export const own = (fetch: unknown): boolean => OWN.fetch.test(text(fetch))

/** whether nothing is in front of `fetch` now */
function clear(baseUrl: string): boolean {
  if (!unset() || !isOwn(here.setTimeout, OWN.setTimeout) || !connects()) return false
  if (channels.some((channel) => channel.hasSubscribers) || !dispatchers(main) || (main !== here && !dispatchers(here))) return false
  return /^http:/i.test(baseUrl) || trusted()
}

/** on the main global, because a test runner loads this file again and again in one process */
const FRONT = Symbol.for("kyora.front")

/**
 * Whether a request of the runtime's own `fetch` would go straight to the server now. Once something was
 * in front, no request does any more: `fetch` keeps its connections, also one that a mock has made.
 */
export function plain(baseUrl: string): boolean {
  // where nothing can be added to the global, Node keeps the dispatcher to itself
  if (main[FRONT] || !Object.isExtensible(main)) return false
  // the addon's bytes are of the main global
  if (clear(baseUrl)) return main.Uint8Array === here.Uint8Array && allowed()
  main[FRONT] = true
  return false
}
