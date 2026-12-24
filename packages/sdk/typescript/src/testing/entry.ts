import { afterEach, expect, mock } from "bun:test"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import * as client from "../client.js"
import type { Handler, Recorded } from "./fake.js"

const addon = process.env.KYORA_TEST_NATIVE
if (addon) {
  if (typeof require(addon).Bridge !== "function") throw new Error(`no addon in ${addon}`)
  await mock.module("../addon.js", () => ({ load: () => require(addon) }))
}

/** the classes the tests run on: with KYORA_TEST_NATIVE, the path of the addon, those that use it */
export const entry: { native: boolean; Kyora: typeof client.Kyora } = { native: Boolean(addon), Kyora: addon ? (await import("../native.js")).Kyora : client.Kyora }

/** requests that came from the runtime's own `fetch` although the addon could have sent them */
const strays: string[] = []
/** for every file, because this one is preloaded. A test that puts something in front of `fetch` would leave all later ones with it */
if (addon) afterEach(() => {
  delete (globalThis as { [key: symbol]: unknown })[Symbol.for("kyora.front")]
  expect(strays.splice(0)).toEqual([])
})

/** a server that answers from `handler`; what it throws, or what breaks off its answer, breaks the connection */
export function serve(handler: Handler, requests: Recorded[]): string {
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const gone = new AbortController()
    const chunks: Buffer[] = []
    try {
      for await (const chunk of request) chunks.push(chunk)
    } catch {
      // the client has gone away in the middle of its body
      return
    }
    const body = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : null
    let json: unknown
    try {
      json = body ? JSON.parse(new TextDecoder().decode(body)) : undefined
    } catch {
      json = undefined
    }
    const recorded: Recorded = { method: request.method!, url: new URL(request.url!, "https://kyora.test"), headers: new Headers(request.headers as Record<string, string>), body, json, signal: gone.signal }
    // the addon never asks for more than one encoding. `call()` answers a HEAD with the Response of `fetch`
    if (recorded.method !== "HEAD" && recorded.headers.get("accept-encoding")?.includes(",")) strays.push(`${recorded.method} ${recorded.url.pathname}`)
    requests.push(recorded)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let broken = false
    response.on("close", () => {
      if (response.writableFinished || broken) return
      gone.abort()
      reader?.cancel().catch(() => {})
    })
    try {
      const given = await handler(recorded, requests.length - 1)
      reader = given.body?.getReader()
      response.writeHead(given.status, Object.fromEntries(given.headers))
      response.flushHeaders()
      for (let read = await reader?.read(); read && !read.done; read = await reader!.read()) response.write(read.value)
      response.end()
    } catch {
      broken = true
      request.socket.destroy()
    }
  }
  const server = createServer((request, response) => void answer(request, response))
  // Bun's server waits with the global setTimeout, which some tests replace
  server.keepAliveTimeout = 0
  server.listen(0, "127.0.0.1").unref()
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** waits for what a call leaves to go on behind it */
export async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(2)
}
