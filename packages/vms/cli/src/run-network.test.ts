import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApiError, errorCode, VmsClient } from "./api"
import { reattachPolicy } from "./exec"
import { NetworkWait } from "./network"
import { push } from "./transfer"
import { run } from "./run"
import { KEY, TOKEN, startFakePlatform, startFakeVmd, type FakeVmd } from "../test/support/fake-vmd"

const refused = Object.assign(new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"), { code: "ECONNREFUSED" })
const reset = Object.assign(new TypeError("ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"), { code: "ECONNRESET" })
const timeout = new DOMException("The operation timed out.", "TimeoutError")
const simulatedDns = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })

function broken(prefix: string | Uint8Array, headers?: Headers) {
  const bytes = typeof prefix === "string" ? new TextEncoder().encode(prefix) : prefix
  let sent = false
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(reset)
      controller.enqueue(bytes)
      sent = true
    },
  }, { highWaterMark: 0 }), { headers })
}

type RequestHook = (route: string, init: RequestInit, send: () => Promise<Response>, server: FakeVmd) => Promise<Response>
interface Scenario {
  standalone?: "push"
  direct?: boolean
  queued?: boolean
  windowMs?: number
  scaled?: boolean
  timeoutSeconds?: number
  intercept?: RequestHook
  cut?: boolean
  pauseOutput?: boolean
  exit?: number
}

