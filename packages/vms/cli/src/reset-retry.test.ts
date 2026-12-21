import { afterEach, expect, test } from "bun:test"
import { ApiError, errorCode, UploadReplyError, VmsClient } from "./api"
import { transient } from "./transfer"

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

test("a reply Node's fetch cut off with a clean close is a reset, so the upload goes up again", async () => {
  // undici's shape: no code anywhere, the parser's complaint as the cause
  const cut = new TypeError("terminated", { cause: Object.assign(new Error("Response does not match the HTTP/1.1 protocol (Invalid EOF state)"), { name: "HTTPParserError" }) })
  serve([() => new Response(new ReadableStream({ start(controller) { controller.error(cut) } }))])
  const error = await client().completeUpload("sb_a", "upload", []).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(UploadReplyError)
  expect((error as ApiError).status).toBe(0)
  expect(errorCode(error)).toBe("ECONNRESET")
  expect(transient(error)).toBe(true)
})

test("a reply Deno's fetch could not finish reading is a reset too", async () => {
  const cut = new TypeError("error reading a body from connection")
  serve([() => new Response(new ReadableStream({ start(controller) { controller.error(cut) } }))])
  const error = await client().completeUpload("sb_a", "upload", []).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(UploadReplyError)
  expect(errorCode(error)).toBe("ECONNRESET")
  expect(transient(error)).toBe(true)
})
