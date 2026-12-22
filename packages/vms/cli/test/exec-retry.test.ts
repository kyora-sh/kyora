import { expect, test } from "bun:test"
import { startCutProxy } from "./support/cut-proxy"
import { breakAfter } from "./support/fake-vmd"
import { cliCommand, waitFor } from "./support/fixtures"
import { events, execRoute, failure, ID, notes, stream, useScenarios } from "./support/scenario"

const scenario = useScenarios()
const command = "a".repeat(32)
const started = { type: "started", id: command, resumable: true }
const attached = { type: "attached", from: "machine" }
const ping = { type: "ping", from: "machine", seq: 1 }
const detached = { type: "detached", reason: "rollout" }
const exit = (code: number) => ({ type: "exit", code })
const initial = () => stream([started, detached])
const header = { "x-kyora-exec-id": command }
const attachRoute = `GET /v1/sandboxes/${ID}/execs/${command}/stream`
const args = ["exec", ID, "--", "true"]
const pending = (request: Request) => new Promise<Response>(resolve => {
  request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })))
})

async function setup(first = initial, attach: (attempt: number, request: Request) => Response | Promise<Response> = () => failure(404, "exec_not_found", "gone")) {
  const attempts: string[] = []
  const fixture = await scenario({ intercept: (route, request) => {
    if (route === execRoute) return first()
    if (route.endsWith("/stream")) {
      attempts.push(route + new URL(request.url).search)
      return attach(attempts.length, request)
    }
    if (route.endsWith("/cancel")) return new Response(null, { status: 204 })
    return null
  } })
  fixture.env.KYORA_VMS_REATTACH_WINDOW_MS = "2000"
  return { ...fixture, attempts }
}

test("exec retries dropped connections and transient codes even with unusual statuses", async () => {
  const { server, env, vms, attempts } = await setup(initial, attempt => {
    if (attempt <= 2) {
      proxy.cut()
      return new Response(null, { status: 500 })
    }
    if (attempt === 3) return failure(409, "node_offline", "offline")
    if (attempt === 4) return failure(400, "vmd_unavailable", "vmd restarting")
    return stream([exit(7)])
  })
  const proxy = startCutProxy(server.url)
  env.KYORA_VMS_URL = proxy.url
  try {
    expect((await vms(...args)).code).toBe(7)
    expect(attempts).toHaveLength(5)
  } finally {
    proxy.stop()
  }
})

test("a hanging reattach is aborted at the window, preserving the last server error", async () => {
  for (const previous of [false, true]) {
    let signal: AbortSignal | undefined
    const { env, vms, attempts } = await setup(initial, (attempt, request) => {
      if (previous && attempt === 1) return failure(502, "node_offline", "offline")
      signal = request.signal
      return pending(request)
    })
    env.KYORA_VMS_REATTACH_WINDOW_MS = "200"
    const at = Date.now()
    const result = await vms(...args)
    expect(Date.now() - at).toBeLessThan(1000)
    expect(result.code).toBe(125)
    await waitFor(() => signal?.aborted, 1000, "reattach cancellation")
    expect(attempts).toHaveLength(previous ? 2 : 1)
    const reason = previous ? `reattach to the command in ${ID}: offline` : "rollout"
    expect(notes(result.stderr)).toEqual(["reconnecting…", `exec ${command}: lost the command's stream (${reason}) and could not reattach within 200ms; it may still be running in ${ID}`])
  }
})

test("each resumable exec sends its own key and reattaches after started and detached", async () => {
  const keys: unknown[] = []
  const { server, vms } = await scenario({ intercept: async (route, request) => {
    if (route === execRoute) {
      keys.push((await request.json() as { key: string }).key)
      return initial()
    }
    return stream([exit(0)])
  } })
  for (let i = 0; i < 2; i++) expect((await vms(...args)).code).toBe(0)
  expect(server.requests).toEqual([execRoute, attachRoute, execRoute, attachRoute])
  expect(keys).toHaveLength(2)
  for (const key of keys) expect(key).toMatch(/^kyora-vms:[0-9a-f-]{36}$/)
  expect(keys[0]).not.toBe(keys[1])
})

