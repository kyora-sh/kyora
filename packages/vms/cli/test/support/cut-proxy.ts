import type { Socket, TCPSocketListener } from "bun"

interface Side {
  peer: Socket<Side> | null
  onClose?: () => void
  /** everything meant for this socket is out of `pending` */
  onSent?: () => void
  /** bytes for this socket its kernel buffer had no room for yet */
  pending: Uint8Array[]
  /** what the client sent before the upstream connection was up */
  early: Uint8Array[]
}

export interface CutProxy {
  url: string
  /** connections accepted so far */
  connections: number
  /** drops every connection open right now, both ends at once: to the client, a reset network */
  cut(): number
  endReply(port: number, data: Uint8Array): void
  /** answers in place of the server and holds the end of the body back; resolves once the client reads the body, to what lets the rest go */
  holdBody(port: number, status: number, body: Uint8Array | string): Promise<() => void>
  stop(): void
}

/** writes what it can now and keeps the rest for the socket's drain, so nothing is dropped */
function send(socket: Socket<Side>, chunk: Uint8Array): void {
  if (socket.data.pending.length > 0) {
    socket.data.pending.push(chunk)
    return
  }
  const written = socket.write(chunk)
  if (written < chunk.length) socket.data.pending.push(chunk.subarray(Math.max(0, written)))
}

function drain(socket: Socket<Side>): void {
  while (socket.data.pending.length > 0) {
    const chunk = socket.data.pending[0]!
    const written = socket.write(chunk)
    if (written < chunk.length) {
      socket.data.pending[0] = chunk.subarray(Math.max(0, written))
      return
    }
    socket.data.pending.shift()
  }
  socket.data.onSent?.()
}

/**
 * A TCP proxy in front of a fake server that can cut every connection through it at
 * once, the way a network that goes away (or a restarting host behind a tunnel) does:
 * mid-request or mid-response, with no HTTP answer at all. With `holdFirst` the first
 * connection's answer stops after exactly `after` bytes until `until`.
 */
export function startCutProxy(target: string, holdFirst?: { after: number; until: Promise<void>; onClose: () => void }): CutProxy {
  const { hostname, port } = new URL(target)
  const open = new Set<Socket<Side>>()
  let listener: TCPSocketListener<Side>
  /** the client whose request came in on `port` of the server; it hears nothing more from there */
  const takeOver = (port: number) => {
    const upstream = [...open].find(socket => socket.localPort === port)
    const client = upstream?.data.peer
    if (!upstream || !client) throw new Error("no connection for this reply")
    upstream.data.peer = null
    return client
  }
  const proxy: CutProxy = {
    url: "",
    connections: 0,
    cut() {
      const sockets = [...open]
      for (const socket of sockets) {
        open.delete(socket)
        socket.terminate()
      }
      return sockets.length
    },
    endReply(port, data) {
      takeOver(port).end(data)
    },
    async holdBody(port, status, body) {
      const client = takeOver(port)
      const rest = Buffer.from(body)
      // more than the sockets buffer: once the blanks are out, the client has the headers and reads the body
      const blanks = Buffer.alloc(32 * 1024 ** 2, " ")
      const head = `HTTP/1.1 ${status} Held\r\ncontent-type: application/json\r\ncontent-length: ${blanks.length + rest.length}\r\nconnection: close\r\n\r\n`
      const sent = Promise.withResolvers<void>()
      client.data.onSent = sent.resolve
      send(client, Buffer.concat([Buffer.from(head), blanks]))
      if (client.data.pending.length === 0) sent.resolve()
      await sent.promise
      return () => void client.end(rest)
    },
    stop() {
      proxy.cut()
      listener.stop(true)
    },
  }
  listener = Bun.listen<Side>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        proxy.connections++
        const hold = proxy.connections === 1 ? holdFirst : undefined
        let received = 0
        let held: Uint8Array[] | null = null
        client.data = { peer: null, pending: [], early: [], onClose: hold?.onClose }
        open.add(client)
        void Bun.connect<Side>({
          hostname,
          port: Number(port),
          socket: {
            open(upstream) {
              upstream.data = { peer: client, pending: [], early: [] }
              open.add(upstream)
              client.data.peer = upstream
              for (const chunk of client.data.early) send(upstream, chunk)
              client.data.early = []
            },
            data: (upstream, chunk) => {
              if (held) return void held.push(new Uint8Array(chunk))
              const room = hold && received < hold.after ? hold.after - received : Infinity
              received += chunk.length
              if (upstream.data.peer) send(upstream.data.peer, new Uint8Array(chunk.subarray(0, room)))
              if (hold && chunk.length >= room) {
                held = [new Uint8Array(chunk.subarray(room))]
                upstream.pause()
                void hold.until.then(() => {
                  const late = held!
                  held = null
                  if (!open.has(upstream)) return
                  for (const part of late) if (upstream.data.peer && part.length > 0) send(upstream.data.peer, part)
                  upstream.resume()
                })
              }
            },
            drain,
            close(upstream) {
              open.delete(upstream)
              upstream.data.peer?.end()
            },
            error(upstream) {
              open.delete(upstream)
              upstream.data.peer?.terminate()
            },
          },
        }).catch(() => client.terminate())
      },
      data(client, chunk) {
        if (client.data.peer) send(client.data.peer, new Uint8Array(chunk))
        else client.data.early.push(new Uint8Array(chunk))
      },
      drain,
      close(client) {
        open.delete(client)
        if (client.data.onClose) {
          client.data.onClose()
          client.data.peer?.terminate()
        } else client.data.peer?.end()
      },
      error(client) {
        open.delete(client)
        client.data.peer?.terminate()
      },
    },
  })
  proxy.url = `http://127.0.0.1:${listener.port}`
  return proxy
}
