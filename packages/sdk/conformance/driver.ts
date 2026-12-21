import { parseArgs } from "node:util"
import { compare, files, readCase, spec, surface, type Case } from "./contract.js"
import { fakeServer } from "./server.js"

async function bounded<T>(label: string, work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: expected adapter response, got timeout`)), 30_000)
    })])
  } finally {
    clearTimeout(timer)
  }
}

async function* readLines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = buffer.indexOf("\n")) !== -1) {
      yield buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
    }
  }
  if (buffer || decoder.decode()) throw new Error("expected newline, got EOF")
}

function adapter(command: string) {
  const child = Bun.spawn(["sh", "-c", command], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, KYORA_TOKEN: "" },
  })
  const lines = readLines(child.stdout)
  async function send(input: { op: string; [key: string]: unknown }) {
    child.stdin.write(JSON.stringify(input) + "\n")
    await child.stdin.flush()
    const line = await bounded(input.op, lines.next())
    if (line.done) throw new Error(`${input.op}: expected response, got EOF`)
    return JSON.parse(line.value)
  }
  return {
    send,
    async shutdown() {
      compare("shutdown", { ok: true }, await send({ op: "shutdown" }))
      child.stdin.end()
      compare("exit", 0, await bounded("exit", child.exited))
      compare("extra stdout", true, (await bounded("EOF", lines.next())).done)
    },
    stop() {
      if (child.exitCode === null) child.kill()
    },
  }
}

function verify(call: Case["calls"][number], reply: Record<string, unknown>, token?: string) {
  if (call.inspect && (typeof reply.inspection !== "string" || !reply.inspection)) throw new Error("expected client inspection, got none")
  if (token && JSON.stringify([reply.inspection, reply.error]).includes(JSON.stringify(token).slice(1, -1))) {
    throw new Error("expected redaction, got token in diagnostics")
  }
  compare("events", call.expect.events ?? [], reply.events)
  const { inspection, events, ...outcome } = reply
  if (call.expect.error) {
    const error = reply.error as Record<string, unknown>
    if (!error || "result" in reply) throw new Error(`expected error ${JSON.stringify(call.expect.error)}, got ${JSON.stringify(outcome)}`)
    for (const key of ["code", "class", "message"]) {
      if (typeof error[key] !== "string" || !error[key]) throw new Error(`expected nonempty error.${key}, got ${error[key]}`)
    }
    if (!Number.isInteger(error.status) || typeof error.retryable !== "boolean" ||
        !(error.retryAfterMs === null || Number.isInteger(error.retryAfterMs)) ||
        !(error.operation === null || typeof error.operation === "string")) {
      throw new Error(`expected typed error, got ${JSON.stringify(error)}`)
    }
    const variants = [call.expect.error].flat()
    const expected = variants.find((variant) => variant.code === error.code)
    if (!expected) compare("error.code", variants.map((variant) => variant.code), error.code)
    for (const [key, value] of Object.entries(expected!)) compare(`error.${key}`, value, error[key])
  } else {
    for (const path of call.ignoreResponseFields ?? []) {
      const keys = path.split(".")
      const field = keys.pop()!
      let parent = outcome.result
      for (const key of keys) parent = (parent as Record<string, unknown>)[key]
      delete (parent as Record<string, unknown>)[field]
    }
    compare("outcome", { result: call.expect.result }, outcome)
  }
}

export async function run(command: string, glob = "*") {
  const filter = new Bun.Glob(glob)
  const selected = files.filter((name) => filter.match(name) || filter.match(name.slice(0, -5)))
  if (!selected.length) throw new Error(`no cases match ${glob}`)
  const client = adapter(command)
  try {
    const description = await client.send({ op: "describe" })
    compare("describe methods", Object.keys(surface.methods).sort(), description.methods?.sort())
    compare("describe defaults", { ...surface.defaults, baseUrl: spec.servers[0]!.url }, description.defaults)
    for (const name of selected) {
      const data = await readCase(name)
      const server = await fakeServer()
      try {
        for (const [index, call] of data.calls.entries()) {
          server.script(call.requests)
          try {
            const reply = await client.send({
              op: "call", client: { ...data.client, baseUrl: server.baseUrl }, method: call.method,
              args: call.args ?? {}, options: call.options ?? {}, inspect: call.inspect,
            })
            server.verify()
            verify(call, reply, data.client?.token)
          } catch (error) {
            throw new Error(`${name} call ${index + 1} (${call.method}): ${error}`)
          }
        }
      } finally {
        server.close()
      }
      console.log(`ok ${name}`)
    }
    await client.shutdown()
  } finally {
    client.stop()
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { adapter: { type: "string" }, case: { type: "string" } } })
  if (!values.adapter) throw new Error('usage: bun run conformance --adapter "<command>" [--case <glob>]')
  await run(values.adapter, values.case)
}
