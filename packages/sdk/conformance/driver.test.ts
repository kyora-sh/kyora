import { expect, test } from "bun:test"
import { normalizeUrls, run } from "./driver.js"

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
