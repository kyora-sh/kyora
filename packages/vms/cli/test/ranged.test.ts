import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { open } from "node:fs/promises"
import { join } from "node:path"
import { block } from "./support/archive"
import { startCutProxy } from "./support/cut-proxy"
import { paced } from "./support/fake-vmd"
import { cli, platformEnv, spawnCli, waitFor } from "./support/fixtures"
import { cloud, MiB, root, sha, useShards } from "./support/sharded"

setDefaultTimeout(30_000)
useShards()

const window = 16 * MiB
const archiveSize = (length: number) => Math.ceil(length / 512) * 512 + 1536

interface RangeGet {
  start: number
  end: number
  time: number
  cancelled?: number
  finished?: number
}

async function pull(mode: "ordered" | "retry" | "200" | "404" | "500" | "long" | "abort" | "broken") {
  const last = mode === "ordered" ? 7 : 4
  const length = last * window + 123
  const total = archiveSize(length)
  const env = platformEnv(cloud.url, { KYORA_VMS_REATTACH_BASE_MS: "10", KYORA_VMS_REATTACH_WINDOW_MS: "500" })
  const created = await cli(["create"], { env, cwd: root })
  expect(created.code).toBe(0)
  const id = created.stdout.trim()
  const to = join(root, "pulled")
  const location = "/v1/sandboxes/" + id + "/downloads/archive"
  const tar = join(root, "source.tar")
  const first = join(root, "first.tar")
  for (const path of [tar, first]) {
    const file = await open(path, "w")
    try {
      await file.truncate(total)
      const broken = mode === "broken"
      await file.write(block({ name: "out", size: broken ? 512 : length, mtime: 0, mode: 0o644, type: "file" }))
      for (let i = 0; i <= last; i++) {
        const poison = path === first && i > 0 && mode !== "200" && mode !== "404"
        await file.write(Buffer.from([poison ? 255 : i + 1]), 0, 1, i * window + 512)
      }
      if (broken) await file.write(Buffer.alloc(512, 97), 0, 512, 1024)
    } finally {
      await file.close()
    }
  }
  const gets: RangeGet[] = []
  let firstCancelled = 0
  let stopAt = 0
  let most = 0
  let whole = 0
  cloud.options.respond = async (request, url) => {
    if (url.pathname.endsWith("/files")) {
      if (++whole > 1) return Response.json({ error: "not_found", message: "no second archive" }, { status: 404 })
      return new Response(Bun.file(first), { headers: { "content-type": "application/x-tar", "accept-ranges": "bytes", "content-location": location } })
    }
    if (url.pathname !== location) return null
    const [start, end] = request.headers.get("range")!.slice(6).split("-").map(Number) as [number, number]
    const get: RangeGet = { start, end, time: Date.now() }
    gets.push(get)
    request.signal.addEventListener("abort", () => { get.cancelled = Date.now() }, { once: true })
    const headers = { "content-range": "bytes " + start + "-" + end + "/" + total }
    if (mode === "abort" || mode === "broken" || (mode === "404" && start !== 2 * window)) {
      return new Promise<Response>(resolve => request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), { once: true }))
    }
    if (mode === "200") return new Response("wrong object", { status: 200 })
    if (mode === "404") {
      await waitFor(() => gets.length >= 3)
      stopAt = Date.now()
      return Response.json({ error: "not_found", message: "no such download" }, { status: 404 })
    }
    if (mode === "ordered") {
      let contiguous = 0
      while (gets.some(g => g.start === (contiguous + 1) * window && g.finished)) contiguous++
      most = Math.max(most, gets.length - contiguous + (firstCancelled ? 0 : 1))
      const file = Bun.file(tar).slice(start, end + 1)
      const slow = start === window || start === 2 * window || start === 4 * window
      if (slow) await waitFor(() => gets.some(g => g.start === start + 3 * window))
      const body = slow ? paced(file.stream(), 64 * MiB) : file.stream()
      return new Response(body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        flush() { get.finished = Date.now() },
      })), { status: 206, headers })
    }
    if (mode === "retry" && start === 2 * window) {
      const attempt = gets.filter((g) => g.start === start).length
      if (attempt === 1) return new Response("bad gateway", { status: 502 })
      if (attempt === 2) return new Response(new Uint8Array(100), { status: 206, headers })
    }
    if (start === 4 * window) {
      if (mode === "500") return Response.json({ error: "internal", message: "internal error" }, { status: 500 })
      if (mode === "long") return new Response(new Uint8Array(end - start + 2), { status: 206, headers })
    }
    return new Response(Bun.file(tar).slice(start, end + 1), { status: 206, headers })
  }
  const resume = Promise.withResolvers<void>()
  const after = mode === "broken" || mode === "abort" ? 1024 : window + 1024
  const proxy = mode === "ordered" || mode === "abort" || mode === "broken" || mode === "404"
    ? startCutProxy(cloud.url, { after, until: resume.promise, onClose: () => { firstCancelled = Date.now() } }) : null
  if (proxy) env.KYORA_VMS_URL = proxy.url
  const running = spawnCli(["pull", id, "out", "--to", to, "--json"], { env, cwd: root })
  try {
    if (mode === "abort" || mode === "broken") {
      await waitFor(() => gets.length >= 3)
      stopAt = Date.now()
      if (mode === "abort") running.proc.kill("SIGINT")
      else resume.resolve()
    }
    if (mode === "abort" || mode === "broken" || mode === "404") {
      if (mode === "404") await waitFor(() => stopAt)
      const held = gets.filter(g => mode !== "404" || g.start !== 2 * window)
      expect(held).toHaveLength(mode === "404" ? 2 : 3)
      // after a 404 they go once the first window is unpacked, for which a slow disk takes its time
      const limit = mode === "404" ? 10_000 : 2000
      await waitFor(() => held.every(g => g.cancelled), limit, "outstanding ranges to be cancelled")
      for (const get of held) {
        expect(get.cancelled!).toBeGreaterThanOrEqual(stopAt)
        expect(get.cancelled! - stopAt).toBeLessThan(limit)
      }
      const took = Math.max(...held.map(g => g.cancelled!)) - stopAt
      if (took > 2000) console.log(`the outstanding ranges were cancelled late, after ${took} ms`)
      if (mode === "404") resume.resolve()
    }
    if (mode === "ordered" || mode === "abort" || mode === "broken") {
      await waitFor(() => firstCancelled, mode === "ordered" ? 10_000 : 2000, "the first response to be cancelled")
      if (stopAt) {
        expect(firstCancelled).toBeGreaterThanOrEqual(stopAt)
        expect(firstCancelled - stopAt).toBeLessThan(2000)
      }
    }
    const result = await running.done
    return { ...result, gets, whole, most, total, output: Bun.file(join(to, "out")), expected: Bun.file(tar).slice(512, 512 + length) }
  } finally {
    proxy?.stop()
    resume.resolve()
    if (running.proc.exitCode === null) running.proc.kill("SIGKILL")
  }
}

