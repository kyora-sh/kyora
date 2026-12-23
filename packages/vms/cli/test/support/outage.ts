import type { Server } from "bun"

export type RouteHandler = (route: string, request: Request, send: () => Promise<Response>, clientPort: number) => Response | Promise<Response>

// keep one accepted connection bound across outages so ephemeral port allocation skips this port
export async function outageProxy(target: string, handle: RouteHandler) {
  const bound = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let port = 0
  let listener: Server<unknown> | undefined
  const open = () => {
    if (listener) return
    listener = Bun.serve({
      hostname: "127.0.0.1",
      port,
      idleTimeout: 0,
      async fetch(request, server) {
        const { pathname, search } = new URL(request.url)
        if (pathname === "/reserve") {
          bound.resolve()
          await release.promise
          return new Response(null, { headers: { connection: "close" } })
        }
        const send = async () => {
          const headers = new Headers(request.headers)
          for (const name of ["host", "content-length", "transfer-encoding", "connection"]) headers.delete(name)
          const body = request.method === "GET" || request.method === "HEAD" || !request.body ? undefined : await request.arrayBuffer()
          return fetch(target + pathname + search, { method: request.method, headers, body, redirect: "manual" })
        }
        const reply = await handle(`${request.method} ${pathname}`, request, send, server.requestIP(request)?.port ?? 0)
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
  const url = `http://127.0.0.1:${port}`
  const reservation = fetch(url + "/reserve", { keepalive: false })
  try {
    await Promise.race([bound.promise, reservation])
  } catch (error) {
    await listener?.stop(true)
    throw error
  }
  const stop = async () => {
    release.resolve()
    await reservation.finally(() => listener?.stop(true))
  }
  return { url, offline, open, stop }
}
