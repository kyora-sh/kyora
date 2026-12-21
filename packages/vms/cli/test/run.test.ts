import { expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startCutProxy } from "./support/cut-proxy"
import { waitFor } from "./support/fixtures"
import { events, execRoute, failure, getRoute, ID, notes, stream, useScenarios } from "./support/scenario"

const scenario = useScenarios()
const exit = (code: number) => stream([{ type: "started", id: "a".repeat(32), resumable: true }, { type: "exit", code }])
const detached = () => stream([{ type: "started", id: "a".repeat(32), resumable: true }, { type: "detached", reason: "rollout" }])
const EIGHT_HOURS = 8 * 3_600_000
const REAPED = `sandbox ${ID} is gone (reaped on its machine (idle timeout, or kyora-vmd restarted))`
const reaped = () => failure(404, "not_found", REAPED)
const missingFile = () => failure(404, "not_found", "not found")
const hidden = () => failure(404, "not_found", "no such sandbox")
const unavailable = () => failure(502, "gateway", "bad gateway")
const execLimit = (retryAfterMs: number) => failure(429, "exec_limit", "this sandbox's limit of 32 execs is reached", { retryAfterMs })
type Spec = { idleSeconds?: number; ttlSeconds?: number }
interface RunOptions {
  download?: (attempt: number) => Response | null
  exec?: (body: { timeoutSeconds?: number }) => Response
  attach?: () => Response
  get?: () => Response
  update?: () => Response
  create?: (spec: Spec) => Response | undefined
  expiresAt?: (createdAt: number) => string
  createReply?: { omit?: ("createdAt" | "expiresAt")[]; unlimited?: boolean }
  name?: string
  idle?: false
  interrupt?: "get" | "download" | "update" | "wait" | "overshoot"
  cut?: "get" | "update" | "exec"
  keepSeconds?: number
  unsafe?: boolean
}

function fake(options: RunOptions = {}) {
  return { options, createdAt: 0, created: [] as Spec[], destroyed: [] as string[], updates: [] as { change: { ttlSeconds: number } }[], downloads: 0, looks: 0, aborted: false }
}