for (const mode of ["ordered", "retry", "200", "404"] as const) test("ordered extraction with one initial GET, range handling " + mode, async () => {
  const result = await pull(mode)
  const { total } = result
  expect(result.code).toBe(0)
  expect(result.whole).toBe(1)
  expect(sha(await result.output.arrayBuffer())).toBe(sha(await result.expected.arrayBuffer()))
  expect(JSON.parse(result.stdout).downloads[0]).toMatchObject({ ranged: true, bytes: total })
  const { gets } = result
  expect(gets.length).toBeGreaterThan(0)
  if (mode === "404" || mode === "200") {
    expect(gets.length).toBeLessThanOrEqual(3)
    if (mode === "404") expect(gets.filter((g) => g.start === 2 * window)).toHaveLength(1)
    return
  }
  const ranges = gets.map((g) => [g.start, g.end]).sort(([a], [b]) => a! - b!)
  const indices = mode === "retry" ? [1, 2, 2, 2, 3, 4] : [1, 2, 3, 4, 5, 6, 7]
  expect(ranges).toEqual(indices.map((i) => [i * window, Math.min(total, (i + 1) * window) - 1]))
  if (mode === "ordered") expect(result.most).toBe(4)
  if (mode === "retry") {
    const times = gets.filter((g) => g.start === 2 * window).map((g) => g.time)
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(490)
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(990)
  }
})

