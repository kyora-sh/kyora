import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { startCutProxy } from "./support/cut-proxy"
import { breakAfter, type FakeOptions, type FakeVmd } from "./support/fake-vmd"
import { waitFor, write } from "./support/fixtures"
import { outageProxy, type RouteHandler } from "./support/outage"
import { events, failure, ID, notes, useScenarios } from "./support/scenario"

const scenario = useScenarios()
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

interface Options extends FakeOptions {
  direct?: boolean
  timeout?: number
  window?: number
  large?: boolean
  json?: boolean
  tcp?: boolean
  script?: string
}

async function network(options: Options = {}) {
  const { cwd, env, server, spawn } = await scenario({ partSize: 64 * 1024, ...options }, options.direct)
  const dir = join(cwd, "input")
  const to = join(cwd, "results")
  const input = "north".repeat(1024)
  await write(dir, "input", input)
  if (options.large) await Bun.write(join(dir, "extra"), randomBytes(65536))
  env.KYORA_VMS_REATTACH_WINDOW_MS = String(options.window ?? 3000)
  env.KYORA_VMS_TIMEOUT_GRACE_MS = "100"
  let handle: RouteHandler = (_, __, send) => send()
  const proxy = await outageProxy(server.url, (...args) => handle(...args))
  const cut = options.tcp ? startCutProxy(proxy.url) : null
  env.KYORA_VMS_URL = cut?.url ?? proxy.url
  const script = options.script ?? "cat input > out || exit 99; printf 'first:last'; exit 17"
  const args = ["run", "--dir", dir, "--no-git", "--out", "out", "--to", to, "--name", "north"]
  if (options.queueAhead !== undefined) args.push("--wait", "60")
  if (options.timeout) args.push("--timeout", String(options.timeout))
  if (options.json) args.push("--json")
  const run = (intercept?: RouteHandler) => {
    if (intercept) handle = intercept
    const child = spawn(...args, "--", "sh", "-c", script)
    const done = child.done.then(async result => {
      const artifact = await Bun.file(join(to, "out")).text().catch(() => null)
      return { server, results: [{ code: result.code, complete: artifact === input }], notes: notes(result.stderr), output: result.stdout }
    }).finally(() => {
      cut?.stop()
      return proxy.stop()
    })
    return { ...child, done }
  }
  // bun frames streamed responses itself, so cut a fixed-length reply on the socket
  const truncate = async (port: number, reply: Response, bytes: number) => {
    const body = Buffer.from(await reply.arrayBuffer())
    if (bytes >= body.length) throw new Error("expected a longer reply")
    const headers = new Headers(reply.headers)
    headers.delete("transfer-encoding")
    headers.set("content-length", String(body.length))
    headers.set("connection", "close")
    const head = [`HTTP/1.1 ${reply.status} ${reply.statusText}`, ...Array.from(headers, ([name, value]) => `${name}: ${value}`), "", ""].join("\r\n")
    cut!.endReply(port, Buffer.concat([Buffer.from(head), body.subarray(0, bytes)]))
    return new Response(null)
  }
  return { run, env, server, proxy, cut, truncate }
}

interface Trial {
  server: FakeVmd
  results: { code: number; complete: boolean }[]
  notes: string[]
  output: string
}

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

function broken(reply: Response, bytes: number) {
  return new Response(breakAfter(reply.body!, bytes), { headers: reply.headers, status: reply.status })
}

for (const [phase, route, reset] of [
  ["queue poll", poll, true], ["single PUT", put, true], ["multipart complete", complete, true],
  ["single PUT", put, false], ["multipart start", start, false], ["multipart part", part, false],
  ["multipart complete", complete, false], ["download", download, false],
] as const) {
  test(`${phase} recovers after two ${reset ? "connection resets" : "broken bodies"}`, async () => {
    const { run, cut, truncate } = await network({ direct: route === put, queueAhead: route === poll ? 0 : undefined, tcp: true })
    const requests: string[] = []
    const trial = await run(async (path, _, send, port) => {
      if (!route.test(path) || requests.push(path) > 2) return send()
      if (reset) {
        cut!.cut()
        return new Response(null, { status: 500 })
      }
      return truncate(port, await send(), 3)
    }).done
    recovered(trial, 1, 0)
    expect(requests).toHaveLength(3)
    if (route === complete) expect(new Set(requests).size).toBe(3)
  }, 12_000)
}

