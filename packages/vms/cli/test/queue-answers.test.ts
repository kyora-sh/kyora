import { expect, setDefaultTimeout, test } from "bun:test"
import { startCutProxy, type CutProxy } from "./support/cut-proxy"
import type { FakeVmd } from "./support/fake-vmd"
import { outageProxy } from "./support/outage"
import { useScenarios } from "./support/scenario"

setDefaultTimeout(30_000)
const scenario = useScenarios()

/** a create at the head of the line; its sandbox runs before `deliver` decides what of the answer gets through */
async function queued(deliver: (answer: Response, port: number, cut: CutProxy) => Response | Promise<Response>, verb = "create", ...args: string[]) {
  const { server, env, spawn } = await scenario({ queueAhead: 0 })
  const proxy = await outageProxy(server.url, async (route, _, send, port) => {
    const answer = await send()
    return route.startsWith("GET /v1/queue/") ? deliver(answer, port, cut) : answer
  })
  const cut = startCutProxy(proxy.url)
  env.KYORA_VMS_URL = cut.url
  const create = spawn(verb, "--wait", "60", ...args)
  const done = create.done.finally(() => {
    cut.stop()
    return proxy.stop()
  })
  return { server, done, offline: proxy.offline, interrupt: () => create.proc.kill("SIGINT") }
}

const deletes = (server: FakeVmd) => server.requests.filter((request) => request.startsWith("DELETE "))
const cancels = (server: FakeVmd) => [...server.tickets.keys()].map((ticket) => `DELETE /v1/queue/${ticket}`)

test("a create that got its answer keeps the sandbox: its ticket is not cancelled", async () => {
  const { server, done } = await queued((answer) => answer)
  const result = await done
  expect(result.code).toBe(0)
  expect([...server.sandboxes.keys()]).toEqual([result.stdout.trim()])
  expect(deletes(server)).toEqual([])
})

for (const where of ["before its headers", "in the middle of its body"]) {
  test(`Ctrl-C while the answer is held ${where} cancels the ticket, and its sandbox is gone`, async () => {
    const held = Promise.withResolvers<void>()
    const rest = Promise.withResolvers<void>()
    const { server, done, interrupt } = await queued(async (answer, port, cut) => {
      if (where === "in the middle of its body") await cut.holdBody(port, 201, await answer.bytes())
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
    expect(result.stderr).not.toContain("WARNING")
    expect(deletes(server)).toEqual(cancels(server))
    expect(server.sandboxes.size).toBe(0)
  })
}

test("Ctrl-C with the network gone: a warning says that the sandbox may run", async () => {
  const held = Promise.withResolvers<void>()
  const rest = Promise.withResolvers<void>()
  const { server, done, offline, interrupt } = await queued(async (answer) => {
    held.resolve()
    await rest.promise
    return answer
  })
  await Promise.race([held.promise, done])
  offline()
  interrupt()
  const result = await done.finally(rest.resolve)
  expect(result.code).toBe(130)
  expect(result.stderr.match(/WARNING: .*/g)).toEqual([expect.stringMatching(/taking the create out of the queue failed \(.*can't reach .*\).*`kyora vm ls`/)])
  expect(deletes(server)).toEqual([])
  expect(server.sandboxes.size).toBe(1)
})

for (const args of [["create"], ["create", "--json", "--open"], ["new", "--", "echo", "hi"]]) {
  test(`${args.join(" ")}, Ctrl-C as the answer ends: the sandbox is named and stays, or it is gone`, async () => {
    const held = Promise.withResolvers<() => void>()
    const { server, done, interrupt } = await queued(async (answer, port, cut) => {
      held.resolve(await cut.holdBody(port, 201, await answer.bytes()))
      return new Response(null)
    }, ...args)
    void done.then(() => held.reject(new Error("the create ended before its answer")))
    const finish = await held.promise
    finish()
    interrupt()
    const result = await done
    const [kept] = server.sandboxes.values()
    if (args[0] === "new") expect(result.stderr.match(/back in: kyora vm attach (\S+)/)?.[1]).toBe(kept?.name)
    else expect(result.stdout.match(/sb_\w+/)?.[0]).toBe(kept?.id)
    expect(deletes(server)).toHaveLength(kept ? 0 : 1)
  })
}

type Deliver = Parameters<typeof queued>[0]

const cutOff: Deliver = async (answer, port, cut) => {
  const body = await answer.bytes()
  const head = `HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`
  cut.endReply(port, Buffer.concat([Buffer.from(head), body.subarray(0, body.length / 2)]))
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
