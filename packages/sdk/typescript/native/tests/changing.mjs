// changing.mjs <port> <ca> <port of a server with another certificate> <one with old ciphers> <one that hangs up>: another server answers after a while
import { connect, createServer } from "node:net"
import { Engine } from "./engine.mjs"

const [port, ca, other, old, gone] = process.argv.slice(2)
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

const health = ["request", { operation: "getHealth", path: {}, query: {} }]
const exec = ["exec", { sandbox: "sb", run: { body: { cmd: ["x"], key: "k", resumable: true }, key: "k", stdin: 0 }, reattachWindowMs: 500 }]

/** a call of a client whose first connections go to these servers */
async function call(engine, servers, [method, args] = health) {
  behind = servers
  connections = 0
  open.forEach((socket) => socket.destroy())
  // the client has seen that its connection is gone
  await new Promise((after) => setTimeout(after, 100))
  const answer = engine.call(method, args, { text: true })
  const said = await answer.then(([, status]) => status, ({ problem }) => (problem.reason?.kind === "fallback" ? "fallback" : problem.code))
  return `${said} ${connections}`
}
const client = (way) => new Engine(addon, { baseUrl: `https://127.0.0.1:${door.address().port}/${way}`, token: "a-token-for-tests", userAgent: "tests", timeoutMs: 10_000, builtInRoots: false, fallback: true, limits: { execStartMs: 300 }, retry: { maxAttempts: 3, baseDelayMs: 2, maxDelayMs: 5 } }, roots)
const sound = client("changing")
const said = [await call(sound, [port]), await call(sound, [other]), await call(sound, [port]), await call(client("breaking"), [port, other])]
said.push(await call(client("changing"), [old]), await call(client("changing"), [gone]))
// the first try is sent and gets no answer in the time a start has
const late = await call(client("silent"), [port, other], exec)
said.push(late.startsWith("fallback") ? late : "started once")
console.log(said.join())
process.exit(0)
