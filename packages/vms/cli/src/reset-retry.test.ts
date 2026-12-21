import { afterEach, expect, test } from "bun:test"
import { ApiError, errorCode, VmsClient } from "./api"

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const client = () => new VmsClient({ url: "https://cloud.test", key: "kyora_test" })

function serve(answers: Array<() => Response>): { calls: Array<{ method: string; path: string; at: number }> } {
  const calls: Array<{ method: string; path: string; at: number }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, at: Date.now() })
    const next = answers[Math.min(calls.length - 1, answers.length - 1)]!
    return next()
  }) as typeof fetch
  return { calls }
}

for (const phase of ["request", "response"]) test(`an upload ${phase} reset keeps the transport error out of ApiError.code`, async () => {
  const reset = Object.assign(new TypeError("socket closed"), { code: "ECONNRESET" })
  serve([() => {
    if (phase === "request") throw reset
    return new Response(new ReadableStream({ start(controller) { controller.error(reset) } }))
  }])
  const error = await client().completeUpload("sb_a", "upload", []).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ApiError)
  expect((error as ApiError).code).toBeUndefined()
  expect((error as ApiError).cause).toBe(reset)
  expect(errorCode(error)).toBe("ECONNRESET")
})