for (const kind of ["lost POST answer", "stream reset before any id", "direct vmd", "old cloud node"] as const) {
  test(`${kind} keeps the VM without replay`, async () => {
    const { run, cut } = await network({ direct: kind === "direct vmd", resumable: kind !== "old cloud node", tcp: true })
    let calls = 0
    const trial = await run(async (route, _, send) => {
      const reply = await send()
      if (!exec.test(route)) return reply
      calls++
      await reply.text()
      if (kind === "stream reset before any id") return broken(new Response('{"type":"started"}'), 10)
      cut!.cut()
      return new Response(null, { status: 500 })
    }).done
    expect(calls).toBe(1)
    kept(trial)
  })
}

for (const [kind, from] of [["before started with id header", 0], ["after started", 0], ["mid output", 6], ["after exit before delivery", 10]] as const) {
  test(`stream cut ${kind} resumes at stdout byte ${from} after two failed attaches`, async () => {
    const gate = "while [ ! -f finish ]; do sleep 0.02; done"
    const { run, proxy, server } = await network({
      cutAfter: from === 6 ? [1] : undefined,
      script: from === 10 ? undefined : `cat input > out; printf 'first:'; ${gate}; printf last; exit 17`,
    })
    let attaches = 0
    const child = run(async (route, _, send) => {
      if (attach.test(route)) {
        if (++attaches <= 2) return failure(502, "offline")
        if (from !== 10) await Bun.write(join(server.work(server.execs[0]!.id), "finish"), "")
      }
      const reply = await send()
      if (!exec.test(route)) return reply
      proxy.offline()
      if (from === 6) return reply
      if (from === 10) {
        const body = await reply.text()
        return broken(new Response(body), body.indexOf('{"type":"exit"'))
      }
      const reader = reply.body!.getReader()
      let prefix = ""
      while (!prefix.includes("\n")) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error("no started event")
        prefix += new TextDecoder().decode(chunk.value)
      }
      await reader.cancel()
      return kind === "before started with id header"
        ? broken(new Response(prefix, { headers: reply.headers }), 8)
        : broken(new Response(prefix), prefix.indexOf("\n") + 1)
    })
    await waitOffline(child)
    proxy.open()
    recovered(await child.done)
    expect(attaches).toBe(3)
    expect(server.attaches.map(a => a.from)).toEqual([`${from},0`])
  })
}

async function waitOffline(child: { stderr(): string }, count = 1) {
  await waitFor(() => child.stderr().split("for the network").length > count, 3000, "the CLI to report the outage")
}

for (const [phase, previous, next] of [
  ["single PUT", create, put], ["multipart start", create, start], ["multipart part", start, part],
  ["multipart complete", part, complete], ["exec", complete, exec], ["download", exec, download], ["destroy", download, destroy],
] as const) {
  test(`${phase} recovers after connection refusals without replay`, async () => {
    const { run, proxy } = await network({ direct: next === put })
    let tries = 0
    const child = run(async (route, _, send) => {
      if (next.test(route)) tries++
      const reply = await send()
      if (previous.test(route)) proxy.offline()
      return reply
    })
    await waitOffline(child)
    proxy.open()
    recovered(await child.done)
    expect(tries).toBe(1)
  })
}