test("an exec failure names the command and a valid server reference", async () => {
  let reply: Response
  const { vms } = await setup(() => reply)
  async function check(response: Response, expected: string) {
    reply = response
    const result = await vms(...args)
    expect(result.code).toBe(125)
    expect(notes(result.stderr).at(-1)).toBe(expected)
  }
  await check(stream([started, { type: "error", message: "the machine went away", ref: "8f0a1b2c-AMS" }]), `exec ${command}: remote error: the machine went away (ref 8f0a1b2c-AMS)`)
  for (const ref of ["<script>", "none", "null", "0"]) {
    await check(stream([started, { type: "error", message: "boom", ref }]), `exec ${command}: remote error: boom`)
  }
  const output = [{ type: "stdout", data: "x" }]
  const missing = "the exec stream ended without an exit status (connection lost?)"
  await check(stream(output, { "x-kyora-exec-id": "build-1", "x-kyora-exec": "rpc-7" }), missing)
  await check(stream(output, { "x-kyora-exec-id": "b".repeat(32) }), `exec ${"b".repeat(32)}: ${missing}`)
  await check(stream(output), missing)
  await check(initial(), `exec ${command}: lost the command's stream (rollout), and it can't be reattached: reattach to the command in ${ID}: gone. The command's result is unknown`)
}, 12_000)

const HISTORY = "r_AbCdEfGh-_123456"
const OTHER_HISTORY = "r_ZyXwVuTs98765-_q"

test("failures and JSON started events take the history id from the header only", async () => {
  for (const [history, forged] of [[HISTORY, undefined], [undefined, HISTORY], [OTHER_HISTORY, HISTORY], [undefined, undefined]] as const) {
    const { vms } = await setup(() => stream([{ ...started, historyId: forged }, { type: "error", message: "boom" }], history ? { "x-kyora-exec-history": history } : {}))
    const result = await vms("exec", ID, "--json", "--", "true")
    expect(result.code).toBe(125)
    expect(notes(result.stderr)).toEqual([`exec ${history ?? command}: remote error: boom`])
    expect(events(result.stdout).filter(event => event.type === "started")).toStrictEqual([history ? { ...started, historyId: history } : started])
  }
})

test("an invalid history id or a guest's exec id is ignored", async () => {
  for (const bad of ["b".repeat(32), "<script>", "r_short", "r_AbCdEfGh-_1234567", "x_AbCdEfGh-_123456", "", "none"]) {
    const { vms } = await setup(() => stream([started, { type: "error", message: "boom" }], { "x-kyora-exec-history": bad }))
    expect(notes((await vms(...args)).stderr)).toEqual([`exec ${command}: remote error: boom`])
  }
}, 10_000)

test("base64 output prints whole with line breaks, without padding and in the url alphabet", async () => {
  const output = [["stdout", "aGVs\nbG8gd29ybGQ"], ["stdout", "\r\nPj4-Pz8_"], ["stdout", "aGk=aGk="], ["stderr", "b29w\ncw"]]
  const { vms } = await setup(() => stream([started, ...output.map(([type, b64]) => ({ type, b64 })), exit(0)]))
  expect(await vms(...args)).toEqual({ code: 0, stdout: "hello world>>>???hi", stderr: "oops" })
})

test("exec_not_started retries with the same key, other refusals are answers", async () => {
  const bodies: { key: string; resumable: boolean }[] = []
  const { vms } = await scenario({ intercept: async (_, request) => {
    bodies.push(await request.json() as typeof bodies[number])
    if (bodies.length <= 2) return failure(503, "exec_not_started")
    if (bodies.length === 3) return stream([exit(0)])
    return failure(409, "exec_busy")
  } })
  expect((await vms(...args)).code).toBe(0)
  expect(bodies[0]!.key).toMatch(/^kyora-vms:[0-9a-f-]{36}$/)
  expect(bodies.map(body => body.key)).toEqual(Array(3).fill(bodies[0]!.key))
  const busy = await vms("exec", ID, "--", "busy")
  expect(busy.code).toBe(125)
  expect(busy.stderr).toContain("exec_busy")
  expect(bodies).toHaveLength(4)
  expect(bodies[3]!.key).not.toBe(bodies[0]!.key)
  expect(bodies.every(body => body.resumable)).toBe(true)
})

test("reattached comes while a quiet stream is still open, exactly once", async () => {
  let finish!: () => void
  const { spawn } = await setup(initial, () => new Response(new ReadableStream({
    start(controller) {
      const send = (event: unknown) => controller.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n"))
      send(attached)
      send(ping)
      finish = () => {
        send(exit(3))
        controller.close()
      }
    },
  })))
  const child = spawn(...args)
  await waitFor(() => child.stderr().includes("reattached"), 2000)
  expect(notes(child.stderr())).toEqual(["reconnecting…", "reattached"])
  finish()
  const result = await child.done
  expect(result.code).toBe(3)
  expect(notes(result.stderr)).toEqual(["reconnecting…", "reattached"])
})