async function runWith(state: ReturnType<typeof fake>, json = false, outs = ["/work/out"], prepare?: (to: string) => void, spec: Spec = {}, keep = false, timeout?: number) {
  const { options } = state
  const { cwd, env, server, spawn } = await scenario({}, true)
  env.KYORA_VMS_REATTACH_WINDOW_MS = "300"
  if (options.keepSeconds) env.KYORA_VMS_KEEP_ON_FAILURE_TTL = String(options.keepSeconds)
  const to = join(cwd, "to")
  const dir = join(cwd, "input")
  mkdirSync(dir)
  writeFileSync(join(dir, "main.c"), "int main() {}\n")
  mkdirSync(to)
  prepare?.(to)
  mkdirSync(join(cwd, "out"))
  if (options.unsafe) symlinkSync("../../escape", join(cwd, "out/app"))
  else writeFileSync(join(cwd, "out/app"), "binary")
  const archive = Bun.spawnSync(["tar", "-cf", "-", "out/app"], { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" } })
  expect(archive.exitCode).toBe(0)
  const proxy = options.cut ? startCutProxy(server.url) : null
  if (proxy) env.KYORA_VMS_URL = proxy.url
  let idleSeconds: number | undefined
  const interrupt = (request: Request) => new Promise<Response>(resolve => {
    request.signal.addEventListener("abort", () => {
      state.aborted = true
      resolve(new Response(null, { status: 499 }))
    })
    child.proc.kill("SIGINT")
  })
  const cut = () => {
    proxy!.cut()
    return new Response(null, { status: 500 })
  }
  const respond = async (route: string, request: Request) => {
    if (route === "POST /v1/sandboxes") {
      const body = await request.json() as Spec
      state.created.push(body)
      const refused = options.create?.(body)
      if (refused) return refused
      state.createdAt = Date.now()
      idleSeconds = options.idle === false ? undefined : body.idleSeconds ?? 1200
      const reply: Record<string, unknown> = {
        id: ID, name: options.name ?? "quiet-otter", status: "running", idleSeconds,
        createdAt: new Date(state.createdAt).toISOString(),
        expiresAt: options.createReply?.unlimited ? null : new Date(state.createdAt + EIGHT_HOURS).toISOString(),
      }
      for (const key of options.createReply?.omit ?? []) delete reply[key]
      return Response.json(reply, { status: 201 })
    }
    if (route === `PUT /v1/sandboxes/${ID}/files`) {
      await request.arrayBuffer()
      return Response.json({ entries: 1 })
    }
    if (route === execRoute) {
      const body = await request.json() as { timeoutSeconds?: number }
      if (options.cut === "exec") return cut()
      return options.exec?.(body) ?? exit(0)
    }
    if (route.endsWith("/stream")) return options.attach?.() ?? failure(404, "exec_not_found")
    if (route === `${getRoute}/files`) {
      state.downloads++
      if (options.interrupt === "download" && state.downloads === 2) return interrupt(request)
      return options.download?.(state.downloads) ?? new Response(new Uint8Array(archive.stdout))
    }
    if (route === getRoute) {
      state.looks++
      if (options.interrupt === "get") return interrupt(request)
      if (options.cut === "get") return cut()
      return options.get?.() ?? Response.json({ id: ID, status: "running", idleSeconds })
    }
    if (route === `PATCH /v1/sandboxes/${ID}`) {
      const change = await request.json() as { ttlSeconds: number }
      state.updates.push({ change })
      if (options.interrupt === "update") return interrupt(request)
      if (options.cut === "update") return cut()
      const expiresAt = options.expiresAt?.(state.createdAt) ?? new Date(state.createdAt + change.ttlSeconds * 1000).toISOString()
      return options.update?.() ?? Response.json({ id: ID, expiresAt, idleSeconds })
    }
    if (route === `DELETE /v1/sandboxes/${ID}`) {
      state.destroyed.push(ID)
      return new Response(null, { status: 204 })
    }
    return null
  }
  server.options.intercept = async (route, request) => {
    const reply = await respond(route, request)
    if (options.cut === "get") reply?.headers.set("connection", "close")
    return reply
  }
  const args = ["run", "--dir", dir, "--no-git", "--to", to, ...outs.flatMap(path => ["--out", path])]
  if (spec.idleSeconds) args.push("--idle", String(spec.idleSeconds))
  if (spec.ttlSeconds === 0) args.push("--ttl", "none")
  if (keep) args.push("--keep")
  if (timeout) args.push("--timeout", String(timeout))
  if (json) args.push("--json")
  const child = spawn(...args, "--", "make")
  try {
    if (options.interrupt === "wait" || options.interrupt === "overshoot") {
      await waitFor(() => child.stderr().includes("asking again"), 2000)
      if (options.interrupt === "wait") child.proc.kill("SIGINT")
      else {
        process.kill(child.proc.pid, "SIGSTOP")
        try {
          await Bun.sleep(2200)
        } finally {
          process.kill(child.proc.pid, "SIGCONT")
        }
      }
    }
    const result = await child.done
    return { code: result.code, notes: notes(result.stderr), events: events(result.stdout), to }
  } finally {
    proxy?.stop()
  }
}

test("a pull that fails twice then answers lands and the sandbox is destroyed", async () => {
  const state = fake({ download: attempt => attempt <= 2 ? unavailable() : null })
  const { code, notes, to } = await runWith(state)
  expect(code).toBe(0)
  expect(state.downloads).toBe(3)
  expect(await Bun.file(join(to, "out/app")).text()).toBe("binary")
  expect(notes.filter((line) => line.startsWith("download of /work/out broke off (download /work/out: bad gateway"))).toHaveLength(1)
  expect(state.destroyed).toEqual(["sb_0123456789abcdef"])
  expect(state.updates).toEqual([])
})

test("a pull that keeps failing keeps the sandbox for an hour, names the command that fetches it later, and exits 125", async () => {
  const state = fake({ download: unavailable })
  const before = Date.now()
  const { code, notes, events } = await runWith(state, true, ["/work/out", "/work/my dir"])
  expect(code).toBe(125)
  expect(state.destroyed).toEqual([])
  expect(notes).toContain("--out /work/my dir: not tried, sb_0123456789abcdef is out of reach")
  expect(state.updates).toHaveLength(1)
  const ttl = state.updates[0]!.change.ttlSeconds!
  expect(ttl).toBeGreaterThanOrEqual(3600)
  expect(ttl).toBeLessThanOrEqual(3600 + Math.ceil((Date.now() - before) / 1000))
  expect(notes).toContainEqual(expect.stringMatching(/^--out \/work\/out: download \/work\/out: bad gateway; still failing after 300ms of retries$/))
  const kept = events.find((event) => event.type === "kept")!
  expect(kept).toEqual({ type: "kept", id: "sb_0123456789abcdef", reason: "download_failed", expiresAt: new Date(state.createdAt + ttl * 1000).toISOString(), idleSeconds: 3601, confirmed: true })
  expect(notes.find((line) => line.startsWith("kept "))).toMatch(new RegExp(`^kept sb_0123456789abcdef \\(quiet-otter\\) until ${kept.expiresAt}, or sooner after 3601s without activity: the outputs were not downloaded, \`kyora vms pull sb_0123456789abcdef /work/out '/work/my dir' --to [^\`]+\`, \`kyora vms rm sb_0123456789abcdef\` when done$`))
  expect(events.find((event) => event.type === "summary")).toMatchObject({ id: "sb_0123456789abcdef", exitCode: 125, kept: true })
})

test("a TTL update answered with a refusal is no proof it did not land: the note claims the shorter floor, unconfirmed", async () => {
  const state = fake({
    download: unavailable,
    update: () => failure(401, "unauthorized", "the scoped grant no longer allows this", { retryable: false }),
  })
  const { code, notes, events } = await runWith(state, true)
  expect(code).toBe(125)
  expect(state.destroyed).toEqual([])
  const expiresAt = new Date(state.createdAt + state.updates[0]!.change.ttlSeconds! * 1000).toISOString()
  expect(Date.parse(expiresAt)).toBeLessThan(state.createdAt + EIGHT_HOURS)
  expect(events.find((event) => event.type === "kept")).toEqual({ type: "kept", id: "sb_0123456789abcdef", reason: "download_failed", expiresAt, idleSeconds: 3601, confirmed: false })
  expect(notes).toContainEqual(expect.stringMatching(new RegExp(`^kept sb_0123456789abcdef \\(quiet-otter\\); its expiry could not be confirmed \\(update sb_0123456789abcdef: the scoped grant no longer allows this; at the earliest ${expiresAt}, or sooner after 3601s without activity\\): the outputs were not downloaded, \`kyora vms pull sb_0123456789abcdef /work/out --to [^\`]+\`, \`kyora vms rm sb_0123456789abcdef\` when done$`)))
})

test("a TTL update whose answer was lost: the note claims no more than the shorter of the old expiry and the one asked for", async () => {
  const state = fake({ download: unavailable, cut: "update" })
  const { notes, events } = await runWith(state, true)
  expect(state.destroyed).toEqual([])
  const kept = events.find((event) => event.type === "kept")!
  expect(kept).toMatchObject({ confirmed: false, idleSeconds: 3601, expiresAt: new Date(state.createdAt + state.updates[0]!.change.ttlSeconds! * 1000).toISOString() })
  expect(notes).toContainEqual(expect.stringMatching(new RegExp(`^kept sb_0123456789abcdef \\(quiet-otter\\); its expiry could not be confirmed \\(update sb_0123456789abcdef: can't reach .*; at the earliest ${kept.expiresAt}, or sooner after 3601s without activity\\): the outputs were not downloaded`)))
})

test("the note states the expiry the server answered, which can be earlier than the one asked for", async () => {
  const state = fake({ download: unavailable, expiresAt: createdAt => new Date(createdAt + 900_000).toISOString() })
  const { notes, events } = await runWith(state, true, ["/work/out"], undefined, { idleSeconds: 600 })
  const expiresAt = new Date(state.createdAt + 900_000).toISOString()
  expect(events.find((event) => event.type === "kept")).toEqual({ type: "kept", id: "sb_0123456789abcdef", reason: "download_failed", expiresAt, idleSeconds: 600, confirmed: true })
  expect(notes).toContainEqual(expect.stringMatching(new RegExp(`^kept sb_0123456789abcdef \\(quiet-otter\\) until ${expiresAt}, or sooner after 10m without activity: `)))
})

test("KYORA_VMS_KEEP_ON_FAILURE_TTL sets how long", async () => {
  const state = fake({ download: unavailable, keepSeconds: 600 })
  const { notes } = await runWith(state)
  expect(state.updates[0]!.change.ttlSeconds).toBeGreaterThanOrEqual(600)
  expect(state.updates[0]!.change.ttlSeconds).toBeLessThan(3600)
  expect(notes).toContainEqual(expect.stringMatching(/^kept sb_0123456789abcdef \(quiet-otter\) until \S+Z, or sooner after \w+ without activity: /))
})

test("an interrupt preserves the missing --out line and an empty answer is not fetched", async () => {
  const interrupted = await runWith(fake({ download: missingFile, interrupt: "download" }), false, ["/work/out", "/work/large"])
  expect(interrupted.code).toBe(130)
  expect(interrupted.notes).toContain("the command succeeded (exit 0), but --out not found in the sandbox: /work/out")
  const empty = await runWith(fake({ download: attempt => attempt === 1 ? missingFile() : new Response(new Uint8Array(1024)) }), false, ["/work/out", "/work/pipe"])
  expect(empty.notes).toContain("the command succeeded (exit 0), but --out not found in the sandbox: /work/out")
})

test("the line about a missing --out says a timeout and a signal as what they were", async () => {
  const ends = [[{ code: null, signal: "SIGKILL", timedOut: true }, "the command timed out; ", 124], [{ code: -9 }, "the command was killed; ", 137], [{ code: null, signal: "SIGKILL" }, "the command was killed; ", 137], [{ code: 3 }, "the command failed (exit 3); ", 3]] as const
  for (const [event, line, code] of ends) {
    const ended = await runWith(fake({
      exec: () => new Response(`${JSON.stringify({ type: "exit", durationMs: 1, ...event })}\n`),
      download: missingFile,
    }))
    expect(ended.code).toBe(code)
    expect(ended.notes).toContain(`${line}--out not found in the sandbox: /work/out`)
  }
})

test("an --out that is not in the sandbox is an answer: 125, and the sandbox is destroyed", async () => {
  const state = fake({ download: missingFile })
  const { code, notes } = await runWith(state)
  expect(code).toBe(125)
  expect(state.downloads).toBe(1)
  expect(notes).toContain("--out /work/out: not found in the sandbox")
  expect(notes).toContain("the command succeeded (exit 0), but --out not found in the sandbox: /work/out")
  expect(state.looks).toBe(1)
  expect(state.destroyed).toEqual(["sb_0123456789abcdef"])
  expect(state.updates).toEqual([])
})

test("an --out whose sandbox ended says so, why, and after how long idle: 125, the rest not tried, nothing kept or destroyed", async () => {
  const state = fake({ download: reaped, get: reaped })
  const { code, notes, events } = await runWith(state, true, ["/work/out", "/work/logs"])
  expect(code).toBe(125)
  expect(state.downloads).toBe(1)
  expect(state.looks).toBe(1)
  expect(notes).toContain(`--out /work/out: not downloaded, ${REAPED}; a sandbox ends after 3601s without activity (--idle)`)
  expect(notes).toContain("--out /work/logs: not tried, sb_0123456789abcdef has ended")
  expect(notes.some((line) => line.includes("not found in the sandbox") || line.startsWith("kept "))).toBe(false)
  expect(state.updates).toEqual([])
  expect(state.destroyed).toEqual([])
  expect(events.filter((event) => event.type === "download").map((event) => event.error)).toEqual(["sandbox_gone", "sandbox_gone"])
  expect(events.find((event) => event.type === "gone")).toEqual({ type: "gone", id: "sb_0123456789abcdef", reason: REAPED })
  expect(events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 125, kept: false })
})

test("a stream lost on a sandbox that ended is no keep: no TTL update, no unconfirmed 'kept', kept:false", async () => {
  const state = fake({ exec: detached, attach: reaped, get: reaped })
  const { code, notes, events } = await runWith(state, true, [])
  expect(code).toBe(125)
  expect(state.looks).toBe(1)
  expect(notes).toContain(`sb_0123456789abcdef not kept: ${REAPED}; a sandbox ends after 20m without activity (--idle)`)
  expect(notes.some((line) => line.startsWith("kept "))).toBe(false)
  expect(state.updates).toEqual([])
  expect(state.destroyed).toEqual([])
  expect(events.some((event) => event.type === "kept")).toBe(false)
  expect(events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 125, kept: false })
})