async function exercise(options: Scenario) {
  const server = options.direct ? await startFakeVmd() : await startFakePlatform({ partSize: 64 * 1024, queueAhead: options.queued ? 0 : undefined })
  const root = mkdtempSync(join(tmpdir(), "kyora-network-"))
  const realFetch = globalThis.fetch
  const realTimeout = globalThis.setTimeout
  const stdout = process.stdout.write
  const stderr = process.stderr.write
  const now = Date.now
  const began = now()
  let clock = began
  const env = { KYORA_VMS_REATTACH_BASE_MS: options.scaled ? "250" : "3", KYORA_VMS_REATTACH_WINDOW_MS: String(options.windowMs ?? 60_000), KYORA_VMS_TIMEOUT_GRACE_MS: "100" }
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const)
  let output = ""
  let errors = ""
  try {
    Object.assign(process.env, env)
    if (options.scaled) {
      if (!options.windowMs) delete process.env.KYORA_VMS_REATTACH_WINDOW_MS
      Date.now = () => clock
      globalThis.setTimeout = ((fn: () => void, ms: number) => {
        if (ms > 10_000) return realTimeout(fn, ms)
        return realTimeout(() => { clock += Math.ceil(ms); fn() }, 0)
      }) as typeof setTimeout
    } else if (!options.windowMs) {
      globalThis.setTimeout = ((fn: () => void, ms: number) => realTimeout(fn, [500, 1000, 2000, 4000, 5000].includes(ms) ? 0 : ms)) as typeof setTimeout
    }
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input))
      if (url.origin !== server.url) throw new Error("unexpected destination")
      const send = () => realFetch(input, init)
      return options.intercept ? options.intercept(`${init.method} ${url.pathname}`, init, send, server) : send()
    }) as typeof fetch
    process.stdout.write = ((chunk: string | Uint8Array, done?: () => void) => {
      output += Buffer.from(chunk).toString()
      done?.()
      return true
    }) as typeof stdout
    process.stderr.write = ((chunk: string | Uint8Array) => {
      errors += String(chunk)
      return true
    }) as typeof stderr

    async function one(name: string, exit: number) {
      const api = new VmsClient({ url: server.url, key: options.direct ? KEY : TOKEN })
      if (options.cut) server.options.cutAfter = [1]
      const dir = join(root, name)
      const to = join(root, name + "-results")
      mkdirSync(dir)
      mkdirSync(to)
      writeFileSync(join(dir, "input"), name.repeat(1024))
      const gate = "i=0; while [ ! -f finish ]; do i=$((i+1)); [ $i -lt 200 ] || exit 98; sleep 0.01; done"
      const print = options.pauseOutput ? `printf 'first:'; ${gate}; printf 'last'` : "printf 'first:last'"
      const cmd = ["sh", "-c", `cat input > out || exit 99; ${print}; exit ${exit}`]
      if (options.standalone) {
        const op = push(api, name, { dir, git: false }, "/work")
        return { code: await op.then(() => 0, () => 125), complete: false }
      }
      const code = await run(api, { dir, git: false, spec: { name }, wait: options.queued ? 60 : 0, exec: { cmd, timeoutSeconds: options.timeoutSeconds }, outs: ["/work/out"], to, keep: false, json: false })
      const artifact = await Bun.file(join(to, "out")).text().catch(() => null)
      return { code, complete: artifact === name.repeat(1024) }
    }
    const results = [await one("north", options.exit ?? 17)]
    const notes = errors.trim().split("\n").map((line) => line.replace(/^\[[^\]]+\] /, ""))
    return { server, results, notes, output, elapsed: clock - began }
  } finally {
    process.stdout.write = stdout
    process.stderr.write = stderr
    Date.now = now
    globalThis.fetch = realFetch
    globalThis.setTimeout = realTimeout
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await server.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

type Trial = Awaited<ReturnType<typeof exercise>>

function recovered({ server, results, notes, output }: Trial, count = 1, outages = count) {
  const ids = server.execs.map((exec) => exec.id).sort()
  expect(notes.filter((line) => /this computer can't (reach|resolve) 127\.0\.0\.1.*up to/.test(line)), notes.join("\n")).toHaveLength(outages)
  expect(notes.filter((line) => line.includes("127.0.0.1 is reachable again"))).toHaveLength(outages)
  expect({
    results, output, created: server.created.length, commands: ids.length, distinct: new Set(ids).size,
    destroyed: server.destroyed.slice().sort(), left: server.sandboxes.size,
  }, notes.join("\n")).toEqual({
    results: [17, 23].slice(0, count).map((code) => ({ code, complete: true })),
    output: "first:last".repeat(count), created: count, commands: count, distinct: count,
    destroyed: ids, left: 0,
  })
}

function kept({ server, results, notes }: Trial, code = 125) {
  const [id] = server.sandboxes.keys()
  expect(server.execs).toHaveLength(1)
  expect(results[0]!.code, notes.join("\n")).toBe(code)
  expect(server.destroyed).toEqual([])
  expect(server.sandboxes.size).toBe(1)
  expect(notes.some((line) => line.includes(`kept ${id}`) && line.includes(`kyora vms pull ${id} /work/out --to `))).toBe(true)
}

const health = "GET /v1/health"
const create = /^POST \/v1\/sandboxes$/
const poll = /^GET \/v1\/queue\//
const put = /^PUT .*\/files$/
const start = /^POST .*\/uploads$/
const part = /^PUT .*\/parts\/1$/
const complete = /^POST .*\/complete$/
const exec = /^POST .*\/exec$/
const attach = /^GET .*\/stream$/
const download = /^GET .*\/files$/
const destroy = /^DELETE \/v1\/sandboxes\/sb_\w+$/

for (const [phase, route, failure, attempts] of [
  ["queue poll", poll, refused, 2],
  ["queue poll", poll, simulatedDns, 8],
  ["single PUT", put, simulatedDns, 3],
  ["multipart start", start, timeout, 2],
  ["multipart start", start, simulatedDns, 3],
  ["multipart part", part, simulatedDns, 4],
  ["multipart complete", complete, simulatedDns, 3],
  ["download before headers", download, simulatedDns, 3],
] as const) {
  const local = route !== poll && (failure === simulatedDns || failure === refused)
  test(`${phase} recovers after ${attempts} failures (${failure === timeout ? failure.name : failure.code})`, async () => {
    let calls = 0
    const trial = await exercise({
      direct: route === put, queued: route === poll,
      intercept: async (path, _, send) => {
        if ((!route.test(path) && path !== health) || ++calls > attempts) return send()
        throw failure
      },
    })
    recovered(trial, 1, local ? 1 : 0)
    expect(calls).toBeGreaterThan(attempts)
  })
}

test("timeout keeps the VM without replay", async () => {
  let calls = 0
  const trial = await exercise({
    intercept: async (path, _, send) => {
      const reply = await send()
      if (!exec.test(path) || ++calls > 1) return reply
      await reply.text()
      throw timeout
    },
  })
  expect(calls).toBe(1)
  kept(trial)
})

for (const [phase, route, exit] of [["reattach", attach, 17], ["download", download, 17], ["download", download, 0]] as const) {
  test(`${phase} waits 35 minutes by default, shared with the next phase (exit ${exit})`, async () => {
    let downloads = 0
    const trial = await exercise({
      scaled: true, exit,
      cut: route === attach,
      intercept: async (path, _init, send) => {
        if (download.test(path)) downloads++
        if (route.test(path) || download.test(path) || path === health) throw simulatedDns
        return send()
      },
    })
    kept(trial, route === attach || !exit ? 125 : 17)
    expect(trial.elapsed).toBeGreaterThanOrEqual(35 * 60_000)
    expect(trial.elapsed).toBeLessThan(35 * 60_000 + 300)
    if (route === attach) expect(downloads).toBeLessThanOrEqual(1)
    expect(trial.notes.filter((line) => line.includes("up to 35m00s"))).toHaveLength(1)
    expect(trial.notes.filter((line) => line.includes("still waiting"))).toHaveLength(34)
  })
}

for (const standalone of [undefined, "push"] as const) {
  test(`${standalone ?? "run"} stops after 35 minutes of ENOTFOUND on upload parts even when health always answers`, async () => {
    let since = 0
    let probes = 0
    let fresh = 0
    const trial = await exercise({
      standalone, scaled: true,
      intercept: async (path, init, send) => {
        if (standalone && start.test(path)) return Response.json({ uploadId: "test", partSize: 64 * 1024 })
        if (part.test(path)) {
          since ||= Date.now()
          if (Date.now() - since > 35 * 60_000) return new Response(null, { status: 403 })
          throw simulatedDns
        }
        if (path === health) {
          probes++
          if (init.keepalive === false && new Headers(init.headers).get("connection") === "close") fresh++
        }
        return send()
      },
    })
    expect(trial.results[0]!.code).toBe(125)
    expect(trial.elapsed).toBe(35 * 60_000)
    expect(trial.notes.filter(line => line.includes("this computer can't resolve"))).toHaveLength(1)
    expect(trial.notes.filter(line => line.includes("is reachable again"))).toHaveLength(standalone ? 0 : 1)
    if (!standalone) {
      expect(trial.server.execs).toHaveLength(0)
      expect(trial.server.destroyed).toHaveLength(1)
      expect(trial.notes.join("\n")).not.toContain("kyora vms pull")
    }
    expect(probes).toBeGreaterThan(0)
    expect(fresh).toBe(probes)
  })
}

for (const [phase, offline, next] of [
  ["download", attach, download],
  ["destroy", part, destroy],
  ["keep", download, /^PATCH /],
] as const) {
  test(`${phase} gets one real request after the previous phase exhausted the outage window`, async () => {
    let attempts = 0
    const trial = await exercise({
      scaled: true, windowMs: 42_000,
      cut: phase === "download",
      intercept: async (path, _init, send) => {
        if (offline.test(path) || path === health) throw simulatedDns
        if (next.test(path)) {
          attempts++
          await Bun.sleep(10)
        }
        return send()
      },
    })
    expect(attempts).toBe(1)
    if (phase === "destroy") {
      expect(trial.server.execs).toHaveLength(0)
      expect(trial.server.destroyed).toHaveLength(1)
    } else {
      kept(trial, phase === "keep" ? 17 : 125)
      if (phase === "download") expect(trial.results[0]!.complete).toBe(true)
      else expect(trial.notes.join("\n")).toMatch(/kept .* until \S+Z/)
    }
  })
}

test("the queue stops after eight retries when DNS stays down", async () => {
  let polls = 0
  const trial = await exercise({
    scaled: true, queued: true,
    intercept: async (path, _, send) => {
      if (!poll.test(path)) return send()
      polls++
      throw simulatedDns
    },
  })
  expect(trial.server.execs).toHaveLength(0)
  expect(trial.results[0]!.code).toBe(125)
  expect(polls).toBe(9)
  expect(trial.notes.join("\n")).not.toContain("for the network")
})

for (const direct of [true, false]) {
  for (const failure of ["DNS", "ENETDOWN", "ENETUNREACH", "EHOSTUNREACH", "FailedToOpenSocket"]) {
    test(`create fails once on ${failure} (direct: ${direct})`, async () => {
      let calls = 0
      const trial = await exercise({ direct, scaled: true, windowMs: 42_000,
        intercept: async (path, _, send) => {
          if (!create.test(path) || ++calls > 1) return send()
          if (failure === "DNS") throw simulatedDns
          await (await send()).text()
          throw Object.assign(new TypeError(), { code: failure })
        },
      })
      expect(trial.server.execs).toHaveLength(0)
      expect([calls, trial.elapsed, trial.results[0]!.code]).toEqual([1, 0, 125])
    })
  }
}

for (const code of ["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "FailedToOpenSocket"]) {
  test(`${code} after receipt never repeats exec or completes the same upload twice`, async () => {
    const seen: string[] = []
    const trial = await exercise({
      intercept: async (path, _, send) => {
        const reply = await send()
        if (!exec.test(path) && !complete.test(path)) return reply
        seen.push(path)
        if (seen.length === 2) return reply
        await reply.text()
        throw Object.assign(new TypeError(), { code })
      },
    })
    expect(seen).toHaveLength(3)
    expect(new Set(seen).size).toBe(3)
    kept(trial)
    expect(trial.notes.join("\n")).toContain("no answer to the command")
  })
}

test("a never-sent exec keeps its key and shrinks only the timeout", async () => {
  const bodies = new Set<string>()
  const timeouts: number[] = []
  const trial = await exercise({ scaled: true, direct: true, timeoutSeconds: 30,
    intercept: async (path, init, send) => {
      if (exec.test(path)) {
        const { timeoutSeconds, ...body } = JSON.parse(String(init.body))
        bodies.add(JSON.stringify(body))
        timeouts.push(timeoutSeconds)
        const code = ["DNS_ENOTFOUND", "DNS_EAI_AGAIN", "ConnectionRefused", "ENOTFOUND"][timeouts.length - 1]
        if (code) throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code }) })
      }
      return send()
    },
  })
  recovered(trial)
  expect(bodies.size).toBe(1)
  expect([...bodies][0]).toContain("kyora-vms:")
  expect(timeouts.at(-1)!).toBeLessThan(30)
})

