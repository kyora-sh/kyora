import { randomBytes } from "node:crypto"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { write } from "./support/fixtures"
import { failure, ID, stream, useScenarios } from "./support/scenario"

const scenario = useScenarios()
const final = (status: number, error: string, message = "no") => failure(status, error, message, { retryable: false })

test("a final refusal stops session attachment", async () => {
  const { cwd, kyora, server } = await scenario({ intercept: () => final(503, "do_reset") })
  const exec = "a".repeat(32)
  await write(cwd, ".local/state/kyora/sessions/work.json", JSON.stringify({ name: "work", repo: cwd, sandbox: ID, exec }), 0o600)
  const result = await kyora("session", "attach", "work", "--raw")
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("lost the session's stream")
  expect(server.requests).toEqual([`GET /v1/sandboxes/${ID}/execs/${exec}/stream`])
})

for (const status of [429, 200, 410]) {
  test(`a final slow_down (${status}) ends device polling`, async () => {
    const { vms, server } = await scenario({ intercept: route => route.endsWith("/device/token") ? final(status, "slow_down", "poll refused") : null })
    const result = await vms("login")
    expect(result.code).toBe(125)
    expect(result.stderr).toContain("poll refused")
    expect(server.requests.filter(route => route.endsWith("/device/token"))).toHaveLength(1)
  })
}

test("a normal 429 slows device polling down and the next answer stands", async () => {
  const times: number[] = []
  const { vms } = await scenario({ intercept: route => {
    if (!route.endsWith("/device/token")) return null
    return times.push(Date.now()) === 1 ? failure(429, "slow_down") : failure(410, "denied", "not approved")
  } })
  expect((await vms("login")).stderr).toContain("login denied: not approved")
  expect(times).toHaveLength(2)
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(5900)
}, 12_000)

test("a final refusal to destroy warns without a second attempt", async () => {
  let at = 0
  const { vms, server } = await scenario({ intercept: route => {
    if (!route.startsWith("DELETE /v1/sandboxes/")) return null
    at = Date.now()
    return final(500, "internal")
  } })
  const result = await vms("run", "--no-git", "--", "true")
  expect(result.code, result.stderr).toBe(0)
  expect(result.stderr).toContain(`WARNING: sandbox ${server.execs[0]!.id} may still be running`)
  expect(server.requests.filter(route => route.startsWith("DELETE /v1/sandboxes/"))).toHaveLength(1)
  expect(Date.now() - at).toBeLessThan(1000)
})

test("a keyed create stops at a final reset even when the key is echoed", async () => {
  let key: string | null = null
  const { vms, server } = await scenario({ intercept: (_, request) => {
    key = request.headers.get("idempotency-key")
    return Response.json({ error: "do_reset", retryable: false, retryAfterMs: 0 }, { status: 503, headers: { "idempotency-key": key ?? "" } })
  } })
  const result = await vms("create")
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("do_reset")
  expect(key).toBeTruthy()
  expect(server.requests).toEqual(["POST /v1/sandboxes"])
})

for (const [status, code] of [[503, "exec_not_started"], [409, "exec_busy"]] as const) {
  test(`a final ${code} stops the start even just after an exit`, async () => {
    let calls = 0
    const { vms } = await scenario({ exec: () => ++calls === 1
      ? stream([{ type: "stdout", data: '{"id":"full-0123"}' }, { type: "exit", code: 0 }])
      : final(status, code, code) })
    const result = await vms("image", "build", "ci-web", "--from", "gha-runner", "--package", "jq")
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain(code)
    expect(calls).toBe(2)
  })
}

test("a final refusal during a ranged download stops extraction without another download", async () => {
  const { server, vms } = await scenario({ ranges: true, range: start => start >= (64 << 20) ? final(503, "no_capacity", "download refused") : null })
  const created = await vms("create")
  expect(created.code, created.stderr).toBe(0)
  const id = created.stdout.trim()
  await Bun.write(join(server.work(id), "out"), randomBytes(65 << 20))
  const result = await vms("pull", id, "out")
  expect(result.code, result.stderr).toBe(125)
  expect(result.stderr).toContain("download refused")
  expect(server.downloadAttempts).toBe(1)
  expect(server.rangeGets.filter(range => range.status === 503)).toHaveLength(1)
}, 20_000)

test("a GET answered do_reset with retryable: false is not asked again", async () => {
  const { server, vms } = await scenario({ intercept: () => Response.json({ error: "do_reset", retryable: false }, { status: 503, headers: { "retry-after": "0" } }) })
  const result = await vms("ls")
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("do_reset")
  expect(server.requests).toEqual(["GET /v1/sandboxes"])
})

test("a queued create stops polling at a final refusal", async () => {
  const { server, vms } = await scenario({ queueAhead: 0, queuePoll: () => final(502, "internal", "the ticket is gone") })
  const result = await vms("create", "--wait", "30")
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("the ticket is gone")
  const [ticket] = server.tickets.keys()
  expect(server.requests).toEqual(["POST /v1/sandboxes", `GET /v1/queue/${ticket}`, `DELETE /v1/queue/${ticket}`])
  expect([...server.tickets.values()].map(ticket => ticket.polls)).toEqual([1])
})

test("a 429 sandbox_limit keeps its own hint, final or not", async () => {
  for (const extra of [{}, { retryable: false }]) {
    const { vms } = await scenario({ intercept: () => failure(429, "sandbox_limit", "at your limit", extra) })
    expect((await vms("ls")).stderr).toContain("you are at your limit of concurrent sandboxes; `kyora vms ls`, then `kyora vms rm <id>`")
  }
})
