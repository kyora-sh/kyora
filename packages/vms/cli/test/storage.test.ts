import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { rm, truncate } from "node:fs/promises"
import { join } from "node:path"
import { baseEnv, cli, tempDir, write } from "./support/fixtures"

setDefaultTimeout(30_000)

let root: string
let server: ReturnType<typeof Bun.serve>
const calls: string[] = []
const sizes = new Map<string, number>()
let override: Record<string, unknown> | null
const signed: unknown[] = []

beforeEach(async () => {
  root = await tempDir("storage")
  calls.length = signed.length = 0
  sizes.clear()
  override = null
  const uploads = new Map<number, number>()
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 128 * 1024 ** 2, async fetch(request) {
    const url = new URL(request.url)
    const method = request.method
    calls.push(method + " " + url.pathname + url.search)
    if (request.headers.get("authorization") !== "Bearer kysk_test") return new Response(null, { status: 401 })
    if (url.pathname.endsWith("/presign")) {
      signed.push(await request.json())
      return Response.json({ url: "https://example.test/download" })
    }
    const match = /^\/v1\/storage\/buckets\/assets\/o(?:\/(.+))?$/.exec(url.pathname)
    if (!match) return new Response(null, { status: 404 })
    if (!match[1]) {
      const prefix = url.searchParams.get("prefix") ?? ""
      const limit = Number(url.searchParams.get("limit"))
      const after = url.searchParams.get("cursor") ?? ""
      const keys = [...sizes.keys()].filter((entry) => entry.startsWith(prefix) && entry > after).sort()
      const page = keys.slice(0, limit)
      return Response.json({ objects: page.map((key) => ({ key, size: sizes.get(key), lastModified: "" })), prefixes: [], cursor: keys.length > limit ? page.at(-1) : null })
    }
    const key = decodeURIComponent(match[1])
    if (url.searchParams.has("uploads")) return Response.json({ key, uploadId: "u1", maxParts: 10000, maxPartBytes: 64 * 1024 ** 2, ...override }, { status: 201 })
    if (method === "DELETE") return new Response(null, { status: 204 })
    if (method === "PUT") {
      const size = (await request.arrayBuffer()).byteLength
      if (request.headers.get("content-length") !== String(size)) return new Response(null, { status: 400 })
      if (url.searchParams.has("uploadId")) {
        const partNumber = Number(url.searchParams.get("partNumber"))
        uploads.set(partNumber, size)
        return Response.json({ partNumber: override ? 2 : partNumber, etag: "e" + partNumber })
      }
      return Response.json({ key, size, etag: "x" })
    }
    const { parts } = await request.json() as { parts: Array<{ partNumber: number }> }
    return Response.json({ key, size: parts.reduce((total, part) => total + uploads.get(part.partNumber)!, 0), etag: "done" })
  } })
})

afterEach(async () => {
  server.stop(true)
  await rm(root, { recursive: true, force: true })
})

const run = (...args: string[]) => cli(["storage", ...args, "--json"], { cwd: root, env: baseEnv(server.url.origin, { KYORA_STORAGE_KEY: "kysk_test" }) })

async function storage(...args: string[]) {
  const result = await run(...args)
  expect(result.code).toBe(0)
  return JSON.parse(result.stdout)
}

const size = 150 * 1024 ** 2
async function big() {
  await write(root, "big", "")
  await truncate(join(root, "big"), size)
}

describe("kyora vms storage", () => {
  test("put: one PUT for a small file, parts for one over the single-PUT size", async () => {
    await write(root, "small", "hello")
    expect(await storage("put", "assets", "dir/a b.txt", "small")).toMatchObject({ key: "dir/a b.txt", size: 5 })
    expect(calls).toEqual(["PUT /v1/storage/buckets/assets/o/dir/a%20b.txt"])
    await big()
    expect(await storage("put", "assets", "big.bin", "big")).toMatchObject({ size })
    expect(calls.slice(1)).toEqual([
      "POST /v1/storage/buckets/assets/o/big.bin?uploads",
      "PUT /v1/storage/buckets/assets/o/big.bin?uploadId=u1&partNumber=1",
      "PUT /v1/storage/buckets/assets/o/big.bin?uploadId=u1&partNumber=2",
      "PUT /v1/storage/buckets/assets/o/big.bin?uploadId=u1&partNumber=3",
      "POST /v1/storage/buckets/assets/o/big.bin?uploadId=u1",
    ])
  })

  test("multipart rejects empty IDs, impossible limits and mismatched part receipts", async () => {
    await big()
    for (const [failure, reason, methods] of [
      [{ uploadId: "" }, "missing upload ID", ["POST"]],
      [{ maxParts: 1 }, "file needs too many parts", ["POST", "DELETE"]],
      [{ maxPartBytes: 0 }, "invalid multipart limits", ["POST", "DELETE"]],
      [{}, "invalid part receipt", ["POST", "PUT", "DELETE"]],
    ] as const) {
      override = failure
      calls.length = 0
      const result = await run("put", "assets", "big", "big")
      expect(result.code).toBe(125)
      expect(result.stderr).toContain(reason)
      expect(calls.map((call) => call.split(" ")[0])).toEqual([...methods])
    }
  })

  test("ls follows the cursor, up to --limit", async () => {
    for (let index = 0; index < 2500; index++) sizes.set("k/" + String(index).padStart(4, "0"), 1)
    expect((await storage("ls", "assets", "k/")).objects).toHaveLength(2500)
    expect((await storage("ls", "assets", "k/", "--limit", "1200")).objects).toHaveLength(1200)
  })

  test("keys are encoded a segment at a time; bad arguments are usage errors", async () => {
    await write(root, "small", "hello")
    await storage("put", "assets", "a/ü ?#/x", "small")
    expect(calls).toEqual(["PUT /v1/storage/buckets/assets/o/a/%C3%BC%20%3F%23/x"])
    for (const args of [["nope"], ["get", "--put"], ["presign", "b", "k", "--put", "--inline"], ["presign", "b", "k", "--length", "3"]]) {
      const result = await run(...args)
      expect(result.code).toBe(125)
      expect(result.stderr).toContain("storage --help")
    }
    expect(calls).toHaveLength(1)
  })

  test("presign asks for a download, inline media with --inline, or a PUT of a stated length", async () => {
    await storage("presign", "assets", "a.png")
    await storage("presign", "assets", "a.png", "--ttl", "60", "--inline")
    await storage("presign", "assets", "up.bin", "--put", "--length", "5")
    expect(signed).toEqual([
      { key: "a.png", method: "GET" },
      { key: "a.png", method: "GET", ttlSeconds: 60, inline: true },
      { key: "up.bin", method: "PUT", contentLength: 5 },
    ])
  })
})