test("a look that gets no answer proves nothing: the lost stream keeps the sandbox as before", async () => {
  const state = fake({ exec: detached, attach: unavailable, cut: "get" })
  const { code, events } = await runWith(state, true)
  expect(code).toBe(125)
  expect(state.looks).toBe(1)
  expect(state.updates).toHaveLength(1)
  expect(state.destroyed).toEqual([])
  expect(events.some((event) => event.type === "gone")).toBe(false)
  expect(events.find((event) => event.type === "kept")).toMatchObject({ reason: "stream_lost" })
})

test("pull distinguishes a missing path from an ended sandbox and skips the remaining paths", async () => {
  for (const gone of [false, true]) {
    const { vms, server } = await scenario({ intercept: route => route === getRoute ? gone ? reaped() : Response.json({ id: ID }) : missingFile() })
    const result = await vms("pull", ID, "out", ...gone ? ["logs"] : [])
    expect(result.code).toBe(125)
    expect(notes(result.stderr)).toEqual(gone ? [`/work/out: not downloaded, ${REAPED}`, `/work/logs: not tried, ${ID} has ended`] : ["/work/out: not found in the sandbox"])
    expect(server.requests).toEqual([`${getRoute}/files`, getRoute])
  }
})

test("a 404 without the machine's 'is gone' proves nothing (a scoped token or region that no longer covers a live sandbox): as before", async () => {
  const lostStream = fake({ exec: detached, attach: unavailable, get: hidden })
  const lost = await runWith(lostStream, true)
  expect(lost.code).toBe(125)
  expect(lostStream.looks).toBe(1)
  expect(lostStream.updates.length).toBe(1)
  expect(lostStream.destroyed).toEqual([])
  expect(lost.events.some((event) => event.type === "gone")).toBe(false)
  expect(lost.events.find((event) => event.type === "kept")).toMatchObject({ reason: "stream_lost" })

  const pathless = fake({ download: hidden, get: hidden })
  const missing = await runWith(pathless)
  expect(missing.code).toBe(125)
  expect(missing.notes).toContain("--out /work/out: not found in the sandbox")
  expect(pathless.destroyed).toEqual(["sb_0123456789abcdef"])
})

