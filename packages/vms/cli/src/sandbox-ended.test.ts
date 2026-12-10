import { afterEach, expect, test } from "bun:test"
import { ApiError, VmsClient } from "./api"
import { sandboxEnded } from "./run"

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const ID = "sb_0123456789abcdef"
const client = () => new VmsClient({ url: "https://cloud.test", key: "kyora_test" })
const answer = (status: number, body: unknown) => {
  globalThis.fetch = (async () => Response.json(body, { status })) as unknown as typeof fetch
}

test("a 404's ended is why the sandbox ended, whatever its message says", async () => {
  answer(404, { error: "not_found", message: `sandbox ${ID} has ended: reaped`, ended: "reaped on its machine" })
  expect(await client().get(ID).catch((error: unknown) => error)).toMatchObject({ status: 404, code: "not_found", ended: "reaped on its machine" })
  expect(await sandboxEnded(client(), ID)).toBe(`sandbox ${ID} is gone (reaped on its machine)`)
})

test("a 404's endedCause is kept on the error and said in plain words after the server's message", async () => {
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
    answer(404, { error: "not_found", message: `sandbox ${ID} is gone (${ended})`, ended, endedCause })
    const error = await client().get(ID).catch((caught: unknown) => caught) as ApiError
    expect(error).toMatchObject({ status: 404, code: "not_found", ended, endedCause })
    expect(error.message).toStartWith(`get ${ID}: sandbox ${ID} is gone (${ended}): ${sentence}`)
    expect(await sandboxEnded(client(), ID)).toBe(`sandbox ${ID} is gone (${ended}): ${sentence}`)
  }
})

test("an endedCause with nothing to add, or one this client does not know, keeps the server's words alone", async () => {
  for (const [ended, endedCause] of [["its parent session ended", "deleted"], ["ended", "ended"], ["gone", "melted"]]) {
    answer(404, { error: "not_found", message: `sandbox ${ID} is gone (${ended})`, ended, endedCause })
    const error = await client().get(ID).catch((caught: unknown) => caught) as ApiError
    expect(error.endedCause).toBe(endedCause)
    expect(error.message).not.toContain(`(${ended}):`)
    expect(await sandboxEnded(client(), ID)).toBe(`sandbox ${ID} is gone (${ended})`)
  }
})

test("a server without ended is read from its message, as before", async () => {
  answer(404, { error: "not_found", message: `sandbox ${ID} is gone (expired)` })
  expect(await sandboxEnded(client(), ID)).toBe(`sandbox ${ID} is gone (expired)`)
})

test("any other 404, an empty or non-string ended, or ended on another status proves nothing", async () => {
  answer(404, { error: "not_found", message: "no such sandbox" })
  expect(await sandboxEnded(client(), ID)).toBeNull()
  for (const ended of ["", 7, null]) {
    answer(404, { error: "not_found", message: "no such sandbox", ended })
    expect(await sandboxEnded(client(), ID)).toBeNull()
  }
  answer(409, { error: "starting", message: `sandbox ${ID} is still starting`, ended: "expired" })
  const error = await client().get(ID).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ApiError)
  expect((error as ApiError).ended).toBeUndefined()
  expect(await sandboxEnded(client(), ID)).toBeNull()
})