for (const route of [attach, download]) {
  for (const failure of ["502", "broken body"]) {
    test(`${route} survives ${failure} after 25 minutes without DNS`, async () => {
      let start = 0
      let failed = false
      const trial = await exercise({ scaled: true, pauseOutput: route === attach,
        cut: route === attach,
        intercept: async (path, _, send, server) => {
          if (path !== health && !route.test(path)) return send()
          if (!start) {
            start = Date.now()
            if (route === download) return broken("partial")
          }
          if (Date.now() - start < 25 * 60_000) throw simulatedDns
          if (path !== health && !failed) {
            failed = true
            if (route === attach) writeFileSync(join(server.work(server.execs[0]!.id), "finish"), "")
            return failure === "502" ? new Response(null, { status: 502 }) : broken("{")
          }
          return send()
        },
      })
      expect(failed).toBe(true)
      recovered(trial)
    })
  }
}

for (const route of [download, attach]) {
  test(`one last real try at the window end for ${route}`, async () => {
    let start = 0
    const trial = await exercise({ scaled: true, windowMs: 42_000, cut: route === attach,
      intercept: async (path, _, send) => {
        if (exec.test(path)) start = Date.now()
        if (route.test(path) || path === health) {
          if (Date.now() - start < 42_000) throw simulatedDns
          await Bun.sleep(10)
        }
        return send()
      },
    })
    recovered(trial)
    expect(trial.elapsed).toBe(42_000)
  })
}

