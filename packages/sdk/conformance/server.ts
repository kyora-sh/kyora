import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import { compare, stdoutFrames, type Reply, type Step } from "./contract.js"

async function answer(res: ServerResponse, reply: Reply) {
  if (reply.delayMs) await Bun.sleep(reply.delayMs)
  const headers = new Headers(reply.headers)
  if ("json" in reply && !headers.has("content-type")) headers.set("content-type", "application/json")
  res.writeHead(reply.status, Object.fromEntries(headers))
  const chunks = reply.chunks ?? ["json" in reply ? JSON.stringify(reply.json) : Buffer.from(reply.base64 ?? "", "base64")]
  for (const [i, chunk] of chunks.entries()) {
    if (i && reply.chunkDelayMs) await Bun.sleep(reply.chunkDelayMs)
    if (res.destroyed) return
    if (typeof chunk === "object" && "stdoutBytes" in chunk) {
      for (const data of stdoutFrames(chunk.stdoutBytes)) res.write(JSON.stringify({ type: "stdout", data }) + "\n")
    } else if (chunk.length) res.write(chunk)
  }
  if (reply.break) {
    await Bun.sleep(30)
    res.destroy()
  } else if (reply.stall) {
    res.flushHeaders()
  } else {
    res.end()
  }
}

export function checkTarHeaders(body: Buffer, files: Record<string, string>) {
  const expected = new Map<string, string>()
  for (const name of Object.keys(files)) {
    const parts = name.split("/")
    for (let i = 1; i < parts.length; i++) expected.set(parts.slice(0, i).join("/"), "5")
    expected.set(name, "0")
  }
  for (let offset = 0; offset + 512 <= body.length && body[offset];) {
    const field = (start: number, width: number) => body.toString("utf8", offset + start, offset + start + width).split("\0")[0]!
    const octal = (start: number, width = 8) => parseInt(field(start, width), 8)
    const type = field(156, 1) || "0"
    const size = octal(124, 12)
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid tar size")
    if (type !== "x" && type !== "g") {
      const name = field(0, 100).replace(/\/$/, "")
      compare(`tar ${name} type`, expected.get(name), type)
      compare(`tar ${name} mode`, type === "5" ? 0o755 : 0o644, octal(100))
      compare(`tar ${name} uid`, 1000, octal(108))
      compare(`tar ${name} gid`, 1000, octal(116))
      expected.delete(name)
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  compare("missing tar entries", [], [...expected.keys()])
}

async function check(req: IncomingMessage, step: Step, keys: Map<string, string>) {
  const url = new URL(req.url!, "http://127.0.0.1")
  compare("method", step.method, req.method)
  const segments = (path: string) => path.split("/").map(decodeURIComponent)
  compare("path", segments(step.path), segments(url.pathname))
  const expected = new URLSearchParams()
  for (const [key, values] of Object.entries(step.query ?? {})) {
    for (const value of [values].flat()) expected.append(key, value)
  }
  expected.sort()
  url.searchParams.sort()
  compare("query", [...expected], [...url.searchParams])
  const headers = new Headers(step.headers)
  for (const [name, value] of headers) {
    const actual = req.headers[name]
    if (value.startsWith("$key:")) {
      if (typeof actual !== "string" || !actual.trim()) throw new Error(`${name}: expected nonempty key, got ${actual}`)
      if (!/^sdk-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(actual)) {
        throw new Error(`${name}: expected sdk-UUID, got ${actual}`)
      }
      if (!keys.has(value)) {
        if ([...keys.values()].includes(actual)) throw new Error(`${name}: expected fresh key, got ${actual}`)
        keys.set(value, actual)
      }
      compare(name, keys.get(value), actual)
    } else compare(name, value, actual)
  }
  for (const name of ["authorization", "idempotency-key"]) {
    if (!headers.has(name)) compare(name, undefined, req.headers[name])
  }
  if (step.size !== undefined) {
    const hash = new Bun.CryptoHasher("sha256")
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      hash.update(chunk)
    }
    compare("body size", step.size, size)
    compare("body sha256", step.sha256, hash.digest("hex"))
    return
  }
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  if ("json" in step) {
    compare("content type", "application/json", req.headers["content-type"]?.split(";")[0])
    compare("body", step.json, JSON.parse(body.toString()))
  } else if (step.tar) {
    checkTarHeaders(body, step.tar)
    const files = await new Bun.Archive(body).files()
    const actual: Record<string, string> = {}
    for (const [name, file] of files) actual[name] = await file.text()
    compare("tar", step.tar, actual)
  } else compare("body (base64)", step.base64 ?? "", body.toString("base64"))
}

export async function fakeServer(steps: Step[], keys: Map<string, string>) {
  let index = 0
  let last = performance.now()
  let failure: Error | undefined
  const server = createServer(async (req, res) => {
    const number = ++index
    const step = steps[number - 1]
    const elapsed = performance.now() - last
    try {
      if (!step) throw new Error(`expected no further request, got ${req.method} ${req.url}`)
      if (step.minDelayMs && elapsed < step.minDelayMs) {
        throw new Error(`expected delay >= ${step.minDelayMs} ms, got ${elapsed.toFixed(1)} ms`)
      }
      await check(req, step, keys)
      last = performance.now()
      await answer(res, step.reply)
    } catch (error) {
      failure ??= new Error(`request ${number}: ${error}`)
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("expected TCP server")
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    verify() {
      if (failure) throw failure
      const next = steps[index]
      if (next) throw new Error(`request ${index + 1}: expected ${next.method} ${next.path}, got no request`)
    },
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}