test("--keep on a sandbox that ended claims no keep: kept:false, the gone event, 125", async () => {
  const state = fake({ download: reaped, get: reaped })
  const { code, notes, events } = await runWith(state, true, ["/work/out"], undefined, {}, true)
  expect(code).toBe(125)
  expect(notes.some((line) => line.startsWith("kept "))).toBe(false)
  expect(events.find((event) => event.type === "gone")).toEqual({ type: "gone", id: "sb_0123456789abcdef", reason: REAPED })
  expect(events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 125, kept: false })
  expect(state.destroyed).toEqual([])

  const lostStream = fake({ exec: detached, attach: reaped, get: reaped })
  const lost = await runWith(lostStream, true, [], undefined, {}, true)
  expect(lost.code).toBe(125)
  expect(lost.notes.some((line) => line.startsWith("kept "))).toBe(false)
  expect(lost.events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 125, kept: false })
})

test("Ctrl-C interrupts the sandbox lookup for run, keep and pull", async () => {
  const pulled = await runWith(fake({ download: reaped, interrupt: "get" }), true)
  expect(pulled.code).toBe(130)
  expect(pulled.events.filter(event => event.type === "download")).toEqual([])
  expect(pulled.events.find(event => event.type === "summary")).toMatchObject({ exitCode: 130, kept: false })
  const state = fake({ exec: detached, attach: reaped, interrupt: "get" })
  const lost = await runWith(state, true, [])
  expect(lost.code).toBe(130)
  expect(state.updates).toEqual([])
  expect(state.destroyed).toEqual([ID])
  const { spawn } = await scenario({ intercept: route => {
    if (route !== getRoute) return reaped()
    child.proc.kill("SIGINT")
    return new Promise<Response>(() => {})
  } })
  const child = spawn("pull", ID, "out")
  const result = await child.done
  expect(result.code).toBe(130)
  expect(result.stderr).not.toContain("not found in the sandbox")
})