test("a slow output reader does not hold reattached back", async () => {
  const data = "x".repeat(4 << 20)
  const { env, cwd } = await setup(initial, () => stream([attached, { type: "stdout", data }, exit(0)]))
  // a reader that takes nothing for 3 s: the kernel pipe fills and the CLI's writes wait on it
  const command = [...cliCommand(), ...args].map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ")
  const child = Bun.spawn(["bash", "-c", `set -o pipefail; ${command} | { sleep 3; wc -c; }`], { cwd, env, stdout: "pipe", stderr: "pipe" })
  let stderr = ""
  const reading = (async () => {
    for await (const chunk of child.stderr as unknown as AsyncIterable<Uint8Array>) stderr += Buffer.from(chunk).toString()
  })()
  try {
    const started = Date.now()
    await waitFor(() => stderr.includes("reattached"), 2500)
    expect(Date.now() - started).toBeLessThan(2500)
    expect(child.exitCode).toBeNull()
    expect(notes(stderr)).toEqual(["reconnecting…", "reattached"])
    expect((await new Response(child.stdout).text()).trim()).toBe(String(data.length))
    await reading
    expect([await child.exited, notes(stderr)]).toEqual([0, ["reconnecting…", "reattached"]])
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL")
  }
})

test("an immediate detach is no reattach, and each break after progress says reconnecting again", async () => {
  const answers = [stream([attached, detached]), stream([attached, { type: "stdout", data: "x\n" }, detached]), stream([attached, exit(0)])]
  const { vms } = await setup(initial, () => answers.shift()!)
  const result = await vms(...args)
  expect(result.stdout).toBe("x\n")
  expect(notes(result.stderr)).toEqual(["reconnecting…", "reattached", "reconnecting…", "reattached"])
})

test("long breaks say how long and why, even while a reattach hangs", async () => {
  await Promise.all([true, false].map(async hanging => {
    let recover = false
    const { spawn, env } = await setup(initial, (_, request) => hanging ? pending(request) : recover ? stream([attached, exit(0)]) : failure(502, "node_offline", "offline"))
    env.KYORA_VMS_REATTACH_WINDOW_MS = "32000"
    // a hanging reattach gives up after 30 s, when the note is due too: it starts at least a second later
    env.KYORA_VMS_REATTACH_BASE_MS = hanging ? "2000" : "15"
    const child = spawn(...args)
    await waitFor(() => child.stderr().includes("still reconnecting"), 31_500)
    recover = true
    const result = await child.done
    const lines = notes(result.stderr)
    expect(lines[0]).toBe("reconnecting…")
    expect(lines[1]).toStartWith(`still reconnecting to the command in ${ID} (`)
    expect(lines[1]).toEndWith(hanging ? " so far: rollout)" : ` so far: reattach to the command in ${ID}: offline)`)
    expect(result.code).toBe(hanging ? 125 : 0)
    if (hanging) expect(lines.at(-1)).toContain("could not reattach")
    else expect(lines.at(-1)).toBe("reattached")
  }))
}, 36_000)

test("a command gone mid-break stops retries at once", async () => {
  let goneAt = 0
  const { vms, attempts } = await setup(initial, attempt => {
    if (attempt < 4) return failure(502, "offline")
    goneAt = Date.now()
    return failure(404, "exec_not_found", "no such command")
  })
  const result = await vms(...args)
  expect(result.code).toBe(125)
  expect(result.stderr).toContain(`can't be reattached: reattach to the command in ${ID}: no such command`)
  expect(attempts).toHaveLength(4)
  expect(Date.now() - goneAt).toBeLessThan(500)
})

test("a detach before started resumes from the command header only", async () => {
  for (const [id, sawStart] of [[command, false], ["invalid", false], [null, false], [command, true]] as const) {
    const resume = id === command && !sawStart
    const headers = { "x-kyora-exec": "b".repeat(32), ...(id ? { "x-kyora-exec-id": id } : {}) }
    const { vms, attempts } = await setup(() => stream([...(sawStart ? [{ ...started, resumable: false }] : []), detached], headers),
      () => stream([attached, { type: "stdout", data: "done" }, { ...exit(7), bytes: { stdout: 4, stderr: 0 } }]))
    const result = await vms(...args)
    expect(result.code).toBe(resume ? 7 : 125)
    expect(attempts).toEqual(resume ? [`${attachRoute}?from=0,0`] : [])
    expect(result.stdout).toBe(resume ? "done" : "")
  }
})

