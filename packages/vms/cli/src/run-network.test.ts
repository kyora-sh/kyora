import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApiError, errorCode, VmsClient } from "./api"
import { reattachPolicy, runExec } from "./exec"
import { NetworkWait } from "./network"
import { push, pull } from "./transfer"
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
  standalone?: "exec" | "push" | "pull"
  direct?: boolean
  queued?: boolean
  windowMs?: number
  scaled?: boolean
  timeoutSeconds?: number
  large?: boolean
  json?: boolean
  intercept?: RequestHook
  cut?: boolean
  inject?: (api: VmsClient, server: FakeVmd) => void
  parallel?: boolean
  pauseOutput?: boolean
  grace?: number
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
  const env = { KYORA_VMS_REATTACH_BASE_MS: options.scaled ? "250" : "3", KYORA_VMS_REATTACH_WINDOW_MS: String(options.windowMs ?? 60_000), KYORA_VMS_TIMEOUT_GRACE_MS: String(options.grace ?? 100) }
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
      options.inject?.(api, server)
      const dir = join(root, name)
      const to = join(root, name + "-results")
      mkdirSync(dir)
      mkdirSync(to)
      writeFileSync(join(dir, "input"), name.repeat(1024))
      if (options.large) writeFileSync(join(dir, "extra"), crypto.getRandomValues(new Uint8Array(65536)))
      const gate = "i=0; while [ ! -f finish ]; do i=$((i+1)); [ $i -lt 200 ] || exit 98; sleep 0.01; done"
      const print = options.pauseOutput ? `printf 'first:'; ${gate}; printf 'last'` : "printf 'first:last'"
      const cmd = ["sh", "-c", `${options.parallel ? gate + "; " : ""}cat input > out || exit 99; ${print}; exit ${exit}`]
      if (options.standalone) {
        const op = options.standalone === "exec" ? runExec(api, name, { cmd }, { json: false })
          : options.standalone === "push" ? push(api, name, { dir, git: false }, "/work")
          : pull(api, name, "/work/out", to, undefined, reattachPolicy())
        return { code: await op.then(() => 0, () => 125), complete: false }
      }
      const code = await run(api, { dir, git: false, spec: { name }, wait: options.queued ? 60 : 0, exec: { cmd, timeoutSeconds: options.timeoutSeconds }, outs: ["/work/out"], to, keep: false, json: options.json ?? false })
      const artifact = await Bun.file(join(to, "out")).text().catch(() => null)
      return { code, complete: artifact === name.repeat(1024) }
    }
    const runs = [one("north", options.exit ?? 17)]
    if (options.parallel) runs.push(one("south", 23))
    const results = await Promise.all(runs)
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
  ["single PUT", put, reset, 2],
  ["single PUT", put, simulatedDns, 3],
  ["multipart start", start, timeout, 2],
  ["multipart start", start, simulatedDns, 3],
  ["multipart part", part, refused, 2],
  ["multipart part", part, simulatedDns, 4],
  ["multipart complete", complete, reset, 2],
  ["multipart complete", complete, simulatedDns, 3],
  ["exec POST never arrived", exec, refused, 2],
  ["download before headers", download, simulatedDns, 3],
  ["destroy", destroy, refused, 2],
  ["single PUT", put, "body", 2],
  ["multipart start", start, "body", 2],
  ["multipart part", part, "body", 2],
  ["multipart complete", complete, "body", 2],
  ["download", download, "body", 2],
] as const) {
  const local = route !== poll && (failure === simulatedDns || failure === refused)
  test(`${phase} recovers after ${attempts} failures (${failure === "body" ? "broken body" : failure === timeout ? failure.name : failure.code})`, async () => {
    let calls = 0
    const trial = await exercise({
      direct: route === put, queued: route === poll,
      intercept: async (path, _, send) => {
        if ((!route.test(path) && path !== health) || ++calls > attempts) return send()
        if (failure !== "body") throw failure
        const response = await send()
        const data = new Uint8Array(await response.arrayBuffer())
        return broken(data.subarray(0, data.length / 2), response.headers)
      },
    })
    recovered(trial, 1, local ? 1 : 0)
    expect(calls).toBeGreaterThan(attempts)
  })
}

for (const cut of ["lost POST answer", "timeout", "stream reset before any id", "direct vmd", "old cloud node"] as const) {
  test(`${cut} keeps the VM without replay`, async () => {
    let calls = 0
    const trial = await exercise({
      direct: cut === "direct vmd",
      inject(_, server) { if (cut === "old cloud node") server.options.resumable = false },
      intercept: async (path, _, send) => {
        const reply = await send()
        if (!exec.test(path) || ++calls > 1) return reply
        await reply.text()
        if (cut === "stream reset before any id") return broken('{"type":"star')
        throw cut === "timeout" ? timeout : reset
      },
    })
    expect(calls).toBe(1)
    kept(trial)
  })
}