test("a sandbox that ended exits 125 though its command exited 17 before", async () => {
  const state = fake({ exec: () => exit(17), download: reaped, get: reaped })
  const { code, events } = await runWith(state, true)
  expect(code).toBe(125)
  expect(events.find((event) => event.type === "summary")).toMatchObject({ exitCode: 125, kept: false })
})

test("an entry that could not be written here keeps the sandbox to pull again; a refused one does not", async () => {
  const blocked = fake()
  const kept = await runWith(blocked, false, ["/work/out"], (to) => mkdirSync(join(to, "out/app"), { recursive: true }))
  expect(kept.code).toBe(125)
  expect(kept.notes).toContainEqual(expect.stringMatching(/^could not write 1 entry from \/work\/out: /))
  expect(blocked.destroyed).toEqual([])
  expect(kept.notes).toContainEqual(expect.stringMatching(/^kept sb_0123456789abcdef \(quiet-otter\) until \S+Z, or sooner after \w+ without activity: the outputs were not downloaded, `kyora vms pull sb_0123456789abcdef \/work\/out --to [^`]+`/))

  const unsafe = fake({ unsafe: true })
  const refused = await runWith(unsafe)
  expect(refused.code).toBe(125)
  expect(refused.notes).toContainEqual(expect.stringMatching(/^refused 1 unsafe entry from \/work\/out: /))
  expect(unsafe.destroyed).toEqual(["sb_0123456789abcdef"])
  expect(unsafe.updates).toEqual([])
})

test("a clean run destroys the sandbox", async () => {
  const state = fake()
  const { code, notes } = await runWith(state)
  expect(code).toBe(0)
  expect(state.destroyed).toEqual(["sb_0123456789abcdef"])
  expect(state.updates).toEqual([])
  expect(notes.some((line) => line.startsWith("kept "))).toBe(false)
})

test("a stream lost past the window keeps the sandbox, though the --out that came down landed", async () => {
  const state = fake({ exec: detached, attach: unavailable })
  const { code, notes, events, to } = await runWith(state, true)
  expect(await Bun.file(join(to, "out/app")).text()).toBe("binary")
  expect(code).toBe(125)
  expect(notes).toContainEqual(expect.stringMatching(/could not reattach within 300ms; it may still be running in sb_0123456789abcdef$/))
  expect(state.destroyed).toEqual([])
  expect(notes).toContainEqual(expect.stringMatching(/^kept sb_0123456789abcdef \(quiet-otter\) until \S+Z, or sooner after \w+ without activity: lost the command's stream, and it may still be running, `kyora vms pull sb_0123456789abcdef \/work\/out --to [^`]+`, `kyora vms rm sb_0123456789abcdef` when done$/))
  expect(events.find((event) => event.type === "kept")).toMatchObject({ reason: "stream_lost" })
})