test("Bun sends one POST when a reused socket closes after the server read it", async () => {
  let first: unknown
  let reused = false
  let posts = 0
  const server = createServer(async (req, res) => {
    if (req.method === "GET") { first = req.socket; return res.end("ok") }
    for await (const _ of req) {}
    reused ||= first === req.socket
    posts++
    req.socket.end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  try {
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port
    await (await fetch(url)).text()
    await expect(fetch(url, { method: "POST", body: "{}" })).rejects.toMatchObject({ code: "ECONNRESET" })
    expect(reused).toBe(true)
    expect(posts).toBe(1)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

const denoError = (phase: string) => new TypeError("fetch failed", { cause: new Error(`error sending request for url (https://caller.invalid/): client error ${phase}`) })

for (const [name, error, code] of [
  ["Node's lookup", new TypeError("fetch failed", { cause: simulatedDns }), "ENOTFOUND"],
  ["Deno's lookup", denoError("(Connect): dns error: failed to lookup address information: Name or service not known"), "ENOTFOUND"],
  ["Deno's refused connection", denoError("(Connect): tcp connect error: Connection refused (os error 111)"), "ECONNREFUSED"],
  ["Deno's unreachable network", denoError("(Connect): tcp connect error: Network is unreachable (os error 101)"), "ENETUNREACH"],
  ["Deno's cut after the request left", denoError("(SendRequest): connection closed before message completed"), undefined],
  ["a server's text in Deno's error", denoError("(SendRequest): http2 error: : client error (Connect): dns error"), undefined],
] as const) test(`${name} reads as ${code ?? "no code"}`, () => {
  const wrapped = new ApiError("can't reach the server", 0)
  wrapped.cause = error
  expect([errorCode(error), errorCode(wrapped)]).toEqual([code, code])
})

test("an answer to a request from before the outage doesn't give it a new clock", async () => {
  const api = Object.assign(new VmsClient({ url: "https://caller.invalid", key: KEY }), { hasAnswered: true })
  const network = new NetworkWait(api, { ...reattachPolicy(), windowMs: 1_000, localWindowMs: 1_000, baseDelayMs: 20, maxDelayMs: 20 })
  const older = Promise.withResolvers<string>()
  const early = network.retry(() => older.promise)
  await Bun.sleep(5)
  const began = performance.now()
  setTimeout(() => older.resolve("sent before the outage"), 700)
  await expect(network.retry(async () => { throw simulatedDns })).rejects.toThrow("still unreachable")
  expect(await early).toBe("sent before the outage")
  expect(performance.now() - began).toBeLessThan(1_500)
})