for (const [cut, from] of [["before started with id header", 0], ["after started", 0], ["mid output", 6], ["after exit before delivery", 10]] as const) {
  test(`stream cut ${cut} resumes at stdout byte ${from} after two failed attaches`, async () => {
    let attaches = 0
    const trial = await exercise({
      pauseOutput: cut !== "after exit before delivery",
      cut: cut === "mid output",
      intercept: async (path, _init, send, server) => {
        if (attach.test(path)) {
          if (++attaches <= 2) throw simulatedDns
          if (cut !== "after exit before delivery") writeFileSync(join(server.work(server.execs[0]!.id), "finish"), "")
        }
        const response = await send()
        if (!exec.test(path) || cut === "mid output") return response
        if (cut === "before started with id header" || cut === "after started") {
          const reader = response.body!.getReader()
          let prefix = ""
          while (!prefix.includes("\n")) {
            const chunk = await reader.read()
            if (chunk.done) throw new Error("no started event")
            prefix += new TextDecoder().decode(chunk.value)
          }
          await reader.cancel()
          if (cut === "before started with id header") return broken(prefix.slice(0, 8), response.headers)
          return broken(prefix.slice(0, prefix.indexOf("\n") + 1))
        }
        const stream = await response.text()
        return broken(stream.slice(0, stream.indexOf('{"type":"exit"')))
      },
    })
    recovered(trial)
    expect(attaches).toBe(3)
    expect(trial.server.attaches.map((a) => a.from)).toEqual([`${from},0`])
  })
}