test("two parallel runs lose connectivity before either exits and regain it after both exit", async () => {
  const gate = "while [ ! -f finish ]; do sleep 0.02; done"
  const { server, cwd, env, spawn } = await scenario()
  const proxy = await outageProxy(server.url, (_, __, send) => send())
  env.KYORA_VMS_URL = proxy.url
  env.KYORA_VMS_REATTACH_WINDOW_MS = "3000"
  try {
    const children = await Promise.all(["north", "south"].map(async (name, i) => {
      const dir = join(cwd, name)
      const to = dir + "-results"
      const input = name.repeat(1024)
      await write(dir, "input", input)
      const script = `${gate}; cat input > out || exit 99; printf 'first:last'; exit ${i ? 23 : 17}`
      return { ...spawn("run", "--dir", dir, "--no-git", "--out", "out", "--to", to, "--name", name, "--", "sh", "-c", script), to, input }
    }))
    await waitFor(() => server.commands.size === 2 && [...server.commands.values()].every(command => command.following === 1))
    proxy.offline()
    expect(server.cut()).toBe(2)
    await Promise.all(children.map(child => waitOffline(child)))
    for (const command of server.commands.values()) {
      expect(command.exit).toBeFalsy()
      await Bun.write(join(server.work(command.id), "finish"), "")
    }
    await waitFor(() => [...server.commands.values()].every(command => command.exit))
    proxy.open()
    const replies = await Promise.all(children.map(child => child.done))
    const results = await Promise.all(children.map(async ({ to, input }, i) => ({
      code: replies[i]!.code, complete: await Bun.file(join(to, "out")).text() === input,
    })))
    recovered({ server, results, notes: replies.flatMap(reply => notes(reply.stderr)), output: replies.map(reply => reply.stdout).join("") }, 2)
    expect(server.attaches.map(a => a.id).sort()).toEqual(server.execs.map(e => e.id).sort())
  } finally {
    await proxy.stop()
  }
}, 10_000)

for (const phase of ["download", "exec"] as const) {
  test(`VM expiry caps offline ${phase} retries`, async () => {
    const window = 10_000
    const { run, env, proxy, server } = await network({ defaultTtlSeconds: 2, window })
    if (phase === "exec") env.KYORA_VMS_REATTACH_BASE_MS = String(2 * window)
    let created = 0
    let expires = 0
    const child = run(async (route, _, send) => {
      const reply = await send()
      if (create.test(route)) {
        const [sandbox] = server.sandboxes.values()
        created = Date.parse(sandbox!.createdAt)
        expires = Date.parse(sandbox!.expiresAt!)
      }
      if ((phase === "download" ? exec : complete).test(route)) proxy.offline()
      return reply
    })
    await waitOffline(child)
    if (phase === "exec") {
      // the note comes just before the wait: a stop in between would start the whole wait after the expiry
      await Bun.sleep(500)
      process.kill(child.proc.pid, "SIGSTOP")
      try {
        await waitFor(() => Date.now() >= expires, 3000, "VM expiry")
        proxy.open()
      } finally {
        process.kill(child.proc.pid, "SIGCONT")
      }
      await waitFor(() => child.stderr().includes("command never ran"), window)
    }
    const ended = phase === "exec" ? Date.now() : undefined
    const trial = await child.done
    const elapsed = (ended ?? Date.now()) - created
    expect(elapsed).toBeGreaterThanOrEqual(1950)
    expect(elapsed).toBeLessThan(4000)
    if (phase === "download") kept(trial, 17)
    else {
      expect(server.requests.filter(route => exec.test(route))).toEqual([])
      expect(server.execs).toHaveLength(0)
      expect(trial.results[0]!.code).toBe(125)
    }
  }, 15_000)
}

test("a timed out reattach leaves --out its grace period", async () => {
  const { run, env, proxy, server } = await network({ timeout: 1, cutAfter: [1], ignoreTimeouts: true })
  env.KYORA_VMS_TIMEOUT_GRACE_MS = "750"
  let at = 0
  const child = run(async (route, _, send) => {
    if (exec.test(route)) at = Date.now()
    const reply = await send()
    if (exec.test(route)) proxy.offline()
    return reply
  })
  await waitOffline(child)
  await waitFor(() => child.stderr().includes("gave up on the command"), 2500)
  await Bun.sleep(200)
  proxy.open()
  const trial = await child.done
  expect(server.execs).toHaveLength(1)
  expect(trial.results, trial.notes.join("\n")).toEqual([{ code: 124, complete: true }])
  expect(Date.now() - at).toBeGreaterThanOrEqual(1900)
  expect(Date.now() - at).toBeLessThan(2700)
})

