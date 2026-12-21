import { afterEach, expect, test } from "bun:test"
import { ApiError, ApiResponseError, finalRefusal, VmsClient } from "./api"
import { reattachable } from "./exec"
import { retryable } from "./multipart"
import { transient } from "./transfer"

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const client = () => new VmsClient({ url: "https://cloud.test", key: "kyora_test" })
const LIFETIME = "a lifetime of 36000 s is unavailable here (longest: 8h); choose a shorter --ttl"

function serve(answer: (path: string, headers: Headers) => Response): string[] {
  const paths: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (path === "/v1/health") return Response.json({ version: "kyora-cloud" })
    paths.push(path)
    return answer(path, new Headers(init?.headers))
  }) as typeof fetch
  return paths
}

test("an error keeps what the body said about retrying, through a response error too", async () => {
  serve(() => Response.json({ error: "no_capacity", message: LIFETIME, retryable: false }, { status: 503 }))
  const refused = (await client().list().catch((error: unknown) => error)) as ApiError
  expect(refused.retryable).toBe(false)
  expect(finalRefusal(refused)).toBe(true)
  expect(new ApiResponseError(refused, {}).retryable).toBe(false)
  serve(() => Response.json({ error: "no_capacity", message: "capacity unavailable", retryable: true }, { status: 503 }))
  const again = (await client().list().catch((error: unknown) => error)) as ApiError
  expect(again.retryable).toBe(true)
  expect(again.message).toContain("retry later")
  serve(() => Response.json({ error: "no_capacity", message: "capacity unavailable" }, { status: 503 }))
  expect(((await client().list().catch((error: unknown) => error)) as ApiError).retryable).toBeUndefined()
})

test("no retry predicate goes on after a final refusal", () => {
  for (const status of [0, 429, 502, 503, 504]) {
    const said = new ApiError("refused", status, "no_capacity", undefined, undefined, false)
    const unsaid = new ApiError("refused", status, "no_capacity")
    expect([retryable(said), transient(said), reattachable(said)]).toEqual([false, false, false])
    expect(retryable(unsaid)).toBe(true)
    expect(reattachable(unsaid)).toBe(true)
  }
})