test("the idle timeout requested for --out outlasts the keep, subject to explicit settings and the cap", async () => {
  for (const [outs, spec, seconds, expected] of [
    [["out"], {}, undefined, 3601], [[], {}, undefined, undefined], [["out"], { idleSeconds: 300 }, undefined, 300],
    [["out"], { ttlSeconds: 0 }, undefined, undefined], [["out"], {}, 36000, 28800], [["out"], { idleSeconds: 600 }, undefined, 600],
  ] as [string[], Spec, number | undefined, number | undefined][]) {
    const state = fake({ keepSeconds: seconds })
    expect((await runWith(state, false, outs, undefined, spec)).code).toBe(0)
    expect(state.created[0]!.idleSeconds).toBe(expected)
  }
}, 10_000)

test("a lost exec answer still tries --out and keeps the sandbox, a refusal destroys it", async () => {
  const lostAnswer = fake({ cut: "exec" })
  const lost = await runWith(lostAnswer, true)
  expect(lost.code).toBe(125)
  expect(lostAnswer.downloads).toBe(1)
  expect(lost.notes).toContainEqual(expect.stringMatching(/^no answer to the command in sb_0123456789abcdef \(exec in sb_0123456789abcdef: can't reach http:\/\/127\.0\.0\.1:\d+ \(.+\)\); it may be running there$/))
  expect(lostAnswer.destroyed).toEqual([])
  expect(lost.events.find(event => event.type === "kept")).toMatchObject({ reason: "stream_lost" })
  const refused = fake({ exec: () => failure(400, "invalid_request", "bad request") })
  const answered = await runWith(refused)
  expect(answered.code).toBe(125)
  expect(refused.downloads).toBe(0)
  expect(refused.destroyed).toEqual([ID])
})

test("Ctrl-C interrupts the TTL update, destroys the sandbox and exits 130", async () => {
  const state = fake({ download: unavailable, interrupt: "update" })
  const { code, notes, events } = await runWith(state, true)
  await waitFor(() => state.aborted, 1000, "TTL request cancellation")
  expect(code).toBe(130)
  expect(state.destroyed).toEqual([ID])
  expect(notes.some(line => line.startsWith("kept ") || line.startsWith("could not set"))).toBe(false)
  expect(events.find(event => event.type === "summary")).toMatchObject({ exitCode: 130, kept: false })
})

test("a name that starts with a dash: the printed commands name the sandbox by its id", async () => {
  const state = fake({ name: "-artifact", download: unavailable })
  const { notes } = await runWith(state)
  expect(notes).toContainEqual(expect.stringMatching(/^kept sb_0123456789abcdef \(-artifact\) until \S+Z, or sooner after \w+ without activity: the outputs were not downloaded, `kyora vms pull sb_0123456789abcdef \/work\/out --to [^`]+`, `kyora vms rm sb_0123456789abcdef` when done$/))
})

test("a pull retry still in flight at the window's end is cut off there", async () => {
  let attempts = 0
  const { vms, env } = await scenario({ intercept: () => ++attempts === 1 ? unavailable() : new Promise<Response>(() => {}) })
  env.KYORA_VMS_REATTACH_WINDOW_MS = "100"
  const at = Date.now()
  const result = await vms("pull", ID, "out")
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("download /work/out: bad gateway; still failing after 100ms of retries")
  expect(attempts).toBe(2)
  expect(Date.now() - at).toBeLessThan(1000)
})

test("an account capped below the requested idle timeout still runs with the server default", async () => {
  const state = fake({ create: spec => (spec.idleSeconds ?? 0) > 3600 ? failure(403, "quota_exceeded") : undefined })
  expect((await runWith(state)).code).toBe(0)
  expect(state.created.map(spec => spec.idleSeconds)).toEqual([3601, undefined])
  const [first, second] = state.created
  expect({ ...first, name: undefined, idleSeconds: undefined }).toEqual({ ...second, name: undefined, idleSeconds: undefined })
  expect(state.destroyed).toEqual([ID])
  const refused = fake({ create: () => failure(403, "quota_exceeded") })
  expect((await runWith(refused, false, [])).code).toBe(125)
  expect(refused.created).toHaveLength(1)
})

test("an exec the machine never got on every try is no lost command", async () => {
  let tries = 0
  const state = fake({ exec: () => {
    tries++
    return failure(503, "exec_not_started", "the machine reconnected before it got the command")
  } })
  const { code, notes } = await runWith(state, true)
  expect(code).toBe(125)
  expect(tries).toBe(5)
  expect(state.downloads).toBe(0)
  expect(state.destroyed).toEqual([ID])
  expect(notes.some(line => line.startsWith("kept ") || line.includes("may be running"))).toBe(false)
}, 10_000)

test("a final exec_limit refusal stops run immediately", async () => {
  let tries = 0
  const state = fake({ exec: () => ++tries === 1 ? failure(429, "exec_limit", "refused", { retryAfterMs: 0, retryable: false }) : exit(0) })
  const { code, notes } = await runWith(state)
  expect(tries).toBe(1)
  expect(code).toBe(125)
  expect(notes.some(line => line.includes("asking again"))).toBe(false)
  expect(state.destroyed).toEqual([ID])
})

test("an exec a limiter refused (429 exec_limit) is asked again after its Retry-After, and the run goes on and destroys the sandbox", async () => {
  let tries = 0
  const state = fake({
    exec: () => {
      if (++tries <= 2) return execLimit(1_000)
      return exit(0)
    },
  })
  const at = Date.now()
  const { code, notes } = await runWith(state)
  expect(code).toBe(0)
  expect(tries).toBe(3)
  expect(Date.now() - at).toBeGreaterThanOrEqual(2_000)
  expect(notes).toContain("exec in sb_0123456789abcdef: this sandbox's limit of 32 execs is reached; the sandbox has reached its concurrent exec limit; wait for a command to finish or cancel it; asking again in 1.0s (try 2 of 5)")
  expect(state.destroyed).toEqual(["sb_0123456789abcdef"])
  expect(state.updates).toEqual([])
}, 10_000)

test("an exec still refused (429 exec_limit) after 5 tries never ran: the sandbox is kept, with how to remove it and its idle timeout", async () => {
  let tries = 0
  const state = fake({
    exec: () => {
      tries++
      return execLimit(0)
    },
  })
  const at = Date.now()
  const { code, notes, events } = await runWith(state, true, [])
  expect(code).toBe(125)
  expect(tries).toBe(5)
  expect(Date.now() - at).toBeGreaterThanOrEqual(4_000)
  expect(state.downloads).toBe(0)
  expect(state.destroyed).toEqual([])
  expect(state.updates).toHaveLength(1)
  expect(notes.filter((line) => line.includes("asking again in 1.0s"))).toHaveLength(4)
  expect(events.find((event) => event.type === "kept")).toMatchObject({ type: "kept", id: "sb_0123456789abcdef", reason: "exec_refused", idleSeconds: 1200, confirmed: true })
  expect(notes).toContainEqual(expect.stringMatching(/^kept sb_0123456789abcdef \(quiet-otter\) until \S+Z, or sooner after 20m without activity: the command was refused for now and never ran, `kyora vms exec quiet-otter -- …`, `kyora vms rm quiet-otter` when done$/))
  const summary = events.find((event) => event.type === "summary") as { exitCode: number; kept: boolean; timings: { execMs: number | null } }
  expect(summary).toMatchObject({ exitCode: 125, kept: true })
  expect(summary.timings.execMs).toBeGreaterThanOrEqual(4_000)
}, 10_000)

test("a 429 with any other code or none is an answer, and the sandbox is destroyed", async () => {
  for (const error of ["rate_limited", "limit_reached", "platform_frozen", "too_many_spares", undefined]) {
    let tries = 0
    const state = fake({ exec: () => {
      tries++
      return Response.json({ error, message: "refused", retryAfterMs: 1000 }, { status: 429 })
    } })
    const { code, events } = await runWith(state, true)
    expect(code).toBe(125)
    expect(tries).toBe(1)
    expect(state.downloads).toBe(0)
    expect(state.destroyed).toEqual([ID])
    expect(events.some(event => event.type === "kept")).toBe(false)
  }
})

test("a 503 is never asked again, --out runs and the sandbox is kept as a lost stream", async () => {
  for (const [error, message, retryAfterMs] of [["waking", "the sandbox did not wake in time", 1000], ["node_offline", "the sandbox's machine is not connected", undefined]] as const) {
    let tries = 0
    const state = fake({ exec: () => {
      tries++
      return failure(503, error, message, { retryAfterMs })
    } })
    const { code, notes, events } = await runWith(state, true)
    expect(code).toBe(125)
    expect(tries).toBe(1)
    expect(state.downloads).toBe(1)
    expect(state.destroyed).toEqual([])
    expect(notes).toContain(`no answer to the command in ${ID} (exec in ${ID}: ${message}; the host is out of capacity or restarting; retry in a minute); it may be running there`)
    expect(events.find(event => event.type === "kept")).toMatchObject({ reason: "stream_lost" })
  }
})

test("Ctrl-C while a refused exec waits exits 130 at once and destroys the sandbox", async () => {
  const state = fake({ exec: () => execLimit(60_000), interrupt: "wait" })
  const at = Date.now()
  const { code, events } = await runWith(state, true)
  expect(code).toBe(130)
  expect(Date.now() - at).toBeLessThan(5_000)
  expect(state.destroyed).toEqual([ID])
  expect(events.some(event => event.type === "kept")).toBe(false)
})

test("the waits count inside --timeout: no wait ends past it, each try asks for only the time left, and the sandbox is kept", async () => {
  const timeouts: Array<number | undefined> = []
  const state = fake({
    exec: (request) => {
      timeouts.push(request.timeoutSeconds)
      return execLimit(1_000)
    },
  })
  const at = Date.now()
  const { code, events } = await runWith(state, true, [], undefined, {}, false, 3)
  expect(Date.now() - at).toBeLessThan(3_000)
  expect(code).toBe(125)
  expect(timeouts).toHaveLength(3)
  expect(timeouts[0]).toBe(3)
  expect([2, 3]).toContain(timeouts[1]!)
  expect([1, 2]).toContain(timeouts[2]!)
  expect(state.destroyed).toEqual([])
  expect(events.find((event) => event.type === "kept")).toMatchObject({ reason: "exec_refused" })

  const long: Array<number | undefined> = []
  const once = fake({
    exec: (request) => {
      long.push(request.timeoutSeconds)
      return execLimit(30_000)
    },
  })
  const started = Date.now()
  const again = await runWith(once, true, [], undefined, {}, false, 10)
  expect(Date.now() - started).toBeLessThan(2_000)
  expect(again.code).toBe(125)
  expect(long).toEqual([10])
  expect(once.destroyed).toEqual([])
  expect(again.events.find((event) => event.type === "kept")).toMatchObject({ reason: "exec_refused" })
})

test("a give-up with --out downloads nothing, and its hint is `kyora vms exec`, not pull", async () => {
  const state = fake({
    exec: () => {
      return execLimit(1_000)
    },
  })
  const { code, notes } = await runWith(state, false, ["/work/out"], undefined, {}, false, 1)
  expect(code).toBe(125)
  expect(state.downloads).toBe(0)
  expect(state.destroyed).toEqual([])
  const kept = notes.find((line) => line.startsWith("kept "))
  expect(kept).toContain("the command was refused for now and never ran, `kyora vms exec quiet-otter -- …`, `kyora vms rm quiet-otter` when done")
  expect(kept).not.toContain("kyora vms pull")
})

test("a kept refused run names an idle time only when the server gave one", async () => {
  const state = fake({
    exec: () => {
      return execLimit(1_000)
    },
    idle: false,
  })
  const { code, notes, events } = await runWith(state, true, [], undefined, {}, false, 1)
  expect(code).toBe(125)
  expect(events.find((event) => event.type === "kept")).toMatchObject({ reason: "exec_refused", idleSeconds: null })
  expect(notes).toContainEqual(expect.stringMatching(/^kept sb_0123456789abcdef \(quiet-otter\) until \S+Z, or sooner after its idle timeout without activity: the command was refused for now and never ran/))
})

test("vms run's failure line names kyora cloud's history id for the exec when its header gave one", async () => {
  const state = fake({
    exec: () => new Response(`${JSON.stringify({ type: "started", id: "a".repeat(32), resumable: true })}\n${JSON.stringify({ type: "error", message: "boom" })}\n`, { headers: { "x-kyora-exec-history": "r_AbCdEfGh-_123456" } }),
  })
  const { code, notes } = await runWith(state, false, [])
  expect(code).toBe(125)
  expect(notes).toContain("exec r_AbCdEfGh-_123456: remote error: boom")
})

test("an unconfirmed TTL with either bound unknown claims no time at all; an unlimited old expiry leaves the TTL asked for", async () => {
  for (const omit of [["createdAt"], ["expiresAt"]] as ("createdAt" | "expiresAt")[][]) {
    const state = fake({ download: unavailable, cut: "update", createReply: { omit } })
    const { notes, events } = await runWith(state, true)
    expect(state.destroyed).toEqual([])
    expect(events.find((event) => event.type === "kept")).toEqual({ type: "kept", id: "sb_0123456789abcdef", reason: "download_failed", expiresAt: null, idleSeconds: 3601, confirmed: false })
    expect(notes).toContainEqual(expect.stringMatching(/^kept sb_0123456789abcdef \(quiet-otter\); its expiry could not be confirmed \(update sb_0123456789abcdef: can't reach http:\/\/127\.0\.0\.1:\d+ \(.+\)\): the outputs were not downloaded, /))
  }

  const unlimited = fake({ download: unavailable, cut: "update", createReply: { unlimited: true } })
  const { events } = await runWith(unlimited, true)
  expect(events.find((event) => event.type === "kept")).toMatchObject({ confirmed: false, expiresAt: new Date(unlimited.createdAt + unlimited.updates[0]!.change.ttlSeconds! * 1000).toISOString() })
})

test("a wait that overshoots --timeout sends no further try and keeps the sandbox", async () => {
  let tries = 0
  const state = fake({
    interrupt: "overshoot",
    exec: () => {
      tries++
      return execLimit(1_000)
    },
  })
  const { code, events } = await runWith(state, true, [], undefined, {}, false, 2)
  expect(code).toBe(125)
  expect(tries).toBe(1)
  expect(state.destroyed).toEqual([])
  expect(events.find(event => event.type === "kept")).toMatchObject({ reason: "exec_refused" })
})
