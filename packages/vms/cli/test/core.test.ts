import { expect, test } from "bun:test"
import { UNDER_DENO, UNDER_NATIVE, waitFor } from "./support/fixtures"
import { notes, useScenarios } from "./support/scenario"
import { terminal } from "./support/terminal"

const scenario = useScenarios()
const UNDER_NODE = !UNDER_NATIVE && !UNDER_DENO && Boolean(process.env.KYORA_TEST_RUNTIME)

test("Ctrl-C while an answer from the line is still arriving takes the create out of line", async () => {
  for (const status of [202, 403]) {
    let polling = false
    const { server, spawn } = await scenario({
      queueAhead: 1,
      intercept: (route) => {
        if (!route.startsWith("GET /v1/queue/")) return null
        polling = true
        return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode("{")) }), { status })
      },
    })
    const running = spawn("create")
    await waitFor(() => polling, 10_000, "the first poll")
    await Bun.sleep(200)
    running.proc.kill("SIGINT")
    const { code, stdout } = await running.done
    expect({ status, code, stdout }).toEqual({ status, code: 130, stdout: "" })
    expect(server.requests.filter((route) => route.startsWith("DELETE /v1/queue/"))).toHaveLength(1)
  }
})

test("a create answered without a sandbox fails, and destroys nothing", async () => {
  const { server, vms } = await scenario({ intercept: (route) => (route === "POST /v1/sandboxes" ? new Response(null, { status: 204 }) : null) })
  for (const args of [["create", "--json"], ["create", "--no-share"]]) {
    const { code, stdout } = await vms(...args)
    expect({ code, stdout }).toEqual({ code: 125, stdout: "" })
  }
  expect(server.requests.filter((route) => route.startsWith("DELETE "))).toEqual([])
})

/** `ls` answered do_reset once, then with a body that never ends */
async function stalledListing(status: number) {
  let tries = 0
  const { vms } = await scenario({
    intercept: (route) => {
      if (route !== "GET /v1/sandboxes") return null
      if (++tries === 1) return new Response(JSON.stringify({ error: "do_reset", message: "restarting" }), { status: 503, headers: { "retry-after": "0" } })
      return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode("{")) }), { status })
    },
  })
  const started = Date.now()
  const { code, stdout, stderr } = await vms("ls")
  expect({ code, stdout, tries }).toEqual({ code: 125, stdout: "", tries: 2 })
  expect(Date.now() - started).toBeLessThan(20_000)
  return stderr
}

test("the deadline of a restarting server's retries covers an error still arriving, which keeps its status", async () => {
  expect(await stalledListing(403)).toContain("403")
}, 45_000)

// the TypeScript CLI on Node never times out a body that stalls: Node collects the AbortSignal.any that holds the timeout
test.skipIf(UNDER_NODE)("the deadline of a restarting server's retries covers a listing still arriving", async () => {
  expect(await stalledListing(200)).not.toContain("403")
}, 45_000)

// Deno leaves the question unanswered and ends, so there the TypeScript CLI exits 0
test("Ctrl-D at the question of rm --all is no answer: the command fails and nothing is destroyed", async () => {
  const { server, env, cwd, vms } = await scenario()
  expect((await vms("create")).code).toBe(0)
  const term = terminal(["rm", "--all"], env, cwd)
  await term.see("destroy all")
  term.type("\x04")
  expect(await term.done).toBe(UNDER_DENO ? 0 : 125)
  expect(server.requests.filter((route) => route.startsWith("DELETE "))).toEqual([])
})

test("options of a create are checked before anything is sent", async () => {
  const { server, vms } = await scenario()
  const first = async (...args: string[]) => notes((await vms("create", ...args)).stderr)[0]
  expect(await first("--allow", "*.run.app")).toBe("egressAllow takes exact hostnames or *.suffix below a public suffix, not IPs or bare TLDs")
  expect(await first("--private-network", "net_x:bad", "--wait", "soon")).toBe("--private-network takes <id|name>[:<IPv4 address>]")
  expect(await first("--private-network", "net_x:bad", "one", "two")).toBe("--private-network takes <id|name>[:<IPv4 address>]")
  expect(server.requests).toEqual([])
  expect((await vms("create", "--cpus", "0x10")).code).toBe(0)
  expect(server.created[0]).toMatchObject({ vcpus: 16 })
})

test("labels are sent as a form encodes them", async () => {
  const searches: string[] = []
  const { vms } = await scenario({
    intercept: (route, request) => {
      if (route === "GET /v1/sandboxes") searches.push(new URL(request.url).search)
      return null
    },
  })
  expect((await vms("ls", "--label", "project=a b!~", "--label", "team=ä&c")).code).toBe(0)
  expect(searches).toEqual(["?label=project%3Da+b%21%7E&label=team%3D%C3%A4%26c"])
})

test("a usage report without its amounts is an error, never zero dollars or no limit", async () => {
  const account = { account: { login: "acme" }, period: { id: "2026-10" } }
  const limit = { enabled: true, period: "month", remainingUsd: null }
  for (const report of [{ ...account, totalUsd: null }, { ...account, totalUsd: 1, spendLimit: limit }]) {
    const { vms } = await scenario({ intercept: (route) => (route === "GET /v1/usage" ? Response.json(report) : null) })
    const { code, stdout } = await vms("usage")
    expect({ code, stdout }).toEqual({ code: 125, stdout: "" })
  }
})
