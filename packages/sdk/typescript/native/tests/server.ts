import { createServer, type Server, type Socket } from "node:net"

/** what a request is answered with: the answer's bytes one after the other, and what goes wrong between them */
export type Step = Uint8Array | string | { wait: number } | "stall" | "cut"

export interface Asked {
  method: string
  url: URL
  headers: Map<string, string>
  body: Uint8Array
  /** the body came to its end */
  whole: boolean
}

export interface Reply {
  status: number
  headers?: Record<string, string>
  /** a body whose length the server doesn't tell */
  steps?: Iterable<Step>
  body?: string
  /** the connection breaks before the answer */
  refuse?: boolean
  /** ms until the answer begins, or for ever */
  wait?: number
  /** the client was still there for all of the answer */
  sent?: () => void
}

/** answers a request: `early` before its body has come, or nothing to wait for the body */
export interface Handler {
  early?(asked: Asked): Reply | undefined
  answer(asked: Asked): Reply
}

/** a request of the SDK that went through the runtime's `fetch`: the addon never asks for more than one encoding */
export const isFetched = ({ headers }: Asked): boolean => (headers.get("user-agent") ?? "").startsWith("kyora-sdk") && (headers.get("accept-encoding") ?? "").includes(",")

const encoder = new TextEncoder()
const bytes = (step: Uint8Array | string) => (typeof step === "string" ? encoder.encode(step) : step)

/** an HTTP server on plain sockets, so that it can stall, cut and refuse at any byte */
export async function serve(handler: Handler): Promise<{ url: string; server: Server; close(): void }> {
  const sockets = new Set<Socket>()
  const server = createServer({ noDelay: true }, (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => {})
    connection(socket, handler).catch(() => socket.destroy())
  })
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
  const { port } = server.address() as { port: number }
  const close = () => {
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  return { url: `http://127.0.0.1:${port}`, server, close }
}

async function connection(socket: Socket, handler: Handler): Promise<void> {
  let held: Buffer = Buffer.alloc(0)
  let ended = false
  let wake = () => {}
  socket.on("data", (chunk: Buffer) => {
    held = held.length ? Buffer.concat([held, chunk]) : chunk
    wake()
  })
  const end = () => {
    ended = true
    wake()
  }
  socket.on("end", end)
  socket.on("close", end)
  const more = async () => {
    if (ended) return false
    await new Promise<void>((come) => (wake = come))
    return !ended || held.length > 0
  }
  const line = async () => {
    for (;;) {
      const at = held.indexOf("\r\n")
      if (at >= 0) {
        const text = held.subarray(0, at).toString("latin1")
        held = held.subarray(at + 2)
        return text
      }
      if (!(await more())) return undefined
    }
  }
  const take = async (size: number, into: Buffer[]) => {
    let left = size
    while (left > 0) {
      if (held.length === 0 && !(await more())) return false
      const part = held.subarray(0, left)
      held = held.subarray(part.length)
      left -= part.length
      into.push(part)
    }
    return true
  }
  for (;;) {
    const first = await line()
    if (first === undefined) return
    const [method = "", target = "/"] = first.split(" ")
    const headers = new Map<string, string>()
    for (;;) {
      const header = await line()
      if (header === undefined) return
      if (header === "") break
      const colon = header.indexOf(":")
      headers.set(header.slice(0, colon).toLowerCase(), header.slice(colon + 1).trim())
    }
    const asked: Asked = { method, url: new URL(target, "http://localhost"), headers, body: new Uint8Array(), whole: false }
    const early = handler.early?.(asked)
    if (early) {
      await reply(socket, early, method)
      // the client closes: on Windows it loses the answer when it still sends to a socket that is gone
      return void socket.end()
    }
    const parts: Buffer[] = []
    if (headers.get("transfer-encoding") === "chunked") {
      for (;;) {
        const size = parseInt((await line()) ?? "", 16)
        if (Number.isNaN(size)) break
        if (size > 0 && !(await take(size, parts))) break
        if ((await line()) === undefined) break
        if (size === 0) {
          asked.whole = true
          break
        }
      }
    } else asked.whole = await take(Number(headers.get("content-length") ?? 0), parts)
    asked.body = Buffer.concat(parts)
    const answer = handler.answer(asked)
    if (!asked.whole) return
    if (!(await reply(socket, answer, method))) return
    answer.sent?.()
  }
}

function drained(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      socket.off("drain", done).off("close", done)
      resolve()
    }
    socket.on("drain", done).on("close", done)
  })
}

/** false when the connection can't take another request */
async function reply(socket: Socket, { status, headers = {}, steps, body = "", refuse, wait }: Reply, method: string): Promise<boolean> {
  if (wait === Infinity) return await new Promise((gone) => socket.once("close", () => gone(false)))
  if (wait) await new Promise((after) => setTimeout(after, wait))
  if (refuse) return socket.destroy(), false
  const head = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
  const length = steps ? "transfer-encoding: chunked\r\n" : status === 204 ? "" : `content-length: ${encoder.encode(body).length}\r\n`
  socket.write(`HTTP/1.1 ${status} X\r\n${head.join("")}${length}\r\n${steps || method === "HEAD" ? "" : body}`)
  for (const step of steps ?? []) {
    if (socket.destroyed) return false
    if (step === "cut") return socket.destroySoon(), false
    if (step === "stall") return await new Promise((gone) => socket.once("close", () => gone(false)))
    if (typeof step === "object" && "wait" in step) await new Promise((after) => setTimeout(after, step.wait))
    else {
      const chunk = bytes(step)
      if (chunk.length === 0) continue
      socket.write(`${chunk.length.toString(16)}\r\n`)
      socket.write(chunk)
      if (!socket.write("\r\n")) await drained(socket)
    }
  }
  if (steps) socket.write("0\r\n\r\n")
  return !socket.destroyed
}