test("parallel parts share one outage notice", async () => {
  const { run, proxy, server } = await network({ large: true })
  const child = run(async (route, _, send) => {
    const reply = await send()
    if (start.test(route)) proxy.offline()
    return reply
  })
  await waitOffline(child)
  proxy.open()
  recovered(await child.done)
  expect(new Set(server.partPuts.map(part => part.n)).size).toBe(2)
})

test("after a normal exit, download and destroy can wait past the command deadline", async () => {
  const { run, proxy } = await network({ timeout: 1 })
  const began = Date.now()
  const child = run(async (route, _, send) => {
    const reply = await send()
    if (exec.test(route) || download.test(route)) proxy.offline()
    return reply
  })
  await waitOffline(child)
  await Bun.sleep(1150)
  proxy.open()
  await waitOffline(child, 2)
  proxy.open()
  recovered(await child.done, 1, 2)
  expect(Date.now() - began).toBeGreaterThanOrEqual(1150)
}, 10_000)

for (const direct of [true, false]) {
  test(`a broken create response is never replayed (direct: ${direct})`, async () => {
    const { run } = await network({ direct })
    let calls = 0
    const trial = await run(async (route, request, send) => {
      const reply = await send()
      if (!create.test(route)) return reply
      calls++
      const headers = { "idempotency-key": request.headers.get("idempotency-key") ?? "" }
      return broken(new Response(await reply.text(), { headers }), 1)
    }).done
    expect(trial.server.execs).toHaveLength(0)
    expect([calls, trial.results[0]!.code]).toEqual([1, 125])
  })
}

test("an HTTP refusal with a local-looking code never replays exec", async () => {
  const { run } = await network()
  let calls = 0
  const trial = await run((route, _, send) => {
    if (!exec.test(route)) return send()
    calls++
    return failure(403, "ENOTFOUND")
  }).done
  expect(trial.server.execs).toHaveLength(0)
  expect(calls).toBe(1)
})

test("a connection error reading the complete reply cannot replay the same POST", async () => {
  const { run, truncate } = await network({ tcp: true })
  const posts: string[] = []
  const trial = await run(async (route, _, send, port) => {
    const reply = await send()
    if (complete.test(route) && posts.push(route) === 1) return truncate(port, reply, 2)
    return reply
  }).done
  expect(posts).toHaveLength(2)
  expect(posts[0]).not.toBe(posts[1])
  recovered(trial, 1, 0)
})

for (const [before, route] of [[start, part], [part, complete], [complete, exec], [exec, attach], [exec, download], [download, destroy]] as const) {
  test(`retryable false ends retries on ${route} after a local outage`, async () => {
    const { run, proxy } = await network({ cutAfter: route === attach ? [1] : undefined })
    let attempts = 0
    const child = run(async (path, _, send) => {
      if (route.test(path)) {
        attempts++
        return failure(503, "ENOTFOUND", "refused", { retryable: false })
      }
      const reply = await send()
      if (before.test(path)) proxy.offline()
      return reply
    })
    await waitOffline(child)
    proxy.open()
    const trial = await child.done
    expect(attempts).toBe(1)
    expect(trial.notes.filter(line => line.includes("is reachable again"))).toHaveLength(1)
  })
}

