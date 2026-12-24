// rule.mjs <engine> <order> <row>: puts something in front of `fetch`, makes a call and says who answered it
const on = (name) => process.getBuiltinModule(`node:${name}`)
const library = async (name) => {
  const require = on("module").createRequire(`${process.env.LIBRARIES}/x.js`)
  const all = globalThis.Deno ? require(name) : await import(on("url").pathToFileURL(require.resolve(name)).href)
  return all.default ?? all
}
const double = () => Response.json({ from: "a double" })
let seen = 0

/** counts the calls of a function and makes them */
const counted = (object, name) => {
  const real = object[name]
  object[name] = function (...args) {
    seen++
    return new.target ? Reflect.construct(real, args) : real.apply(this, args)
  }
  object[name].prototype = real.prototype
}
const lookup = (_, options, done) => (seen++, done(null, options.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", 4))
const subscribed = (name) => () => on("diagnostics_channel").subscribe(name, () => seen++)
const mocked = (version) => async () => {
  const { MockAgent, setGlobalDispatcher } = await library(version)
  const agent = new MockAgent()
  agent.disableNetConnect()
  agent.get(new URL(process.env.BASE).origin).intercept({ path: /health/, method: "GET" }).reply(200, { from: "a double" }, { headers: { "content-type": "application/json" } }).persist()
  setGlobalDispatcher(agent)
}
const dispatching = (version, make) => async () => {
  const undici = await library(version)
  undici.setGlobalDispatcher(make(undici))
}
const msw = (version) => async () => {
  const { http, HttpResponse } = await library(version)
  const { setupServer } = await library(`${version}/node`)
  setupServer(http.get(/health/, () => HttpResponse.json({ from: "a double" }))).listen({ onUnhandledRequest: "error" })
}
const nock = (version) => async () => void (await library(version))(new URL(process.env.BASE).origin).persist().get(/health/).reply(200, { from: "a double" })
const traced = (name, file) => async () => {
  const { registerInstrumentations } = await library("@opentelemetry/instrumentation")
  const { NodeTracerProvider, SimpleSpanProcessor } = await library("@opentelemetry/sdk-trace-node")
  new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor({ export: (spans, done) => ((seen += spans.length), done({ code: 0 })), shutdown: async () => {} })] }).register()
  registerInstrumentations({ instrumentations: [new (await library(file))[name]()] })
  if (file.endsWith("net")) on("module").createRequire(import.meta.url)("net")
}
/** Sentry as people set it up, here with a transport that sends nothing */
const sentry = (load) => async () => {
  const Sentry = await load()
  const transport = () => ({ send: async () => ({}), flush: async () => true })
  Sentry.init({ dsn: "https://key@127.0.0.1/1", transport, tracesSampleRate: 1, beforeBreadcrumb: (crumb) => (crumb.category === "fetch" && seen++, crumb) })
}
/** undici 8 in front of an older `fetch`; a bundler can give its classes the names that Node's own have */
const wrapped = (named) => async () => {
  await used()
  const { Dispatcher, ProxyAgent, Dispatcher1Wrapper } = await library("undici8")
  const wrapper = new Dispatcher1Wrapper(new ProxyAgent(process.env.PROXY))
  const bundled = new Function("Dispatcher", "inner", "__name", `return class Dispatcher1Wrapper extends Dispatcher {
    static { __name(this, "Dispatcher1Wrapper") }
    dispatch(opts, handler) {
      if (opts.allowH2 !== false) { opts = { ...opts, allowH2: false } }
      return inner.dispatch(opts, handler)
    }
  }`)
  globalThis[Symbol.for("undici.globalDispatcher.1")] = named ? new (bundled(Dispatcher, wrapper, () => {}))() : wrapper
}
/** connections go somewhere else for the first of three calls, which `first` makes. The last one is made by another copy of the package */
const outlived = (first) => async () => {
  const net = on("net")
  const { connect } = net
  const { port } = new URL(process.env.PROXY)
  net.connect = (options, ...rest) => connect({ ...options, host: "127.0.0.1", port }, ...rest)
  return async (kyora, engine) => {
    const who = async (client) => (await client.health()).from
    const said = [await first(kyora, who)]
    net.connect = connect
    said.push(await who(kyora))
    const { Kyora } = await import(`./${engine}.mjs?again`)
    said.push(await who(new Kyora({ baseUrl: process.env.BASE, token: "a-token-for-tests", retry: false })))
    return said.join()
  }
}
/** a proxy comes into the environment after a call, which `first` makes and may leave running */
const proxied = (first) => () => async (kyora) => {
  await first(kyora).catch(() => {})
  process.env.HTTP_PROXY = process.env.PROXY
  return kyora.health().then((answer) => answer.from, (error) => error.code)
}
/** a call that the server never answers: only the double's clock ends it */
const ticking = (clock) => async (kyora) => {
  const ended = kyora.me({ retry: false }).then(() => "an answer", (error) => error.code)
  for (let i = 0; i < 50; i++) await new Promise((after) => on("timers").setImmediate(after))
  clock.tick(31_000)
  return ended
}
const own = () => on("fs").readFileSync(process.env.CA, "utf8")
/** the built-in client is there from now on */
const used = async () => void (await (await fetch(`${process.env.BASE}/over`)).text())

