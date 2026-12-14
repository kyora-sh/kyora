import { afterEach, expect, test } from "bun:test"
import { ApiError, ApiResponseError, finalRefusal, VmsClient } from "./api"
import { reattachable } from "./exec"
import { retryable } from "./multipart"
import { destroyQuietly } from "./run"
import { follow } from "./sessions/attach"
import { pull, transient } from "./transfer"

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

test("a final refusal stops session attachment", async () => {
  const paths = serve(() => Response.json({ error: "do_reset", message: "no", retryable: false }, { status: 503 }))
  const result = await follow(client(), "sb_one", "command", { raw: true, signal: new AbortController().signal, windowMs: 100 })
  expect(result.kind).toBe("lost")
  expect(paths).toHaveLength(1)
})

test("a final 429 ends device polling while a normal 429 slows it down", async () => {
  serve(() => Response.json({ error: "slow_down", retryable: false }, { status: 429 }))
  await expect(client().devicePoll("test")).rejects.toMatchObject({ status: 429, retryable: false })
  serve(() => Response.json({ error: "slow_down" }, { status: 429 }))
  expect(await client().devicePoll("test")).toEqual({ status: "slow_down" })
})

test("a slow_down body cannot restart polling after a final refusal", async () => {
  for (const status of [200, 410]) {
    serve(() => Response.json({ error: "slow_down", retryable: false }, { status }))
    await expect(client().devicePoll("test")).rejects.toMatchObject({ status, code: "slow_down", retryable: false })
  }
})

test("a final refusal to destroy warns without a second attempt", async () => {
  const paths = serve(() => Response.json({ error: "internal", retryable: false }, { status: 500 }))
  let waited = false
  expect(await destroyQuietly(client(), "sb_one", async () => { waited = true })).toBe(false)
  expect(waited).toBe(false)
  expect(paths).toHaveLength(1)
})

test("a keyed create stops at a final reset even when the key is echoed", async () => {
  const paths = serve((_, headers) => {
    const key = headers.get("idempotency-key")
    expect(key).toBeTruthy()
    return Response.json({ error: "do_reset", retryable: false, retryAfterMs: 0 }, { status: 503, headers: { "idempotency-key": key! } })
  })
  await expect(client().create({})).rejects.toMatchObject({ code: "do_reset", retryable: false })
  expect(paths).toHaveLength(1)
})

for (const [status, code] of [[503, "exec_not_started"], [409, "exec_busy"]] as const) {
  test(`a final ${code} stops the start even just after an exit`, async () => {
    const api = client()
    const paths = serve(() => Response.json({ error: code, retryable: false }, { status }))
    api.execExited("sb_one")
    await expect(api.exec("sb_one", { cmd: ["true"] })).rejects.toMatchObject({ code, retryable: false })
    expect(paths).toHaveLength(1)
  })
}

test("a final refusal while reading a download survives extraction", async () => {
  const api = client()
  let reads = 0
  const refused = new ApiError("no", 503, "no_capacity", undefined, undefined, false)
  api.download = async () => {
    reads++
    return new Response(new ReadableStream({ start(controller) { controller.error(refused) } }))
  }
  await expect(pull(api, "sb_one", "/work/out", ".")).rejects.toBe(refused)
  expect(reads).toBe(1)
})

test("a GET answered do_reset with retryable: false is not asked again", async () => {
  const paths = serve(() => Response.json({ error: "do_reset", message: "no", retryable: false }, { status: 503, headers: { "retry-after": "0" } }))
  await expect(client().list()).rejects.toMatchObject({ code: "do_reset", retryable: false })
  expect(paths).toHaveLength(1)
})

test("a queued create stops polling at a final refusal", async () => {
  let n = 0
  const paths = serve(() => n++ === 0
    ? Response.json({ status: "queued", ticket: "tkt_1", position: 1 }, { status: 202 })
    : Response.json({ error: "internal", message: "the ticket is gone", retryable: false }, { status: 502 }))
  await expect(client().create({ image: "default" } as never, { wait: 30 })).rejects.toMatchObject({ code: "internal", retryable: false })
  expect(paths).toHaveLength(2)
})

test("a 429 sandbox_limit keeps its own hint, final or not", async () => {
  for (const extra of [{}, { retryable: false }]) {
    serve(() => Response.json({ error: "sandbox_limit", message: "at your limit", ...extra }, { status: 429 }))
    await expect(client().list()).rejects.toThrow("you are at your limit of concurrent sandboxes; `kyora vms ls`, then `kyora vms rm <id>`")
  }
})