for (const [cause, code] of [["window", 125], ["timeout", 124], ["Ctrl-C", 130]] as const) {
  test(`a never-sent exec is cleaned up at ${cause} with zero starts`, async () => {
    const { run, proxy, server } = await network({ window: cause === "window" ? 300 : 3000, timeout: cause === "timeout" ? 1 : undefined })
    let at = 0
    const child = run(async (route, _, send) => {
      const reply = await send()
      if (complete.test(route)) {
        at = Date.now()
        proxy.offline()
      }
      return reply
    })
    await waitOffline(child)
    if (cause === "Ctrl-C") child.proc.kill("SIGINT")
    await waitFor(() => child.stderr().includes(cause === "Ctrl-C" ? "SIGINT" : "command never ran"), 2000)
    const duration = Date.now() - at
    if (cause !== "Ctrl-C") {
      const limit = cause === "window" ? 300 : 1000
      expect(duration).toBeGreaterThanOrEqual(limit - 10)
      expect(duration).toBeLessThan(limit + 500)
    }
    proxy.open()
    const trial = await child.done
    expect(server.execs).toHaveLength(0)
    expect(server.destroyed).toHaveLength(1)
    expect(trial.results[0]!.code).toBe(code)
  }, 8000)
}

test("an exec delayed by a local outage arrives once with a generated key and a shorter timeout", async () => {
  const { run, proxy, server } = await network({ direct: true, timeout: 30 })
  const bodies: { timeoutSeconds: number; key: string }[] = []
  const child = run(async (route, request, send) => {
    if (exec.test(route)) bodies.push(await request.clone().json() as typeof bodies[number])
    const reply = await send()
    if (put.test(route)) proxy.offline()
    return reply
  })
  await waitOffline(child)
  await Bun.sleep(1050)
  proxy.open()
  recovered(await child.done)
  expect(bodies).toHaveLength(1)
  expect(bodies[0]!.key).toMatch(/^kyora-vms:[0-9a-f-]{36}$/)
  expect(bodies[0]!.timeoutSeconds).toBeLessThan(30)
  expect(server.execs[0]!.timeoutSeconds).toBe(bodies[0]!.timeoutSeconds)
})

for (const early of [false, true]) {
  test(early ? "a 500 after Ctrl-C gets a second DELETE after two seconds" : "Ctrl-C during the last DELETE leaves it in flight", async () => {
    const { run, server } = await network()
    const calls: number[] = []
    const child = run(async (route, _, send) => {
      if (early && download.test(route)) {
        child.proc.kill("SIGINT")
        await waitFor(() => child.stderr().includes("SIGINT"))
      }
      if (destroy.test(route)) {
        if (calls.push(Date.now()) === 1) return new Response(null, { status: 500 })
        if (!early) {
          child.proc.kill("SIGINT")
          await waitFor(() => child.stderr().includes("SIGINT"))
        }
      }
      return send()
    })
    const trial = await child.done
    expect(server.execs).toHaveLength(1)
    expect([calls.length, trial.results[0]!.code]).toEqual([2, 130])
    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(1950)
    expect(server.destroyed).toHaveLength(1)
  }, 8000)
}

for (const recent of [true, false]) {
  test(`recovering connectivity after an exit ${recent ? "8" : "25"} minutes ago`, async () => {
    const { run, proxy, server } = await network({ cutAfter: [1], json: true })
    const child = run(async (route, _, send) => {
      const reply = await send()
      if (exec.test(route)) proxy.offline()
      return reply
    })
    await waitOffline(child)
    const command = await waitFor(() => [...server.commands.values()].find(command => command.exit))
    command.finishedAt = Date.now() - (recent ? 8 : 25) * 60_000
    proxy.open()
    const trial = await child.done
    expect(server.execs).toHaveLength(1)
    expect(trial.results).toEqual([{ code: recent ? 17 : 125, complete: true }])
    const output = events(trial.output)
    expect(output.filter(event => event.type === "exit")).toHaveLength(recent ? 1 : 0)
    expect(output.at(-1)).toMatchObject({ type: "summary", exitCode: recent ? 17 : 125, kept: !recent })
    expect(server.attaches.map(a => a.status)).toEqual([recent ? 200 : 404])
    if (!recent) expect(trial.notes.join("\n")).toContain("result is unknown")
  })
}

