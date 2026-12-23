import { parseArgs } from "node:util"
import { compare, files, hasKeyBinding, readCase, spec, stdoutFrames, surface, type Case } from "./contract.js"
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
  let parts: string[] = []
  for await (const chunk of stream) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n")
    for (const line of lines.slice(0, -1)) {
      parts.push(line)
      yield parts.join("")
      parts = []
    }
    if (lines.at(-1)) parts.push(lines.at(-1)!)
  }
  if (parts.length || decoder.decode()) throw new Error("expected newline, got EOF")
}

export function normalizeUrls(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/^(https?:\/\/[^/?#]+)\/(?=[?#]|$)/, "$1")
  if (Array.isArray(value)) return value.map(normalizeUrls)
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeUrls(item)]))
  }
  return value
}

function adapter(command: string, envToken = "") {
  const env = { ...process.env }
  delete env.KYORA_VMS_URL
  env.KYORA_TOKEN = envToken
  const child = Bun.spawn(["sh", "-c", command], {
    detached: true, stdin: "pipe", stdout: "pipe", stderr: "inherit",
    env,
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
    envToken,
    async describe() {
      const description = await send({ op: "describe" })
      compare("describe methods", Object.keys(surface.methods).sort(), description.methods?.sort())
      compare("describe defaults", normalizeUrls({ ...surface.defaults, baseUrl: spec.servers[0]!.url }), normalizeUrls(description.defaults))
    },
    async shutdown() {
      compare("shutdown", { ok: true }, await send({ op: "shutdown" }))
      child.stdin.end()
      compare("exit", 0, await bounded("exit", child.exited))
      compare("extra stdout", true, (await bounded("EOF", lines.next())).done)
    },
    stop() {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        if (code !== "ESRCH" && code !== "EPERM") throw error
      }
    },
  }
}

function expandBytes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandBytes)
  if (typeof value !== "object" || !value) return value
  if ("fill" in value && "size" in value) return { base64: Buffer.alloc(Number(value.size), Number(value.fill)).toString("base64") }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandBytes(item)]))
}

function leaksToken(diagnostics: unknown, token: string): boolean {
  const bytes = Buffer.from(token)
  const variants = [token, bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), bytes.toString("hex")]
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" }
  function contains(text: string) {
    for (let depth = 0; depth <= 2; depth++) {
      if (variants.some(value => text.includes(value)) || text.replace(/\+/g, " ").includes(token)) return true
      const decoded = text
        .replace(/(?:%[0-9a-f]{2})+/gi, value => Buffer.from(value.replaceAll("%", ""), "hex").toString())
        .replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([ntrbf"'\\/]))/g,
          (_, unicode, hex, char) => char ? escapes[char] ?? char : String.fromCharCode(parseInt(unicode ?? hex, 16)))
      if (text === decoded) break
      text = decoded
    }
    return false
  }
  function visit(value: unknown): boolean {
    if (typeof value === "string") return contains(value)
    return !!value && typeof value === "object" && Object.entries(value).some(([key, item]) => contains(key) || visit(item))
  }
  return visit(diagnostics)
}

export function verify(call: Case["calls"][number], reply: Record<string, unknown>, token?: string, keys = new Map<string, string>()) {
  if (call.inspect && (typeof reply.inspection !== "string" || !reply.inspection)) throw new Error("expected client inspection, got none")
  if (token && leaksToken([reply.inspection, reply.error], token)) {
    throw new Error("expected redaction, got token in diagnostics")
  }
  const expectedEvents = (call.expect.events ?? []).flatMap(event =>
    event && typeof event === "object" && "stdoutBytes" in event
      ? Array.from(stdoutFrames(Number(event.stdoutBytes)), data => ({ type: "stdout", data: { base64: Buffer.from(data).toString("base64") } }))
      : [event])
  compare("events", normalizeUrls(expectedEvents), normalizeUrls(reply.events))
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
    if (call.method === "snapshots.restore" && !("sandboxId" in expected!) && error.sandboxId != null) {
      throw new Error("unexpected sandboxId after restore cleanup")
    }
    for (const [key, value] of Object.entries(expected!)) compare(`error.${key}`, value, error[key])
  } else {
    for (const path of call.ignoreResponseFields ?? []) {
      const keys = path.split(".")
      const field = keys.pop()!
      let parent = outcome.result
      for (const key of keys) parent = (parent as Record<string, unknown>)[key]
      delete (parent as Record<string, unknown>)[field]
    }
    const result = expandBytes(call.expect.result)
    if (call.method === "exec.run" && hasKeyBinding(result)) {
      const key = keys.get(result.key)
      if (!key) throw new Error(`unbound exec key ${result.key}`)
      result.key = key
    }
    compare("outcome", normalizeUrls({ result }), normalizeUrls(outcome))
  }
}

async function runCase(name: string, data: Case, client: ReturnType<typeof adapter>) {
  const keys = new Map<string, string>()
  const servers: Awaited<ReturnType<typeof fakeServer>>[] = []
  const label = (index: number) => `${name} call ${index + 1} (${data.calls[index]!.method})`
  try {
    for (const [index, call] of data.calls.entries()) {
      const server = await fakeServer(call.requests, keys, call.method)
      servers.push(server)
      try {
        const reply = await client.send({
          op: "call", client: { ...data.client, baseUrl: server.baseUrl }, method: call.method,
          args: call.args ?? {}, options: call.options ?? {}, inspect: call.inspect, failOutput: call.failOutput, outputDelayMs: call.outputDelayMs,
        })
        if (index === data.calls.length - 1) await Bun.sleep(80)
        server.verify()
        verify(call, reply, data.client?.token ?? data.envToken, keys)
      } catch (error) {
        throw new Error(`${label(index)}: ${error}`)
      }
    }
    for (const [index, server] of servers.entries()) {
      try {
        server.verify()
      } catch (error) {
        throw new Error(`${label(index)}: ${error}`)
      }
    }
  } finally {
    for (const server of servers) server.close()
  }
}

export async function run(command: string, glob = "*") {
  const filter = new Bun.Glob(glob)
  const selected = files.filter((name) => filter.match(name) || filter.match(name.slice(0, -5)))
  if (!selected.length) throw new Error(`no cases match ${glob}`)
  let client: ReturnType<typeof adapter> | undefined
  const failures: string[] = []
  let previous: string | undefined
  async function shutdown() {
    if (!client) return
    const current = client
    client = undefined
    try {
      await current.shutdown()
    } catch (error) {
      failures.push(`shutdown after ${previous}: ${error}`)
    } finally {
      current.stop()
    }
  }
  for (const name of selected) {
    try {
      const data = await readCase(name)
      if (client && client.envToken !== (data.envToken ?? "")) await shutdown()
      if (!client) {
        client = adapter(command, data.envToken)
        await client.describe()
      }
      await runCase(name, data, client)
      previous = name
      console.log(`ok ${name}`)
    } catch (error) {
      failures.push(`failed ${name}: ${error}`)
      client?.stop()
      client = undefined
    }
  }
  await shutdown()
  if (failures.length) throw new Error(failures.join("\n"))
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { adapter: { type: "string" }, case: { type: "string" } } })
  if (!values.adapter) throw new Error('usage: bun run conformance --adapter "<command>" [--case <glob>]')
  try {
    await run(values.adapter, values.case)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
