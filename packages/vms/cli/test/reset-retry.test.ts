import { expect, test } from "bun:test"
import { join } from "node:path"
import { waitFor, write } from "./support/fixtures"
import { failure, ID, useScenarios } from "./support/scenario"

const scenario = useScenarios()
const reset = (retryAfter = "0") => Response.json({ error: "do_reset", message: "kyora cloud restarted while it answered; try again" }, { status: 503, headers: { "retry-after": retryAfter } })

for (const body of ["", "<html>Bad Gateway</html>"]) test(`non-JSON server errors use plain wording (${body ? "HTML" : "empty"})`, async () => {
  for (const direct of [true, false]) {
    const { vms } = await scenario({ intercept: () => new Response(body, { status: 502 }) }, direct)
    const result = await vms("ls")
    expect(result.code).toBe(125)
    expect(result.stderr).toContain("the server request failed (HTTP 502)")
  }
})

test("a GET answered do_reset is asked again after the server's Retry-After", async () => {
  const times: number[] = []
  const { vms } = await scenario({ intercept: () => times.push(Date.now()) === 1 ? reset("1") : null })
  const result = await vms("ls", "--json")
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ sandboxes: [] })
  expect(times).toHaveLength(2)
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(900)
})

for (const [seconds, attempts] of [["60", 1], ["0", 4]] as const) {
  test(`GET stops at the deadline or try budget with Retry-After ${seconds}`, async () => {
    const { vms, server } = await scenario({ intercept: () => reset(seconds) })
    const started = Date.now()
    const result = await vms("ls")
    expect(result.code).toBe(125)
    expect(result.stderr).toContain("kyora cloud restarted while it answered")
    expect(server.requests).toEqual(Array(attempts).fill("GET /v1/sandboxes"))
    if (seconds === "60") expect(Date.now() - started).toBeLessThan(1000)
  })
}

test("a create whose do_reset or internal error carries its key back is sent again with the same key", async () => {
  const sent: Array<{ key: string | null; version: string | null }> = []
  const { vms, server } = await scenario({ intercept: (_, request) => {
    const key = request.headers.get("idempotency-key")
    sent.push({ key, version: request.headers.get("cloudflare-workers-version-key") })
    const headers = { "idempotency-key": key ?? "" }
    if (sent.length === 1) return Response.json({ error: "do_reset", retryAfterMs: 0 }, { status: 503, headers })
    if (sent.length === 2) return Response.json({ error: "internal", retryAfterMs: 0 }, { status: 500, headers })
    return Response.json({ id: ID }, { status: 201, headers })
  } })
  const result = await vms("create", "--json")
  expect(result.code, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ id: ID })
  expect(server.requests).toEqual(Array(3).fill("POST /v1/sandboxes"))
  expect(new Set(sent.map(call => call.key)).size).toBe(1)
  expect(sent.every(call => call.key && call.version === call.key)).toBe(true)
})

for (const [label, answer] of [
  ["do_reset without the key", () => reset()],
  ["no_capacity under the key", (key: string) => Response.json({ error: "no_capacity", message: "no room" }, { status: 503, headers: { "idempotency-key": key } })],
  ["an internal error without it", () => Response.json({ error: "internal", message: "internal error" }, { status: 500 })],
] as const) test(`a create answered ${label} is not sent again`, async () => {
  const { vms, server } = await scenario({ intercept: (_, request) => answer(request.headers.get("idempotency-key")!) })
  expect((await vms("create")).code).toBe(125)
  expect(server.requests).toEqual(["POST /v1/sandboxes"])
})

test("a queued create keeps polling through do_reset instead of giving up", async () => {
  const { server, vms } = await scenario({ queueAhead: 0, queuePoll: attempt => attempt <= 2 ? reset() : null })
  const result = await vms("create", "--wait", "30s", "--json")
  expect(result.code, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout).id).toBe([...server.sandboxes.keys()][0]!)
  expect([...server.tickets.values()].map(ticket => ticket.polls)).toEqual([3])
})

test("reset deadlines limit retries, leaving healthy downloads and successful streams alone", async () => {
  await Promise.all(["prepare", "stream", "slow", "overrun", "unbounded"].map(async mode => {
    const { cwd, env, server, spawn } = await scenario()
    const download = mode !== "slow" && mode !== "overrun"
    const route = download ? `GET /v1/sandboxes/${ID}/files` : "GET /v1/sandboxes"
    const times: number[] = []
    let cancelled = 0
    await write(cwd, "out", "download")
    const tar = Bun.spawnSync(["tar", "-cf", "-", "out"], { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" } })
    expect(tar.exitCode).toBe(0)
    env.KYORA_VMS_REATTACH_WINDOW_MS = "300"
    server.options.intercept = async (path, request) => {
      if (path !== route) return null
      const attempt = times.push(Date.now())
      if (mode === "prepare") {
        await Bun.sleep(15_500)
        return new Response(new Uint8Array(tar.stdout))
      }
      if (attempt === 1) return reset()
      if (mode === "overrun" && attempt === 2) return reset("8")
      if (mode === "stream") {
        let rest: ReturnType<typeof setTimeout>
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(tar.stdout.subarray(0, 1))
            rest = setTimeout(() => {
              controller.enqueue(tar.stdout.subarray(1))
              controller.close()
            }, 15_500)
          },
          cancel: () => clearTimeout(rest),
        }))
      }
      if (mode === "slow" && attempt === 2) {
        await Bun.sleep(3000)
        return reset()
      }
      if (mode === "overrun" || (mode === "unbounded" && attempt > 2)) return failure(403, "refused", "no", { retryable: false })
      return new Promise<Response>(resolve => request.signal.addEventListener("abort", () => {
        cancelled = Date.now()
        resolve(new Response(null, { status: 499 }))
      }))
    }
    const child = download ? spawn("pull", ID, "out", "--to", "results") : spawn("ls")
    if (mode === "overrun") {
      await waitFor(() => times.length === 2, 2000, "the first reset retry")
      await Bun.sleep(4000)
      process.kill(child.proc.pid, "SIGSTOP")
      try {
        await Bun.sleep(11_500)
      } finally {
        process.kill(child.proc.pid, "SIGCONT")
      }
    }
    const result = await child.done
    if (mode === "prepare" || mode === "stream") {
      expect(result.code, result.stderr).toBe(0)
      expect(times).toHaveLength(mode === "prepare" ? 1 : 2)
      expect(await Bun.file(join(cwd, "results/out")).text()).toBe("download")
    } else {
      expect(result.code).toBe(125)
      if (mode === "overrun") {
        expect(times).toHaveLength(2)
        expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(190)
        expect(result.stderr).toContain("kyora cloud restarted while it answered")
      } else {
        await waitFor(() => cancelled, 1000, "reset deadline cancellation")
        expect(cancelled - times[0]!).toBeGreaterThanOrEqual(14_950)
        expect(cancelled - times[0]!).toBeLessThan(16_000)
        if (mode === "slow") expect(times).toHaveLength(3)
        else expect(times.filter(time => time < cancelled)).toHaveLength(2)
      }
    }
  }))
}, 21_000)
