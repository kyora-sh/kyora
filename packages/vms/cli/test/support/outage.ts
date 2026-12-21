import type { Server } from "bun"

export type RouteHandler = (route: string, request: Request, send: () => Promise<Response>) => Response | Promise<Response>

// close each connection so taking the listener down refuses the next request, even on a warm client
export function outageProxy(target: string, handle: RouteHandler) {
  let port = 0
  let listener: Server<unknown> | undefined
  const open = () => {
    if (listener) return
    listener = Bun.serve({
      hostname: "127.0.0.1",
      port,
      idleTimeout: 0,
      async fetch(request) {
        const { pathname, search } = new URL(request.url)
        const send = async () => {
          const headers = new Headers(request.headers)
          for (const name of ["host", "content-length", "transfer-encoding", "connection"]) headers.delete(name)
          const body = request.method === "GET" || request.method === "HEAD" || !request.body ? undefined : await request.arrayBuffer()
          return fetch(target + pathname + search, { method: request.method, headers, body, redirect: "manual" })
        }
        const reply = await handle(`${request.method} ${pathname}`, request, send)
        const headers = new Headers(reply.headers)
        headers.delete("transfer-encoding")
        headers.set("connection", "close")
        return new Response(reply.body, { status: reply.status, headers })
      },
    })
    port = listener.port!
  }
  const offline = () => {
    void listener?.stop(false)
    listener = undefined
  }
  open()
  return { url: `http://127.0.0.1:${port}`, offline, open, stop: () => listener?.stop(true) }
}
