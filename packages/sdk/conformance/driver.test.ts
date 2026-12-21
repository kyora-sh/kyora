import { expect, test } from "bun:test"
import { normalizeUrls, run, verify } from "./driver.js"
import { readCase } from "./contract.js"

const fixture = `bun "${import.meta.dir}/fixtures/faulty.ts"`

for (const [fault, name, expected] of [
  ["method", "health", "describe methods"],
  ["result", "health", "health.json call 1 (health): Error: outcome: expected"],
  ["extra", "health", "request 2: Error: expected no further request, got GET /v1/health"],
  ["missing", "health", "request 1: expected GET /v1/health, got no request"],
  ["path", "health", "request 1: Error: path: expected"],
  ["late", "health", "request 2: Error: expected no further request, got GET /v1/health"],
  ["previous", "delete-missing", "call 1 (domains.delete): Error: request 2:"],
  ["ownership", "snapshot-restore-ownership", "expected no further request, got DELETE /v1/sandboxes/sb_a"],
  ["ownership", "sandbox-queue-ownership", "expected no further request, got DELETE /v1/queue/t1"],
  ["partial", "broken-stream", 'expected error {"code":"network_error"'],
  ["timeout", "client-timeout", 'expected error {"code":"timeout"'],
] as const) {
  test(`rejects adapter fault: ${fault} in ${name}`, async () => {
    await expect(run(`${fixture} ${fault}`, name)).rejects.toThrow(expected)
  }, 10_000)
}

test("reports every failing case and exits unsuccessfully", async () => {
  const proc = Bun.spawn(["bun", import.meta.dir + "/driver.ts", "--adapter", fixture + " missing", "--case", "{health,environment-token}"], { stderr: "pipe" })
  const errors = await new Response(proc.stderr).text()
  expect(await proc.exited).toBe(1)
  expect(errors).toContain("failed environment-token.json")
  expect(errors).toContain("failed health.json")
})

test("stops an adapter even when its shell waits for it", async () => {
  let survived = false
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      survived = true
      return new Response()
    },
  })
  try {
    const cmd = `true && bun -e 'console.log("{}"); await Bun.sleep(200); await fetch("${probe.url}")'; true`
    await expect(run(cmd, "health")).rejects.toThrow("describe methods")
    await Bun.sleep(400)
    expect(survived).toBeFalse()
  } finally {
    probe.stop(true)
  }
})

test("only the root slash is optional in URL results", () => {
  const values = ["https://example.org/", "https://example.org/path/", "https://example.org/?q=a"]
  expect(normalizeUrls(values)).toEqual(["https://example.org", "https://example.org/path/", "https://example.org?q=a"])
})

test("an exited adapter leaves a diagnostic for every affected case", async () => {
  await expect(run("read x; exit 1", "{health,redirect}")).rejects.toThrow(/failed health\.json:.*\nfailed redirect\.json:/)
})

test("redaction covers escaped and encoded diagnostics", () => {
  const call = { method: "me", requests: [], expect: { result: null } }
  const reply = { result: null, events: [] }
  const token = "bad\ntoken"
  for (const encoded of ["bad\\ntoken", "bad\\u000atoken", "bad\\x0atoken", "bad%0Atoken", "bad%250atoken", Buffer.from(token).toString("base64")]) {
    expect(() => verify(call, { ...reply, inspection: "client " + encoded }, token)).toThrow("expected redaction")
    expect(() => verify(call, { error: { message: encoded } }, token)).toThrow("expected redaction")
  }
  expect(() => verify(call, { ...reply, inspection: "bad\\u00e9" }, "badé")).toThrow("expected redaction")
  expect(() => verify(call, { ...reply, inspection: "bad+token" }, "bad token")).toThrow("expected redaction")
  verify(call, { ...reply, inspection: "client [redacted]" }, token)
})

test("a cleaned-up restore cannot return a leftover sandbox id", async () => {
  const call = (await readCase("snapshot-restore-ownership.json")).calls[1]!
  const error = { ...call.expect.error, message: "failed" }
  verify(call, { error, events: call.expect.events })
  expect(() => verify(call, { error: { ...error, sandboxId: "sb_a" }, events: call.expect.events })).toThrow("unexpected sandboxId")
})

test("switching environments reports the old shutdown failure and still runs the next case", async () => {
  const proc = Bun.spawn(["bun", import.meta.dir + "/driver.ts", "--adapter", fixture + " shutdown", "--case", "{environment-token,health}"], {
    env: { ...process.env, KYORA_VMS_URL: "https://example.org" }, stdout: "pipe", stderr: "pipe",
  })
  const errors = await new Response(proc.stderr).text()
  expect(await proc.exited).toBe(1)
  expect(errors).toContain("shutdown after environment-token.json")
  expect(errors).not.toContain("failed health.json")
  expect(await new Response(proc.stdout).text()).toContain("ok health.json")
})

test("exec results must carry the key bound by the request", async () => {
  const call = (await readCase("exec-generated-keys.json")).calls[0]!
  const keys = new Map([["$key:first", "generated"]])
  const reply = (key: string) => ({ events: [], result: { ...call.expect.result as object, key } })
  verify(call, reply("generated"), undefined, keys)
  expect(() => verify(call, reply("changed"), undefined, keys)).toThrow("outcome")
})

test("terminal exec errors require recovery details even without an id", async () => {
  for (const call of (await readCase("exec-detach.json")).calls.slice(-2)) {
    for (const field of ["execId", "key", "offsets"]) {
      const error: Record<string, unknown> = { ...call.expect.error, message: "failed" }
      delete error[field]
      expect(() => verify(call, { error, events: call.expect.events })).toThrow("error." + field)
    }
  }
})
