// changing.mjs <port> <other port> <ca>: another server answers after a while, with a certificate that the crate doesn't trust
import { connect, createServer } from "node:net"
import { Engine } from "./engine.mjs"

const [port, other, ca] = process.argv.slice(2)
const addon = process.getBuiltinModule("node:module").createRequire(import.meta.url)(`@kyora-sh/sdk-${process.platform}-${process.arch}`)
const roots = process.getBuiltinModule("node:fs").readFileSync(ca)
const open = new Set()
/** the server behind each of the next connections, the last one for all that follow */
let behind = []
let connections = 0
const door = createServer((socket) => {
  connections++
  const inner = connect(Number(behind.length > 1 ? behind.shift() : behind[0]), "127.0.0.1")
  for (const [one, two] of [[socket, inner], [inner, socket]]) {
    open.add(one)
    one.on("error", () => two.destroy()).on("close", () => (open.delete(one), two.destroy()))
    one.pipe(two)
  }
})
await new Promise((ready) => door.listen(0, "127.0.0.1", ready))

/** a call of a client whose first connections go to these servers */
async function call(engine, ...servers) {
  behind = servers
  connections = 0
  open.forEach((socket) => socket.destroy())
  // the client has seen that its connection is gone
  await new Promise((after) => setTimeout(after, 100))
  const answer = engine.call("request", { operation: "getHealth", path: {}, query: {} }, { text: true })
  const said = await answer.then(([, status]) => status, ({ problem }) => (problem.reason?.kind === "untrusted" ? "untrusted" : problem.code))
  return `${said} ${connections}`
}
const client = (way) => new Engine(addon, { baseUrl: `https://127.0.0.1:${door.address().port}/${way}`, token: "a-token-for-tests", userAgent: "tests", timeoutMs: 10_000, builtInRoots: false, tellUntrusted: true, retry: { maxAttempts: 3, baseDelayMs: 2, maxDelayMs: 5 } }, roots)
const sound = client("changing")
console.log([await call(sound, port), await call(sound, other), await call(sound, port), await call(client("breaking"), port, other)].join())
process.exit(0)
