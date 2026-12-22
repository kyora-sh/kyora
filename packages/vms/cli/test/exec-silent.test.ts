import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import { UNDER_NATIVE, waitFor, write } from "./support/fixtures"
import { failure, stream, useScenarios } from "./support/scenario"
import { startSilentProxy } from "./support/silent-proxy"

setDefaultTimeout(60_000)

const scenario = useScenarios()
const line = (event: unknown) => new TextEncoder().encode(`${JSON.stringify(event)}\n`)
const started = { type: "started", id: "a".repeat(32), resumable: true, from: "machine" }
const attached = { type: "attached", from: "machine" }
const exit = { type: "exit", code: 0 }
const isExec = (route: string) => /^POST .*\/exec$/.test(route)
const isAttach = (route: string) => /^GET .*\/execs\/a+\/stream$/.test(route)
const isLook = (route: string) => /^GET \/v1\/sandboxes\/[^/]+$/.test(route)

async function command(verb: string, cwd: string, vms: (...args: string[]) => Promise<{ stdout: string }>) {
  if (verb === "exec") return ["exec", (await vms("create")).stdout.trim(), "--", "true"]
  await write(join(cwd, "input"), "file", "input")
  return ["run", "--dir", "input", "--no-git", ...(verb === "run --out" ? ["--out", "file", "--to", "results"] : []), "--", "true"]
}

let proxy: Awaited<ReturnType<typeof startSilentProxy>> | undefined
let pings: ReturnType<typeof setInterval> | undefined

afterEach(() => {
  clearInterval(pings)
  proxy?.stop()
  proxy = undefined
})

for (const verb of ["exec", "run", "run --out"]) {
  test(`${verb}: no request waits for a connection that went silent with the stream`, async () => {
    let output!: ReadableStreamDefaultController<Uint8Array>
    let looks = 0
    let attaches = 0
    const { server, cwd, env, spawn, vms } = await scenario({ intercept: (route) => {
      if (isLook(route)) looks++
      if (isAttach(route)) {
        attaches++
        return stream([attached, exit])
      }
      if (!isExec(route)) return null
      let seq = 0
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          output = controller
          controller.enqueue(line(started))
          // only the host's keepalives: the sandbox is looked at
          pings = setInterval(() => controller.enqueue(line({ type: "ping", from: "machine", source: "node", seq: ++seq })), 100)
        },
        cancel: () => clearInterval(pings),
      }), { headers: { "x-kyora-keepalive-ms": "20000" } })
    } })
    const args = await command(verb, cwd, vms)
    proxy = await startSilentProxy(server.url)
    Object.assign(env, { KYORA_VMS_URL: proxy.url, KYORA_VMS_STREAM_IDLE_MS: "2000" })
    const child = spawn(...args)

    await waitFor(() => looks > 0, 10_000, "a look at the sandbox")
    // only the stream's own connection is left; a run has others from before its command
    if (verb === "exec") await waitFor(() => proxy!.open() === 1, 1_500, "the look to close its connection")
    else await Bun.sleep(200)
    clearInterval(pings)
    output.enqueue(line({ type: "stdout", data: "last words\n" }))
    await waitFor(() => child.stdout().includes("last words"), 10_000, "the output")
    const connections = proxy.silence()
    if (verb === "exec") expect(connections).toBe(1)
    expect(attaches).toBe(0)
    const silent = Date.now()
    const { code, stdout } = await child.done
    expect({ code, stdout }).toEqual({ code: 0, stdout: "last words\n" })
    expect(Date.now() - silent).toBeLessThan(15_000)
    if (verb === "run --out") expect(await Bun.file(join(cwd, "results", "file")).text()).toBe("input")
  })
}

// Node and Deno take a pooled connection whatever a request says
for (const verb of ["exec", "run --out"]) {
  test.skipIf(!UNDER_NATIVE && Boolean(process.env.KYORA_TEST_RUNTIME))(`${verb}: no request waits for the connection of a refused reattach that went silent`, async () => {
    const attaches: number[] = []
    let silent = Infinity
    const { server, cwd, env, spawn, vms } = await scenario({ intercept: (route) => {
      if (isExec(route)) return stream([started, { type: "detached", reason: "rollout" }])
      if (!isAttach(route)) return null
      if (attaches.push(Date.now()) > 1) return stream([attached, exit])
      setTimeout(() => {
        proxy?.silence()
        silent = Date.now()
      }, 1_000)
      return failure(503, "node_offline", "offline")
    } })
    const args = await command(verb, cwd, vms)
    proxy = await startSilentProxy(server.url)
    // the second reattach comes at least two seconds after the first
    Object.assign(env, { KYORA_VMS_URL: proxy.url, KYORA_VMS_REATTACH_BASE_MS: "2000" })
    expect((await spawn(...args).done).code).toBe(0)
    expect(attaches).toHaveLength(2)
    expect(attaches[1]).toBeGreaterThanOrEqual(silent)
    expect(Date.now() - attaches[0]!).toBeLessThan(15_000)
  })
}
