import { expect, test } from "bun:test"
import { failure, getRoute, ID, notes, useScenarios } from "./support/scenario"

const scenario = useScenarios()

async function check(body: Record<string, unknown>, gone: string | null, status = 404) {
  const { vms, server } = await scenario({ intercept: route => route === getRoute ? Response.json({ error: "not_found", ...body }, { status }) : failure(404, "not_found") })
  const result = await vms("pull", ID, "out")
  expect(result.code).toBe(125)
  expect(notes(result.stderr)).toEqual([gone ? `/work/out: not downloaded, ${gone}` : "/work/out: not found in the sandbox"])
  expect(server.requests).toEqual([`${getRoute}/files`, getRoute])
  const get = await vms("ls", ID)
  expect(get.code).toBe(125)
  return notes(get.stderr).join("\n")
}

test("a 404's ended is why the sandbox ended, whatever its message says", async () => {
  await check({ message: `sandbox ${ID} has ended: reaped`, ended: "reaped on its machine" }, `sandbox ${ID} is gone (reaped on its machine)`)
})

test("a 404's endedCause is said in plain words after the server's message", async () => {
  const cases: [string, string, string][] = [
    ["expired", "expired", "its lifetime (ttlSeconds) ran out"],
    ["idle", "deleted", "its idle timeout (idleSeconds) ran out"],
    ["the sandbox ended", "reaped", "its machine stopped it: an idle timeout, or the machine ran out of memory or restarted"],
    ["lost", "lost", "its machine was lost, and what ran in it with it"],
    ["lost", "revoked", "its machine was taken out of service"],
    ["evicted: its machine was needed", "evicted", "its machine was needed for another sandbox"],
    ["failed", "failed", "it failed to start or stopped on an error"],
    ["deleted", "deleted", "it was deleted"],
  ]
  for (const [ended, endedCause, sentence] of cases) {
    const message = `sandbox ${ID} is gone (${ended})`
    const reason = `${message}: ${sentence}`
    expect(await check({ message, ended, endedCause }, reason)).toBe(`get ${ID}: ${reason}`)
  }
}, 15_000)

test("an unknown or redundant cause keeps the server's words alone", async () => {
  for (const [ended, endedCause] of [["its parent session ended", "deleted"], ["ended", "ended"], ["gone", "melted"]]) {
    const message = `sandbox ${ID} is gone (${ended})`
    expect(await check({ message, ended, endedCause }, message)).toBe(`get ${ID}: ${message}`)
  }
})

test("a server without ended is read from its message", async () => {
  const message = `sandbox ${ID} is gone (expired)`
  await check({ message }, message)
})

test("any other 404, an empty or non-string ended, or ended on another status proves nothing", async () => {
  for (const ended of [undefined, "", 7, null]) await check({ message: "no such sandbox", ended }, null)
  await check({ error: "starting", message: `sandbox ${ID} is still starting`, ended: "expired" }, null, 409)
}, 10_000)
