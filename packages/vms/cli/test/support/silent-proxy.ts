import { connect, createServer, type AddressInfo, type Socket } from "node:net"

/** a proxy whose open connections can go silent: they carry nothing more and stay open, unless the server closes them */
export async function startSilentProxy(target: string) {
  const { hostname, port } = new URL(target)
  const open = new Set<Socket>()
  const silent = new Set<Socket>()
  const server = createServer((client) => {
    const upstream = connect(Number(port), hostname)
    open.add(client)
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      from.on("data", (chunk) => void (silent.has(client) || to.write(chunk)))
      from.on("error", () => {})
      from.on("close", () => void to.end())
    }
    client.on("close", () => void open.delete(client))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    open: () => open.size,
    silence() {
      for (const socket of open) silent.add(socket)
      return open.size
    },
    stop() {
      for (const socket of open) socket.destroy()
      server.close()
    },
  }
}