test("a break before the first line resumes only a command named in the header, from zero", async () => {
  const headers = { ...header, "x-kyora-exec": "b".repeat(32) }
  const truncated = new Response('{"type":"started"}\n')
  for (const [response, code, resume] of [
    [new Response("", { headers }), 7, true],
    [new Response(breakAfter(truncated.body!, 3), { headers }), 7, true],
    [new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{")) } }), { headers: { ...headers, "x-kyora-keepalive-ms": "20" } }), 7, true],
    [new Response(""), 125, false],
    [new Response("", { headers: { "x-kyora-exec": command } }), 125, false],
    [new Response("", { headers: { ...headers, "x-kyora-exec-id": "bad" } }), 125, false],
    [stream([{ type: "started", resumable: false }], headers), 125, false],
    [stream([{ type: "ping" }], headers), 125, false],
    [stream([{ type: "error", message: "gone" }], headers), 125, false],
    [stream([exit(3)], headers), 3, false],
  ] as const) {
    const { vms, env, attempts } = await setup(() => response, () => stream([attached, exit(7)]))
    env.KYORA_VMS_STREAM_IDLE_MS = "100"
    const result = await vms(...args)
    expect(result.code, result.stderr).toBe(code)
    expect(attempts).toEqual(resume ? [`${attachRoute}?from=0,0`] : [])
  }
}, 15_000)

test("a host that cannot resume gets one attempt", async () => {
  let at = 0
  const { vms, attempts } = await setup(() => {
    at = Date.now()
    return new Response("", { headers: header })
  }, () => failure(501, "unsupported", "this sandbox's guest agent can't resume execs (an older image)"))
  const result = await vms(...args)
  expect(Date.now() - at).toBeLessThan(1000)
  expect(attempts).toHaveLength(1)
  expect(result.code).toBe(125)
  expect(result.stderr).toContain(`can't be reattached: reattach to the command in ${ID}: this sandbox's guest agent can't resume execs`)
})

test("a break before the first line does not extend the reattach window", async () => {
  let first = 0
  const empty = () => {
    first ||= Date.now()
    return new Response("", { headers: header })
  }
  const { vms, env, attempts } = await setup(empty, empty)
  env.KYORA_VMS_REATTACH_WINDOW_MS = "200"
  const at = Date.now()
  const result = await vms(...args)
  expect(attempts.length).toBeGreaterThan(0)
  expect(Date.now() - first).toBeGreaterThanOrEqual(200)
  expect(Date.now() - at).toBeLessThan(1000)
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("could not reattach within 200ms")
})

test("a break before started never sends exec twice, even if the command is unknown", async () => {
  for (const [body, known] of [["", true], ["", false], ['{"type":"detached"}\n', false]] as const) {
    const { vms, attempts, server } = await setup(() => new Response(body, { headers: header }), attempt => {
      if (!known) return failure(404, "exec_not_found", "no such exec in this sandbox")
      if (attempt === 1) return failure(503, "node_offline", "offline")
      return stream([attached, { type: "stdout", data: "done" }, exit(7)])
    })
    const result = await vms(...args)
    expect(server.requests).toEqual(known ? [execRoute, attachRoute, attachRoute] : [execRoute, attachRoute])
    expect(attempts).toEqual(Array(known ? 2 : 1).fill(`${attachRoute}?from=0,0`))
    expect(result.stdout).toBe(known ? "done" : "")
    expect(result.code).toBe(known ? 7 : 125)
    if (!known) expect(result.stderr).toContain("can't tell whether the command ran")
  }
})

test("cancelling during the first break neither reattaches nor starts the command again", async () => {
  const { spawn, server, env } = await setup(() => new Response("", { headers: header }))
  env.KYORA_VMS_REATTACH_BASE_MS = "1000"
  const child = spawn(...args)
  await waitFor(() => child.stderr().includes("reconnecting"))
  child.proc.kill("SIGINT")
  expect((await child.done).code).toBe(130)
  expect(server.requests).toEqual([execRoute, `POST /v1/sandboxes/${ID}/execs/${command}/cancel`])
})

test("--json after a break before the first line writes one JSON event per line and one exit", async () => {
  const output = { type: "stdout", data: "done\n" }
  const { vms } = await setup(() => new Response("", { headers: header }), () => stream([attached, output, exit(7)]))
  const result = await vms("exec", ID, "--json", "--", "true")
  expect(result.code).toBe(7)
  expect(result.stdout).toBe([attached, output, exit(7)].map(event => JSON.stringify(event) + "\n").join(""))
})