test("a download is counted to its last byte, however late the padding of its archive comes", async () => {
  const env = platformEnv(cloud.url)
  const created = await cli(["create"], { env, cwd: root })
  expect(created.code).toBe(0)
  const to = join(root, "pulled")
  const out = Bun.file(join(to, "out"))
  const archive = Buffer.concat([block({ name: "out", size: 512, mtime: 0, mode: 0o644, type: "file" }), Buffer.alloc(512, 97), Buffer.alloc(1024)])
  cloud.options.respond = (_, url) => {
    if (!url.pathname.endsWith("/files")) return null
    let part = 0
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (part++ === 0) return controller.enqueue(archive.subarray(0, -512))
        await waitFor(() => existsSync(join(to, "out")))
        controller.enqueue(archive.subarray(-512))
        controller.close()
      },
    }), { headers: { "content-type": "application/x-tar" } })
  }
  const result = await spawnCli(["pull", created.stdout.trim(), "out", "--to", to, "--json"], { env, cwd: root }).done
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(await out.text()).toBe("a".repeat(512))
  expect(JSON.parse(result.stdout).downloads[0]).toMatchObject({ bytes: archive.length })
})

for (const mode of ["500", "long"] as const) test("a bad range after takeover fails the download, " + mode, async () => {
  const result = await pull(mode)
  expect(result.code).toBe(125)
  expect(result.stderr + result.stdout).toContain(mode === "500" ? "internal error" : "more bytes came than were asked for")
  expect(result.gets.filter((g) => g.start === 4 * window)).toHaveLength(mode === "500" ? 4 : 1)
  expect(await result.output.exists()).toBe(false)
})

for (const mode of ["abort", "broken"] as const) test("stops without waiting for any of the three outstanding windows, " + mode, async () => {
  const result = await pull(mode)
  if (mode === "abort") expect(result.code).toBe(130)
  else {
    expect(result.code).toBe(125)
    expect(result.stdout + result.stderr).toContain("not a tar archive")
  }
  expect(result.gets.map((g) => g.start).sort((a, b) => a - b)).toEqual([window, 2 * window, 3 * window])
  expect(result.whole).toBe(1)
})

test("a first response that ends before its announced length fails without leaving a short file", async () => {
  const length = 4 * window + 123
  const total = archiveSize(length)
  const id = "sb_0000000000000001"
  const location = "/v1/sandboxes/" + id + "/downloads/archive"
  const started = Promise.withResolvers<void>()
  let whole = 0
  const server = Bun.listen<string>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) { socket.data = "" },
      data(socket, chunk) {
        socket.data += new TextDecoder().decode(chunk)
        if (!socket.data.includes("\r\n\r\n")) return
        if (socket.data.startsWith("GET " + location)) {
          started.resolve()
          return
        }
        if (++whole > 1) {
          socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
          return
        }
        socket.write("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/x-tar\r\nAccept-Ranges: bytes\r\nContent-Location: " + location + "\r\nContent-Length: " + total + "\r\n\r\n")
        socket.write(block({ name: "out", size: length, mode: 0o644, mtime: 0, type: "file" }))
        socket.write(new Uint8Array(4096))
        void started.promise.then(() => socket.end())
      },
      error(socket) { socket.terminate() },
    },
  })
  const to = join(root, "pulled")
  const env = platformEnv("http://127.0.0.1:" + server.port, { KYORA_VMS_REATTACH_BASE_MS: "10", KYORA_VMS_REATTACH_WINDOW_MS: "500" })
  const running = spawnCli(["pull", id, "out", "--to", to, "--json"], { env, cwd: root })
  try {
    await waitFor(() => whole >= 2, 5000, "a retry of the truncated response")
    const result = await running.done
    expect(result.code).toBe(125)
    expect(result.stderr).toContain("broke off")
    expect(await Bun.file(join(to, "out")).exists()).toBe(false)
  } finally {
    server.stop(true)
    if (running.proc.exitCode === null) running.proc.kill()
  }
})