for (const status of [200, 404]) {
  test(`a health check (${status}) lets a slow transfer finish past the outage window`, async () => {
    // Windows takes two seconds to refuse a connection
    const window = process.platform === "win32" ? 5000 : 350
    const { run, proxy } = await network({ window })
    let probes = 0
    const previous = status === 200 ? part : exec
    const transfer = status === 200 ? complete : download
    const child = run(async (route, _, send) => {
      if (route === health) {
        probes++
        if (status === 404) return new Response(null, { status })
      }
      if (transfer.test(route)) await Bun.sleep(window + 100)
      const reply = await send()
      if (previous.test(route)) proxy.offline()
      return reply
    })
    await waitOffline(child)
    proxy.open()
    recovered(await child.done)
    expect(probes).toBe(1)
  })
}

test("idle cap retries the old 70 minutes before using the server default", async () => {
  const idle: number[] = []
  const { run, env } = await network()
  delete env.KYORA_VMS_REATTACH_WINDOW_MS
  const trial = await run(async (route, request, send) => {
    if (create.test(route)) {
      idle.push((await request.clone().json() as { idleSeconds: number }).idleSeconds)
      if (idle.length === 1) return failure(403, "quota_exceeded")
    }
    return send()
  }).done
  recovered(trial, 1, 0)
  expect(idle).toEqual([5700, 4200])
})

test("destroy still warns and preserves the command exit when the network stays down", async () => {
  const { run, proxy, server } = await network({ window: 300 })
  let at = 0
  const trial = await run(async (route, _, send) => {
    const reply = await send()
    if (download.test(route)) {
      at = Date.now()
      proxy.offline()
    }
    return reply
  }).done
  expect(server.execs).toHaveLength(1)
  expect(trial.results).toEqual([{ code: 17, complete: true }])
  expect(Date.now() - at).toBeGreaterThanOrEqual(2290)
  expect(Date.now() - at).toBeLessThan(3000)
  expect(trial.notes.join("\n")).toContain(`kyora vms rm ${server.execs[0]!.id}`)
  expect(trial.notes.join("\n")).toContain("WARNING:")
}, 6000)

test("a retried download bounds its ranges by the same window", async () => {
  let range: AbortSignal | undefined
  let calls = 0
  const { server, env, vms } = await scenario({ ranges: true, intercept: (route, request) => {
    if (download.test(route) && ++calls === 1) return failure(502, "gateway", "broken")
    if (!request.headers.has("range")) return null
    range = request.signal
    return new Promise<Response>(resolve => request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 }))))
  } })
  env.KYORA_VMS_REATTACH_WINDOW_MS = "750"
  const result = await vms("run", "--no-git", "--out", "out", "--", "sh", "-c", "head -c 17825792 /dev/urandom >out")
  expect(server.execs).toHaveLength(1)
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("still failing after 750ms of retries")
  await waitFor(() => range?.aborted, 1000, "range cancellation")
}, 8000)

for (const standalone of ["exec", "push", "pull"] as const) {
  test(`${standalone} keeps its original retries before the first answer`, async () => {
    const { vms, env, cwd, server } = await scenario()
    const proxy = await outageProxy(env.KYORA_VMS_URL!, (_, __, send) => send())
    env.KYORA_VMS_URL = proxy.url
    env.KYORA_VMS_REATTACH_WINDOW_MS = "300"
    proxy.offline()
    await write(cwd, "input", "test")
    const args = standalone === "exec" ? ["--", "true"] : standalone === "push" ? ["--no-git"] : ["out"]
    const at = Date.now()
    const result = await vms(standalone, ID, ...args).finally(proxy.stop)
    const elapsed = Date.now() - at
    expect(result.code).toBe(125)
    expect(server.execs).toHaveLength(0)
    expect(result.stderr).not.toContain("for the network")
    if (standalone === "push") {
      expect(result.stderr.match(/sending it again/g)).toHaveLength(2)
      expect(elapsed).toBeGreaterThanOrEqual(3000)
    } else {
      expect(elapsed).toBeLessThan(1000)
      if (standalone === "pull") expect(result.stderr).toContain("still failing after 300ms of retries")
      else expect(result.stderr).toContain("can't reach")
    }
  }, 6000)
}
