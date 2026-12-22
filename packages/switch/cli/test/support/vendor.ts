import { createServer, type AddressInfo } from "node:net"

export interface Seen {
  method: string
  path: string
  headers: Record<string, string>
  body: string
}

export type Answer = (seen: Seen) => Response | Promise<Response>

export interface Vendor {
  url: string
  seen: Seen[]
  answer: Answer
  stop(): void
}

/** a loopback stand-in for vendor endpoints that records every request; `answer` can be replaced between runs */
export function startVendor(answer: Answer = () => Response.json({})): Vendor {
  const vendor: Vendor = { url: "", seen: [], answer, stop: () => void server.stop(true) }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url)
      const seen = { method: request.method, path: `${url.pathname}${url.search}`, headers: Object.fromEntries(request.headers), body: await request.text() }
      vendor.seen.push(seen)
      return vendor.answer(seen)
    },
  })
  vendor.url = `http://127.0.0.1:${server.port}`
  return vendor
}

/** a proxy that notes where each connection wants to go and lets none through */
export async function startProxy(): Promise<{ url: string; wanted: string[]; stop(): void }> {
  const wanted: string[] = []
  const server = createServer((socket) => {
    socket.on("error", () => {})
    socket.once("data", (data) => {
      wanted.push(data.toString().split(" HTTP/")[0]!)
      socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, wanted, stop: () => void server.close() }
}
