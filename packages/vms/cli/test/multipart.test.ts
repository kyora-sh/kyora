import { expect, setDefaultTimeout, test } from "bun:test"
import { startCutProxy } from "./support/cut-proxy"
import { startFakeVmd } from "./support/fake-vmd"
import { baseEnv, cli, platformEnv, spawnCli, waitFor } from "./support/fixtures"
import { cloud, describeTree, KiB, root, sha, tree, useShards } from "./support/sharded"

setDefaultTimeout(30_000)
useShards()

const size = 64 * KiB

async function push(url = cloud.url) {
  cloud.options.partSize = size
  const env = platformEnv(url, { KYORA_VMS_PARTS_IN_FLIGHT: "2" })
  const created = await cli(["create"], { cwd: root, env })
  expect(created.code).toBe(0)
  const id = created.stdout.trim()
  const dir = await tree(1, 300 * KiB)
  return { id, dir, ...spawnCli(["push", id, dir, "--json"], { cwd: root, env }) }
}

test("equal parts except the last, retries resend identical bytes with backoff and assemble in order", async () => {
  const proxy = startCutProxy(cloud.url)
  const hashes: string[] = []
  const times: number[] = []
  cloud.options.respond = async (request, url) => {
    if (url.pathname.endsWith("/parts/3")) hashes.push(sha(await request.clone().arrayBuffer()))
    return null
  }
  cloud.options.part = async (n, attempt) => {
    if (n === 1) await waitFor(() => cloud.partPuts.length >= 2)
    if (n !== 3) return null
    times.push(Date.now())
    if (attempt === 1) return new Response("bad gateway", { status: 502 })
    if (attempt === 2) {
      proxy.cut()
      return new Response(null, { status: 503 })
    }
    return null
  }
  const { id, dir, done } = await push(proxy.url)
  const result = await done.finally(() => proxy.stop())
  expect(result.code).toBe(0)
  expect(cloud.maxPartsInFlight).toBe(2)
  expect(cloud.partPuts.filter((p) => p.n === 3).map((p) => p.bytes)).toEqual([size, size, size])
  expect(hashes).toHaveLength(3)
  expect(new Set(hashes).size).toBe(1)
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(490)
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(990)
  const { parts, sent } = JSON.parse(result.stdout)
  expect(parts).toBe(5)
  expect(cloud.multipart).toHaveLength(1)
  const last = sent - 4 * size
  expect(last).toBeGreaterThan(0)
  expect(last).toBeLessThan(size)
  expect(cloud.multipart[0]).toMatchObject({ status: "complete", parts: [size, size, size, size, last], bytes: sent })
  expect(cloud.partPuts.filter((p) => p.attempt === 1).map((p) => p.n).sort()).toEqual([1, 2, 3, 4, 5])
  expect(await describeTree(cloud.work(id))).toEqual(await describeTree(dir))
})

test.each([404, 500])("HTTP %i aborts after the allowed retries and reports the failed part", async (status) => {
  const times: number[] = []
  const message = status === 404 ? "no such upload" : "internal error"
  cloud.options.part = (n) => {
    if (n !== 2) return null
    times.push(Date.now())
    return Response.json({ error: status === 404 ? "not_found" : "internal", message }, { status })
  }
  const { id, done } = await push()
  const result = await done
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("upload part 2 to " + id + ": " + message)
  expect(times).toHaveLength(status === 404 ? 1 : 4)
  for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(500 * 2 ** (i - 1) - 10)
  expect(cloud.multipart.map((m) => m.status)).toEqual(["aborted"])
  expect(cloud.requests.some((r) => r.endsWith("/complete"))).toBe(false)
})

test("Ctrl-C stops both outstanding parts without retries", async () => {
  let release = () => {}
  const held = new Promise<null>((resolve) => (release = () => resolve(null)))
  cloud.options.part = () => held
  const running = await push()
  try {
    await waitFor(() => cloud.partPuts.length >= 2)
    running.proc.kill("SIGINT")
    expect((await running.done).code).toBe(130)
    expect(cloud.partPuts.map((p) => p.n).sort()).toEqual([1, 2])
    expect(cloud.multipart.map((m) => m.status)).toEqual(["aborted"])
  } finally {
    release()
  }
})

test("three shards share four upload slots and every file arrives intact", async () => {
  const env = platformEnv(cloud.url, { KYORA_VMS_PARTS_IN_FLIGHT: "4" })
  const created = await cli(["create"], { cwd: root, env })
  expect(created.code).toBe(0)
  const id = created.stdout.trim()
  const dir = await tree(12, 96 * KiB)
  cloud.options.partSize = size
  cloud.options.part = async () => {
    await waitFor(() => cloud.partPuts.length >= 4, 5000, "four parts in flight")
    return null
  }
  const result = await cli(["push", id, dir, "--shards", "3", "--json"], { env, cwd: root })
  expect(result.code).toBe(0)
  expect(cloud.maxPartsInFlight).toBe(4)
  expect(cloud.multipart).toHaveLength(3)
  for (const upload of cloud.multipart) {
    expect(upload.status).toBe("complete")
    expect(upload.parts).toHaveLength(Math.ceil(upload.bytes / size))
  }
  expect(await describeTree(cloud.work(id))).toEqual(await describeTree(dir))
})

test("an upload answered with something that is no JSON fails and is not sent again", async () => {
  cloud.options.complete = () => new Response("{")
  const { done, dir } = await push()
  expect((await done).code).toBe(125)
  expect(cloud.multipart).toHaveLength(1)
  expect(cloud.requests.filter((request) => request.endsWith("/complete"))).toHaveLength(1)

  let puts = 0
  const vmd = await startFakeVmd({
    intercept: async (route, request) => {
      if (!route.startsWith("PUT ")) return null
      puts++
      await request.arrayBuffer()
      return new Response("{")
    },
  })
  try {
    const env = baseEnv(vmd.url)
    const id = (await cli(["create"], { cwd: root, env })).stdout.trim()
    expect((await cli(["push", id, dir], { cwd: root, env })).code).toBe(125)
    expect(puts).toBe(1)
  } finally {
    await vmd.stop()
  }
})