/**
 * name: [what is set up, how it is run]. `on`: the runtimes that have it; `addon`: in these orders the addon runs the
 * call, else the TypeScript code; `forget`: the program deletes the variables and flags it was started with; `project`: in a folder with the libraries as its dependencies; `secure`: over TLS, with a certificate of our own; `otherwise`: what is known to answer the addon's side, where `fetch` alone goes to the server; `tries`: how often the addon meets it first
 */
export const rows = {
  "nothing": [null, { addon: ["before"] }],
  "a server and a fetch of its own": [async () => { await import("node:http"); await used() }, { addon: ["before", "new", "used"] }],
  "harmless flags": [null, { addon: ["before"], on: /node/, flags: ["--max-old-space-size=4096", "--enable-source-maps"], env: { NODE_OPTIONS: "--no-deprecation --unhandled-rejections=strict" } }],
  "the flags of AWS Lambda": [null, { addon: ["before"], on: /node/, flags: ["--expose-gc", "--max-http-header-size", "81920"] }],
  "OTEL_DENO_TRACING": [null, { on: /deno/, env: { OTEL_DENO_TRACING: "true", OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9" } }],
  "DENO_AUDIT_PERMISSIONS": [null, { on: /deno/, env: { DENO_AUDIT_PERMISSIONS: "audit.log" } }],
  "timers that are real again": [async () => { const { mock } = await import("node:test"); mock.timers.enable({ apis: ["setTimeout"] }); mock.timers.reset() }, { addon: ["before", "new", "used"] }],
  "no addon": [null, { bare: "none" }],
  "an addon of another version": [null, { bare: "other" }],
  "no getBuiltinModule": [() => void (process.getBuiltinModule = undefined), { orders: ["before"] }],

  "a fetch for this client": [() => ({ fetch: async () => double() }), { orders: ["before"] }],
  "fetch replaced": [() => void (globalThis.fetch = async () => double()), { addon: ["new", "used"] }],
  "Sentry on Node": [sentry(() => library("@sentry/node")), { on: /node/, libraries: true, orders: ["before", "new"] }],
  "Sentry on Deno": [sentry(() => import("@sentry/deno")), { on: /deno/, libraries: true, project: true, addon: ["used"] }],
  "zone.js": [async () => { await library("zone.js/node"); return async (kyora) => (seen += Zone.__symbol__("fetch") in globalThis ? 1 : 0, (await kyora.health()).from) }, { on: /node/, libraries: true }],
  "a wrapper that lies about its text": [() => { const { toString } = Function.prototype; const real = globalThis.fetch; globalThis.fetch = async () => double(); Function.prototype.toString = function () { return toString.call(this === globalThis.fetch ? real : this) } }, { addon: ["new", "used"] }],
  "fetch wrapped": [() => counted(globalThis, "fetch"), { addon: ["new", "used"] }],
  "msw 2": [msw("msw2"), { on: /node/, libraries: true, addon: ["new", "used"] }],
  "msw 3": [msw("msw3"), { on: /node(22|24|26)|node$/, libraries: true }],
  "nock 14": [nock("nock14"), { on: /node/, libraries: true, addon: ["new", "used"] }],
  "nock 15": [nock("nock15"), { on: /node(22|24|26)|node$/, libraries: true }],
  "undici 6 MockAgent": [mocked("undici6"), { on: /node(20|22|24)/, libraries: true }],
  "undici 7 MockAgent": [mocked("undici7"), { on: /node/, libraries: true }],
  "undici 8 MockAgent": [mocked("undici8"), { on: /node(22|24|26)|node$/, libraries: true }],
  "undici 6 ProxyAgent": [dispatching("undici6", ({ ProxyAgent }) => new ProxyAgent(process.env.PROXY)), { on: /node(20|22|24)/, libraries: true }],
  "undici 7 ProxyAgent": [dispatching("undici7", ({ ProxyAgent }) => new ProxyAgent(process.env.PROXY)), { on: /node/, libraries: true }],
  "undici 8 ProxyAgent": [dispatching("undici8", ({ ProxyAgent }) => new ProxyAgent(process.env.PROXY)), { on: /node(22|24|26)|node$/, libraries: true }],
  "undici 7 Agent with settings": [dispatching("undici7", ({ Agent }) => new Agent({ connect: { lookup } })), { on: /node/, libraries: true, host: true }],
  "the built-in agent with settings": [async () => {
    await used().catch(() => {})
    const [one, two] = [1, 2].map((version) => Symbol.for(`undici.globalDispatcher.${version}`))
    const symbol = globalThis[two] ? two : one
    globalThis[symbol] = new globalThis[symbol].constructor({ connect: { lookup } })
  }, { on: /node/, host: true }],
  "undici 6 without settings": [() => library("undici6").then(() => {}), { on: /node/, libraries: true, addon: ["before", "new", "used"] }],
  "undici 7 without settings": [() => library("undici7").then(() => {}), { on: /node/, libraries: true, addon: ["before", "new", "used"] }],
  "undici 8 on an older fetch": [wrapped(false), { on: /node(22|24)/, libraries: true }],
  "undici 8 on an older fetch, bundled": [wrapped(true), { on: /node(22|24)/, libraries: true }],
  "undici 6, which Node 26 does not ask": [mocked("undici6"), { on: /node26/, libraries: true, addon: ["before", "new", "used"] }],
  "undici 6 with a time limit": [dispatching("undici6", ({ Agent }) => new Agent({ headersTimeout: 1000 })), { on: /node(20|22|24)/, libraries: true }],
  "undici 6 with redirections": [dispatching("undici6", ({ Agent }) => new Agent({ maxRedirections: 2 })), { on: /node(20|22|24)/, libraries: true }],
  "a class of its own over undici's Agent": [dispatching("undici7", ({ Agent }) => new (class Own extends Agent {})()), { on: /node/, libraries: true }],
  "undici 7 interceptors": [dispatching("undici7", ({ Agent }) => new Agent().compose((dispatch) => (options, handler) => (seen++, dispatch(options, handler)))), { on: /node/, libraries: true }],
  "a patched dispatcher": [async () => { await used(); for (const version of [1, 2]) { const one = globalThis[Symbol.for(`undici.globalDispatcher.${version}`)]; if (one) counted(one, "dispatch") } }, { on: /node/ }],
  "a patched dispatcher class": [async () => {
    await used()
    for (const version of [1, 2]) {
      let one = globalThis[Symbol.for(`undici.globalDispatcher.${version}`)]
      while (one && !Object.hasOwn(one, "dispatch")) one = Object.getPrototypeOf(one)
      if (one) counted(one, "dispatch")
    }
  }, { on: /node/ }],
  ...Object.fromEntries(["request:create", "request:headers", "request:trailers", "client:sendHeaders"].map((name) => [`a subscriber of undici:${name}`, [subscribed(`undici:${name}`), { on: /node/ }]])),
  "a subscriber of undici:client:connected": [subscribed("undici:client:connected"), { on: /node/, orders: ["before", "new"] }],
  "a subscriber of net.client.socket": [subscribed("net.client.socket"), { on: /node/, orders: ["before", "new"] }],
  "opentelemetry for undici": [traced("UndiciInstrumentation", "@opentelemetry/instrumentation-undici"), { on: /node/, libraries: true }],
  "opentelemetry for net": [traced("NetInstrumentation", "@opentelemetry/instrumentation-net"), { on: /node/, libraries: true, orders: ["before", "new"] }],

  "a patched dns.lookup": [() => { on("dns").lookup = (_, options, done) => (seen++, done(null, options.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", 4)) }, { on: /node/, host: true }],
  "a patched net.connect": [() => counted(on("net"), "connect"), { on: /node/, orders: ["before", "new"] }],
  "a patched net.Socket": [() => counted(on("net"), "Socket"), { on: /node/, orders: ["before", "new"] }],
  "a patched socket.connect": [() => counted(on("net").Socket.prototype, "connect"), { on: /node/, orders: ["before", "new"] }],

  "a mocked connection that outlives its mock": [outlived((kyora, who) => who(kyora)), { on: /node/, orders: ["before", "new"] }],
  "the same, seen by a client with a fetch of its own": [outlived((kyora, who) => who(new kyora.constructor({ baseUrl: process.env.BASE, token: "a-token-for-tests", retry: false, fetch: (...args) => fetch(...args) }))), { on: /node/, orders: ["before", "new"] }],
  "the same, seen by a call whose answer is fetch's own": [outlived(async (kyora) => (await (await kyora.call("getObject", { path: { name: "b", objectKey: "k" } })).json()).from), { on: /node/, orders: ["before", "new"] }],
  "a global that nothing can be added to": [() => void Object.preventExtensions(globalThis), { on: /node/, orders: ["before", "new"] }],
  "a proxy that Node keeps to itself": [() => { Object.preventExtensions(globalThis); on("http").setGlobalProxyFromEnv({ http_proxy: process.env.PROXY }) }, { on: /node26/, orders: ["before", "new"] }],
  "dns.setDefaultResultOrder": [() => on("dns").setDefaultResultOrder("ipv4first"), { on: /node/ }],
  "net.setDefaultAutoSelectFamily": [() => on("net").setDefaultAutoSelectFamily(false), { on: /node/ }],

  "NODE_USE_ENV_PROXY": [null, { on: /node/, env: { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "PROXY" } }],
  "--use-env-proxy": [null, { on: /node(24|26)|node$/, flags: ["--use-env-proxy"], env: { HTTP_PROXY: "PROXY" } }],
  "a proxy in NODE_OPTIONS": [null, { on: /node(24|26)|node$/, env: { NODE_OPTIONS: "--use-env-proxy", HTTP_PROXY: "PROXY" } }],
  "NODE_USE_ENV_PROXY, and no trace of it": [null, { on: /node(24|26)|node$/, env: { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "PROXY", NODE_NO_WARNINGS: "1" }, forget: true }],
  "a proxy in NODE_OPTIONS, and no trace of it": [null, { on: /node(24|26)|node$/, env: { NODE_OPTIONS: "--use-env-proxy", HTTP_PROXY: "PROXY" }, forget: true }],
  "setGlobalProxyFromEnv": [() => void on("http").setGlobalProxyFromEnv({ http_proxy: process.env.PROXY }), { on: /node(24|26)|node$/ }],
  "HTTP_PROXY alone": [null, { on: /node/, env: { HTTP_PROXY: "PROXY" }, addon: ["before"] }],
  "HTTP_PROXY on Deno": [null, { on: /deno/, env: { HTTP_PROXY: "PROXY" } }],
  "http_proxy on Deno": [null, { on: /deno/, env: { http_proxy: "PROXY" } }],
  "ALL_PROXY on Deno": [null, { on: /deno/, env: { ALL_PROXY: "PROXY" } }],
  "HTTP_PROXY set in the program": [() => void (process.env.HTTP_PROXY = process.env.PROXY), { on: /deno/, orders: ["before", "new"] }],
  "HTTP_PROXY set after a call": [proxied((kyora) => kyora.health()), { on: /deno/, orders: ["before", "new"], addon: ["before", "new"] }],
  "HTTP_PROXY set after a call that the server refuses": [proxied((kyora) => new kyora.constructor({ baseUrl: `${process.env.BASE}/refused`, token: "a-token-for-tests", retry: false }).regions()), { on: /deno/, orders: ["before", "new"], addon: ["before", "new"] }],
  "HTTP_PROXY set while a call runs": [proxied(async (kyora) => { kyora.me().catch(() => {}); await new Promise((after) => setTimeout(after, 300)) }), { on: /deno/, orders: ["before", "new"], otherwise: "a proxy" }],
  "HTTP_PROXY set after a call that was aborted on its way": [proxied((kyora) => kyora.me({ signal: AbortSignal.timeout(300) })), { on: /deno/, orders: ["before", "new"], otherwise: "a proxy" }],
  "HTTP_PROXY set after a call of a client with a fetch of its own": [proxied((kyora) => new kyora.constructor({ baseUrl: process.env.BASE, token: "a-token-for-tests", fetch: async () => double() }).health()), { on: /deno/, orders: ["before", "new"] }],
  "HTTP_PROXY set after a call that is refused": [proxied((kyora) => kyora.sandboxes.get("")), { on: /deno/, orders: ["before", "new"] }],
  "HTTP_PROXY set after a call that was aborted before": [proxied((kyora) => kyora.health({ signal: AbortSignal.abort() })), { on: /deno/, orders: ["before", "new"] }],

  "a certificate nobody knows": [null, { secure: true, tries: 1 }],
  "NODE_EXTRA_CA_CERTS": [null, { secure: true, env: { NODE_EXTRA_CA_CERTS: "CA" } }],
  "NODE_EXTRA_CA_CERTS, and no trace of it": [null, { on: /node/, secure: true, env: { NODE_EXTRA_CA_CERTS: "CA" }, forget: true, tries: "maybe" }],
  "NODE_TLS_REJECT_UNAUTHORIZED": [null, { on: /node/, secure: true, env: { NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_NO_WARNINGS: "1" } }],
  "NODE_TLS_REJECT_UNAUTHORIZED on Deno": [null, { on: /deno/, secure: true, env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, tries: 1 }],
  "NODE_TLS_REJECT_UNAUTHORIZED set in the program": [() => { process.env.NODE_NO_WARNINGS = "1"; process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0" }, { on: /node/, secure: true, orders: ["before", "new"] }],
  "--use-openssl-ca": [null, { on: /node/, secure: true, flags: ["--use-openssl-ca"], env: { SSL_CERT_FILE: "CA" } }],
  "a flag in NODE_OPTIONS": [null, { on: /node/, env: { NODE_OPTIONS: "--dns-result-order=ipv4first" } }],
  "OpenSSL's certificates in NODE_OPTIONS": [null, { on: /node/, secure: true, env: { NODE_OPTIONS: "--use-openssl-ca", SSL_CERT_FILE: "CA" } }],
  "--use-openssl-ca, and no trace of it": [null, { on: /node(22|24|26)|node$/, secure: true, flags: ["--use-openssl-ca"], forget: true }],
  "--dns-result-order, and no trace of it": [null, { on: /node/, flags: ["--dns-result-order=ipv4first"], forget: true }],
  "--no-network-family-autoselection, and no trace of it": [null, { on: /node/, flags: ["--no-network-family-autoselection"], forget: true }],
  "--tls-cipher-list, and no trace of it": [null, { on: /node/, secure: true, env: { NODE_OPTIONS: "--tls-cipher-list=TLS_AES_256_GCM_SHA384" }, forget: true }],
  "--tls-min-v1.3, and no trace of it": [null, { on: /node/, secure: true, flags: ["--tls-min-v1.3"], forget: true }],
  "OPENSSL_CONF": [null, { on: /node/, env: { OPENSSL_CONF: "CONF" } }],
  "--use-system-ca": [null, { on: /node(22|24|26)|node$/, flags: ["--use-system-ca"] }],
  "SSL_CERT_FILE": [null, { on: /node/, env: { SSL_CERT_FILE: "CA" } }],
  "SSL_CERT_DIR": [null, { on: /node/, env: { SSL_CERT_DIR: "/nowhere" } }],
  "NODE_USE_SYSTEM_CA": [null, { on: /node(24|26)|node$/, env: { NODE_USE_SYSTEM_CA: "1" } }],
  "--tls-min-v1.3": [null, { on: /node/, flags: ["--tls-min-v1.3"] }],
  "setDefaultCACertificates": [() => on("tls").setDefaultCACertificates([own()]), { on: /node(22|24|26)|node$/, secure: true, orders: ["before", "new"] }],
  "a patched createSecureContext": [() => { const { createSecureContext } = on("tls"); on("tls").createSecureContext = (options) => { const made = createSecureContext(options); seen++; made.context.addCACert(own()); return made } }, { on: /node/, secure: true, orders: ["before", "new"] }],
  "syswide-cas": [async () => (await library("syswide-cas")).addCAs(process.env.CA), { on: /node/, libraries: true, secure: true, orders: ["before", "new"] }],
  "a patched tls.connect": [() => { const { connect } = on("tls"); on("tls").connect = (options, ...rest) => (seen++, connect({ ...options, ca: own() }, ...rest)) }, { on: /node/, secure: true, orders: ["before", "new"] }],
  "a patched checkServerIdentity": [() => counted(on("tls"), "checkServerIdentity"), { on: /node/, secure: true, orders: ["before", "new"] }],
  "tls.DEFAULT_MIN_VERSION": [() => void (on("tls").DEFAULT_MIN_VERSION = "TLSv1.3"), { on: /node/, secure: true, orders: ["before", "new"] }],
  "tls.DEFAULT_ECDH_CURVE": [() => void (on("tls").DEFAULT_ECDH_CURVE = "prime256v1"), { on: /node/, secure: true, orders: ["before", "new"] }],
  "FIPS mode": [() => void (on("crypto").getFips = () => 1), { on: /node/, secure: true, orders: ["before", "new"] }],
  "--cert": [null, { on: /deno/, secure: true, flags: ["--cert", "CA"], tries: 1 }],
  "--unsafely-ignore-certificate-errors": [null, { on: /deno/, secure: true, flags: ["--unsafely-ignore-certificate-errors"], tries: 1 }],
  "DENO_CERT": [null, { on: /deno/, secure: true, env: { DENO_CERT: "CA" } }],
  "DENO_TLS_CA_STORE": [null, { on: /deno/, env: { DENO_TLS_CA_STORE: "system" } }],

  "fake timers": [async () => ticking((await library("@sinonjs/fake-timers")).install({ toNotFake: ["setImmediate", "nextTick", "queueMicrotask", "performance"] })), { libraries: true }],
  "fake timers of node:test": [async () => { const { mock } = await import("node:test"); mock.timers.enable({ apis: ["setTimeout", "Date"] }); return ticking(mock.timers) }, {}],

  "--permission": [null, { on: /node(24|26)|node$/, flags: ["--permission", "--allow-fs-read=*", "--allow-addons"], env: { NODE_NO_WARNINGS: "1" } }],
  "--permission in NODE_OPTIONS, and no trace of it": [null, { on: /node(24|26)|node$/, env: { NODE_OPTIONS: "--permission --allow-fs-read=* --allow-addons", NODE_NO_WARNINGS: "1" }, forget: true }],
  "what it needs and no more": [null, { on: /deno/, only: ["--allow-ffi", "--allow-read", "--allow-net", "--allow-env"], addon: ["before"] }],
  "no ffi": [null, { on: /deno/, only: ["--allow-read", "--allow-net", "--allow-env"] }],
  "no read": [null, { on: /deno/, only: ["--allow-ffi", "--allow-net", "--allow-env"] }],
  "some of env": [null, { on: /deno/, only: ["--allow-ffi", "--allow-read", "--allow-net", "--allow-env=KYORA_TOKEN,KYORA_VMS_URL,BASE,LIBRARIES,CA,PROXY,FORGET"] }],
  "net for one host": [null, { on: /deno/, only: ["--allow-ffi", "--allow-read", "--allow-env", "--allow-net=127.0.0.1"] }],
  "net for another host": [null, { on: /deno/, only: ["--allow-ffi", "--allow-read", "--allow-env", "--allow-net=192.0.2.1"] }],
  "a host whose address is denied": [null, { on: /deno/, localhost: true, only: ["--allow-ffi", "--allow-read", "--allow-env", "--allow-net", "--deny-net=127.0.0.1"] }],
  "the same, with that host allowed": [null, { on: /deno/, localhost: true, only: ["--allow-ffi", "--allow-read", "--allow-env", "--allow-net=localhost", "--deny-net=127.0.0.1"] }],
  "net taken back": [() => void Deno.permissions.revokeSync({ name: "net" }), { on: /deno/ }],
}

if (process.env.BASE) {
  const [engine, order, name, from] = process.argv.slice(2)
  if (process.env.FORGET) {
    for (const name of Object.keys(process.env)) if (name.startsWith("NODE_")) delete process.env[name]
    process.execArgv.length = 0
  }
  const [setup] = rows[name]
  const base = process.env.BASE
  const answered = []
  let call = (kyora) => kyora.health().then((answer) => answer.from, (error) => `${error.code}: ${error.message}`.replace(/\([^]*\)/, "(why)").replace(base, "BASE"))
  let config = {}
  const set = async () => {
    const more = (await setup?.()) ?? {}
    if (typeof more === "function") call = more
    else config = more
  }
  if (order === "before") await set()
  // Deno needs no permission to import a name it can read here
  const { Kyora } = await (from ? import(on("url").pathToFileURL(`${from}/${engine}.mjs`).href) : engine === "pure" ? import("./pure.mjs") : import("./native.mjs"))
  const kyora = new Kyora({ baseUrl: base, token: "a-token-for-tests", retry: false, ...config })
  if (order === "used") answered.push(await kyora.health().then((answer) => answer.from, () => "an error"))
  if (order !== "before") await set()
  seen = 0
  const last = await call(kyora, engine)
  const { setImmediate } = process.getBuiltinModule?.("node:timers") ?? globalThis
  for (let i = 0; i < 20; i++) await new Promise((after) => setImmediate(after))
  console.log(JSON.stringify({ last, seen: seen > 0, first: answered[0] }))
  process.exit(0)
}
