import { expect, test } from "bun:test"
import { startCutProxy, type CutProxy } from "./support/cut-proxy"
import type { FakeVmd } from "./support/fake-vmd"
import { outageProxy } from "./support/outage"
import { useScenarios } from "./support/scenario"

const MiB = 1024 ** 2
const scenario = useScenarios()

/** a create at the head of the line; its sandbox runs before `deliver` decides what of the answer gets through */
async function queued(deliver: (answer: Response, port: number, cut: CutProxy) => Response | Promise<Response>) {
  const { server, env, spawn } = await scenario({ queueAhead: 0 })
  const proxy = await outageProxy(server.url, async (route, _, send, port) => {
    const answer = await send()
    return route.startsWith("GET /v1/queue/") ? deliver(answer, port, cut) : answer
  })
  const cut = startCutProxy(proxy.url)
  env.KYORA_VMS_URL = cut.url
  const create = spawn("create", "--wait", "60")
  const done = create.done.finally(() => {
    cut.stop()
    return proxy.stop()
  })
  return { server, done, interrupt: () => create.proc.kill("SIGINT") }
}

const deletes = (server: FakeVmd) => server.requests.filter((request) => request.startsWith("DELETE "))
const cancels = (server: FakeVmd) => [...server.tickets.keys()].map((ticket) => `DELETE /v1/queue/${ticket}`)

/** the answer up to the middle of its body, and the rest once `rest` lets it go */
async function halves(answer: Response, rest: Promise<void>, sent: () => void) {
  const body = await answer.bytes()
  const stream = new ReadableStream<Uint8Array>({
    async start(out) {
      out.enqueue(body.subarray(0, body.length / 2))
      sent()
      await rest
      out.enqueue(body.subarray(body.length / 2))
      out.close()
    },
  })
  return new Response(stream, { status: answer.status, headers: { "content-type": "application/json" } })
}

test("a create that got its answer keeps the sandbox: its ticket is not cancelled", async () => {
  const { server, done } = await queued((answer) => answer)
  const result = await done
  expect(result.code).toBe(0)
  expect([...server.sandboxes.keys()]).toEqual([result.stdout.trim()])
  expect(deletes(server)).toEqual([])
})

const head = (length: number) => Buffer.from(`HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ncontent-length: ${length}\r\nconnection: close\r\n\r\n`)

for (const where of ["before its headers", "in the middle of its body"]) {
  test(`Ctrl-C while the answer is held ${where} cancels the ticket, and its sandbox is gone`, async () => {
    const held = Promise.withResolvers<void>()
    const rest = Promise.withResolvers<void>()
    const { server, done, interrupt } = await queued(async (answer, port, cut) => {
      // more than sockets buffer: once it is sent, the CLI has the headers and reads the body
      if (where === "in the middle of its body") await cut.beginReply(port, Buffer.concat([head(64 * MiB), Buffer.alloc(32 * MiB, " ")]))
      held.resolve()
      await rest.promise
      return answer
    })
    await Promise.race([held.promise, done])
    expect(server.sandboxes.size).toBe(1)
    interrupt()
    const result = await done.finally(rest.resolve)
    expect(result.code).toBe(130)
    expect(result.stdout).toBe("")
    expect(deletes(server)).toEqual(cancels(server))
    expect(server.sandboxes.size).toBe(0)
  })
}

test("Ctrl-C as the answer ends: the sandbox is named and stays, or it is gone", async () => {
  const held = Promise.withResolvers<void>()
  const rest = Promise.withResolvers<void>()
  const { server, done, interrupt } = await queued((answer) => halves(answer, rest.promise, held.resolve))
  await Promise.race([held.promise, done])
  interrupt()
  rest.resolve()
  const result = await done
  expect([...server.sandboxes.keys()].join()).toBe(result.stdout.trim())
  expect(deletes(server)).toHaveLength(result.stdout ? 0 : 1)
})

type Deliver = Parameters<typeof queued>[0]

const cutOff: Deliver = async (answer, port, cut) => {
  const body = await answer.bytes()
  cut.endReply(port, Buffer.concat([head(body.length), body.subarray(0, body.length / 2)]))
  return new Response(null)
}

const mangled: Deliver = () => new Response("<html>", { status: 201 })

for (const [how, deliver] of [["breaks off", cutOff], ["is no JSON", mangled]] as const) {
  test(`an answer that ${how} is asked for again: the create gets its sandbox`, async () => {
    let polls = 0
    const { server, done } = await queued((answer, ...rest) => (++polls === 1 ? deliver(answer, ...rest) : answer))
    const result = await done
    expect(result.code, result.stderr).toBe(0)
    expect([...server.sandboxes.keys()]).toEqual([result.stdout.trim()])
    expect(polls).toBe(2)
    expect(deletes(server)).toEqual([])
  })
}

// at once: the tries take 27 seconds
test("an answer that is lost every time fails the create, and its sandbox is gone", async () => {
  await Promise.all([cutOff, mangled].map(async (deliver) => {
    const { server, done } = await queued(deliver)
    const result = await done
    expect(result.code).toBe(125)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("create sandbox: the answer could not be read")
    expect([...server.tickets.values()].map((ticket) => ticket.polls)).toEqual([9])
    expect(deletes(server)).toEqual(cancels(server))
    expect(server.sandboxes.size).toBe(0)
  }))
}, 60_000)

test("an answer that names no sandbox fails the create at once, and its sandbox is gone", async () => {
  const { server, done } = await queued(() => Response.json({}, { status: 201 }))
  const result = await done
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("create sandbox: the answer could not be read (no id)")
  expect([...server.tickets.values()].map((ticket) => ticket.polls)).toEqual([1])
  expect(deletes(server)).toEqual(cancels(server))
  expect(server.sandboxes.size).toBe(0)
})
