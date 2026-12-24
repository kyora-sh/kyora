import { mkdir } from "node:fs/promises"
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createHttps } from "node:https"
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net"
import { join } from "node:path"

/** an authority of our own in `ca.crt`, and a server's key and certificate by it */
export async function certificates(folder: string): Promise<{ ca: string; key: string; cert: string }> {
  const at = (name: string) => join(folder, "tls", name)
  await mkdir(at("."), { recursive: true })
  await Bun.write(at("names"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\n")
  const openssl = (...args: string[]) => {
    const { exitCode, stderr } = Bun.spawnSync(["openssl", ...args], { stderr: "pipe" })
    if (exitCode !== 0) throw new Error(`openssl ${args[0]}: ${stderr}`)
  }
  const fresh = (name: string) => ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", at(`${name}.key`)]
  openssl("req", "-x509", ...fresh("ca"), "-out", at("ca.crt"), "-days", "2", "-subj", "/CN=Tests", "-addext", "keyUsage=critical,keyCertSign")
  openssl("req", ...fresh("server"), "-out", at("server.csr"), "-subj", "/CN=localhost")
  openssl("x509", "-req", "-in", at("server.csr"), "-CA", at("ca.crt"), "-CAkey", at("ca.key"), "-set_serial", "7", "-days", "2", "-extfile", at("names"), "-out", at("server.crt"))
  return { ca: at("ca.crt"), key: await Bun.file(at("server.key")).text(), cert: await Bun.file(at("server.crt")).text() }
}

const listening = async (server: Server) => {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
  return (server.address() as AddressInfo).port
}

type Answer = (request: IncomingMessage, response: ServerResponse) => void

export async function serving(answer: Answer, tls?: { key: string; cert: string; ciphers?: string; maxVersion?: "TLSv1.2" }) {
  const server = tls ? createHttps({ key: tls.key, cert: tls.cert, ciphers: tls.ciphers, maxVersion: tls.maxVersion }, answer) : createHttp(answer)
  return { port: await listening(server), secure: tls !== undefined, close: () => void server.close() }
}

/** a door of its own to a server, which counts who comes; each waits `delay` ms before it goes on */
export async function door({ port, secure }: { port: number; secure: boolean }, delay = 0) {
  const sockets = new Set<Socket>()
  const counted = { connections: 0 }
  const gate = createServer((socket) => {
    counted.connections++
    const inner = connect(port, "127.0.0.1")
    for (const [one, other] of [[socket, inner], [inner, socket]] as const) {
      sockets.add(one)
      one.on("error", () => other.destroy()).on("close", () => (sockets.delete(one), other.destroy()))
    }
    inner.pipe(socket)
    if (delay) setTimeout(() => socket.pipe(inner), delay)
    else socket.pipe(inner)
  })
  const at = await listening(gate)
  const close = () => {
    for (const one of sockets) one.destroy()
    gate.close()
  }
  return { counted, close, url: (host = "127.0.0.1") => `${secure ? "https" : "http"}://${host}:${at}` }
}

/** a proxy that answers everything itself */
export async function proxy() {
  const sockets = new Set<Socket>()
  const body = '{"from":"a proxy"}'
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {}).on("close", () => sockets.delete(socket)).on("data", (head) => {
      const line = head.toString("latin1")
      socket.write(line.startsWith("CONNECT") ? "HTTP/1.1 200 OK\r\n\r\n" : `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`)
    })
  })
  const port = await listening(server)
  const close = () => {
    for (const one of sockets) one.destroy()
    server.close()
  }
  return { url: `http://127.0.0.1:${port}`, close }
}