test("two parallel runs lose all connectivity before either exits and regain it after both exit", async () => {
  let cuts = 0
  let opened = 0
  const before = new Set<string>()
  const after = new Set<string>()
  const trial = await exercise({
    parallel: true, windowMs: 2000,
    intercept: async (path, _, send, server) => {
      if (cuts && after.size < 2) {
        const commands = [...server.commands.values()]
        const seen = commands.every(command => command.exit) ? after : before
        seen.add(path.split("/")[3]!)
        if (seen === before && before.size === 2) {
          for (const command of commands) writeFileSync(join(server.work(command.id), "finish"), "")
        }
        throw simulatedDns
      }
      const response = await send()
      if (exec.test(path) && ++opened === 2) cuts = server.cut()
      return response
    },
  })
  expect(cuts).toBe(2)
  expect(before.size).toBe(2)
  expect(after).toEqual(before)
  recovered(trial, 2)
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

function offline(route: RegExp): RequestHook {
  return async (path, _, send) => {
    if (route.test(path) || path === health) throw simulatedDns
    return send()
  }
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

test("the VM expiry caps local retries", async () => {
  const trial = await exercise({
    scaled: true,
    inject(_api, server) { server.options.defaultTtlSeconds = 120 },
    intercept: offline(download),
  })
  kept(trial, 17)
  expect(trial.elapsed).toBe(120_000)
})

test("the last retry cannot start a command at VM expiry", async () => {
  let expires = 0
  const trial = await exercise({
    scaled: true,
    inject(_api, server) { server.options.defaultTtlSeconds = 120 },
    intercept: async (path, _, send) => {
      if (create.test(path)) expires = Date.now() + 120_000
      if (exec.test(path) && Date.now() < expires) throw refused
      return send()
    },
  })
  expect(trial.elapsed).toBe(120_000)
  expect(trial.server.execs).toHaveLength(0)
  expect(trial.results[0]!.code).toBe(125)
})

test("parallel parts share one outage notice", async () => {
  const parts = new Set<string>()
  const trial = await exercise({
    large: true,
    intercept: async (path, _init, send) => {
      if (path.includes("/parts/") && parts.size < 2) {
        parts.add(path)
        throw refused
      }
      return send()
    },
  })
  recovered(trial)
  expect(parts.size).toBe(2)
})

test("after a normal exit, download and destroy can wait past the command deadline", async () => {
  const starts = new Map<string, number>()
  const trial = await exercise({
    scaled: true, timeoutSeconds: 11,
    intercept: async (path, _init, send) => {
      if (exec.test(path)) {
        const reply = await send()
        await new Promise((resolve) => setTimeout(resolve, 10_000))
        return reply
      }
      if (download.test(path) || destroy.test(path) || path === health) {
        if (!starts.has(path)) starts.set(path, Date.now())
        if (Date.now() - starts.get(path)! < 2_000) throw simulatedDns
      }
      return send()
    },
  })
  recovered(trial, 1, 2)
  expect(trial.elapsed).toBeGreaterThanOrEqual(14_000)
})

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

test("destroy still warns and preserves the command exit when the network stays down", async () => {
  const trial = await exercise({
    scaled: true, windowMs: 42_000,
    intercept: offline(destroy),
  })
  expect(trial.server.execs).toHaveLength(1)
  expect(trial.results).toEqual([{ code: 17, complete: true }])
  expect(trial.elapsed).toBe(44_000)
  expect(trial.notes.join("\n")).toContain(`kyora vms rm ${trial.server.execs[0]!.id}`)
  expect(trial.notes.join("\n")).toContain("WARNING:")
})

for (const direct of [true, false]) {
  for (const failure of ["DNS", "broken body", "ENETDOWN", "ENETUNREACH", "EHOSTUNREACH", "FailedToOpenSocket"]) {
    test(`create fails once on ${failure} (direct: ${direct})`, async () => {
      let calls = 0
      const trial = await exercise({ direct, scaled: true, windowMs: 42_000,
        intercept: async (path, init, send) => {
          if (!create.test(path) || ++calls > 1) return send()
          if (failure === "DNS") throw simulatedDns
          await (await send()).text()
          if (failure !== "broken body") throw Object.assign(new TypeError(), { code: failure })
          return broken("{", new Headers({ "idempotency-key": new Headers(init.headers).get("idempotency-key") ?? "" }))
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

test("an HTTP refusal with a local-looking code never replays exec", async () => {
  let calls = 0
  const trial = await exercise({ intercept: async (path, _, send) => {
    if (!exec.test(path)) return send()
    calls++
    return Response.json({ error: "ENOTFOUND" }, { status: 403 })
  } })
  expect(trial.server.execs).toHaveLength(0)
  expect(calls).toBe(1)
})

test("a connection error reading the complete reply cannot replay the same POST", async () => {
  const posts: string[] = []
  const trial = await exercise({ scaled: true, intercept: async (path, _, send) => {
    const reply = await send()
    if (!complete.test(path)) return reply
    posts.push(path)
    if (posts.length > 1) return reply
    await reply.text()
    return new Response(new ReadableStream({ start(controller) { controller.error(refused) } }))
  } })
  expect(posts).toHaveLength(2)
  expect(posts[0]).not.toBe(posts[1])
  recovered(trial, 1, 0)
})

for (const route of [part, complete, exec, attach, download, destroy]) {
  test(`retryable false ends retries on ${route} after a DNS outage`, async () => {
    let attempts = 0
    const trial = await exercise({ scaled: true, cut: route === attach, intercept: async (path, _, send) => {
      if (!route.test(path)) return send()
      if (++attempts === 1) throw simulatedDns
      return Response.json({ error: "ENOTFOUND", retryable: false }, { status: 503 })
    } })
    expect(attempts).toBe(2)
    expect(trial.notes.filter(line => line.includes("is reachable again"))).toHaveLength(1)
  })
}

for (const [cause, code, elapsed] of [["window", 125, 42_000], ["timeout", 124, 1000], ["Ctrl-C", 130, 0]] as const) {
  test(`a never-sent exec is cleaned up at ${cause} with zero starts`, async () => {
    const posts: number[] = []
    const trial = await exercise({
      scaled: true, windowMs: 42_000, timeoutSeconds: cause === "timeout" ? 1 : undefined, grace: 60_000,
      intercept: async (path, _, send) => {
        if (!exec.test(path)) return send()
        if (cause === "Ctrl-C" && posts.length === 1) process.emit("SIGINT")
        posts.push(Date.now())
        throw refused
      },
    })
    expect(trial.server.execs).toHaveLength(0)
    expect(trial.server.destroyed).toHaveLength(1)
    expect(trial.results[0]!.code).toBe(code)
    if (cause === "Ctrl-C") return expect(posts).toHaveLength(2)
    if (cause === "timeout") expect(posts.at(-1)! - posts[0]!).toBeLessThan(1000)
    expect(trial.elapsed).toBe(elapsed)
    expect(trial.notes.join("\n")).toContain("command never ran")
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

for (const early of [false, true]) {
  test(early ? "a 500 after Ctrl-C gets a second DELETE after two seconds" : "Ctrl-C during the last DELETE leaves it in flight", async () => {
    let calls = 0
    const trial = await exercise({ scaled: true, intercept: async (path, _, send) => {
      if (early && download.test(path)) process.emit("SIGINT")
      if (destroy.test(path)) {
        if (++calls === 1) return new Response(null, { status: 500 })
        if (!early) process.emit("SIGINT")
      }
      return send()
    } })
    expect(trial.server.execs).toHaveLength(1)
    expect([calls, trial.elapsed, trial.results[0]!.code]).toEqual([2, 2000, 130])
    expect(trial.server.destroyed).toHaveLength(1)
  })
}

test("a timed out reattach leaves --out its minute of grace", async () => {
  let start = 0
  const trial = await exercise({ scaled: true, timeoutSeconds: 1, grace: 60_000,
    inject(_, server) { server.options.cutAfter = [1]; server.options.ignoreTimeouts = true },
    intercept: async (path, _, send) => {
      if (attach.test(path)) start ||= Date.now()
      if (start && Date.now() - start < 110_000) throw simulatedDns
      return send()
    },
  })
  expect(trial.server.execs).toHaveLength(1)
  expect(trial.results, trial.notes.join("\n")).toEqual([{ code: 124, complete: true }])
  expect(trial.elapsed).toBeGreaterThanOrEqual(110_000)
  expect(trial.elapsed).toBeLessThan(121_000)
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

for (const recent of [true, false]) {
  test(`25 minutes offline, exit ${recent ? "8" : "25"} minutes before reconnect`, async () => {
    let start = 0
    const trial = await exercise({ scaled: true, json: true, pauseOutput: recent,
      cut: true,
      intercept: async (path, _, send, server) => {
        if (!attach.test(path)) return send()
        start ||= Date.now()
        const elapsed = Date.now() - start
        if (recent && elapsed >= 17 * 60_000 && ![...server.commands.values()][0]!.exit) writeFileSync(join(server.work(server.execs[0]!.id), "finish"), "")
        if (elapsed < 25 * 60_000) throw simulatedDns
        return send()
      },
    })
    expect(trial.server.execs).toHaveLength(1)
    expect(trial.results).toEqual([{ code: recent ? 17 : 125, complete: true }])
    const events = trial.output.trim().split("\n").map(line => JSON.parse(line))
    expect(events.filter(event => event.type === "exit")).toHaveLength(recent ? 1 : 0)
    expect(events.at(-1)).toMatchObject({ type: "summary", exitCode: recent ? 17 : 125, kept: !recent })
    expect(trial.server.attaches.map(a => a.status)).toEqual([recent ? 200 : 404])
    if (!recent) expect(trial.notes.join("\n")).toContain("result is unknown")
  })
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

for (const status of [200, 404]) {
  test(`a health check (${status}) lets a slow transfer finish past the outage window`, async () => {
    let calls = 0
    let probes = 0
    const route = status === 200 ? complete : download
    const trial = await exercise({ windowMs: 80, intercept: async (path, _, send) => {
      if (path === health) {
        probes++
        if (status === 404) return new Response(null, { status })
      }
      if (route.test(path)) {
        if (++calls === 1) throw refused
        await Bun.sleep(120)
      }
      return send()
    } })
    recovered(trial)
    expect(probes).toBe(1)
  })
}

test("idle cap retries the old 70 minutes before using the server default", async () => {
  const idle: number[] = []
  const trial = await exercise({ scaled: true, intercept: async (path, init, send) => {
    if (create.test(path)) {
      idle.push(JSON.parse(String(init.body)).idleSeconds)
      if (idle.length === 1) return Response.json({ error: "quota_exceeded" }, { status: 403 })
    }
    return send()
  } })
  recovered(trial, 1, 0)
  expect(idle).toEqual([5700, 4200])
})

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

for (const standalone of ["exec", "push", "pull"] as const) {
  test(`${standalone} keeps its original retries before the first answer`, async () => {
    let calls = 0
    const trial = await exercise({ standalone, scaled: true, intercept: async () => { calls++; throw refused } })
    expect(trial.server.execs).toHaveLength(0)
    expect(trial.elapsed).toBe({ exec: 0, push: 3000, pull: 600_000 }[standalone])
    expect(trial.notes.join("\n")).not.toContain("for the network")
    if (standalone === "exec") expect(calls).toBe(1)
  })
}

test("a retried download bounds its ranges by the same window", async () => {
  let range: AbortSignal | undefined
  let bounded = false
  let calls = 0
  const trial = await exercise({ windowMs: 80, inject(api) {
    api.download = async () => ++calls === 1 ? broken("partial") : new Response(new ReadableStream({
      async pull(controller) {
        await Bun.sleep(140)
        bounded = range?.aborted === true
        controller.error(reset)
      },
    }), {
      headers: { "content-location": "/stored", "accept-ranges": "bytes", "content-length": String(17 << 20) },
    })
    api.downloadRange = async (_, _from, _to, _etag, signal) => {
      range = signal
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)))
    }
  } })
  expect(trial.server.execs).toHaveLength(1)
  expect(bounded).toBe(true)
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
