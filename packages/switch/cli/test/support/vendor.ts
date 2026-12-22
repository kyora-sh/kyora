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
