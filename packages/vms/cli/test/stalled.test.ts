import { expect, setDefaultTimeout, test } from "bun:test"
import { useScenarios } from "./support/scenario"
import { terminal } from "./support/terminal"

setDefaultTimeout(60_000)
const scenario = useScenarios()

// Node 22.15 collects a timeout that only a combined signal refers to: collected all the time here, not by luck
const COLLECTING = '--expose-gc --import data:text/javascript,setInterval(gc,50).unref()'
const encoder = new TextEncoder()
/** a body that starts and never ends */
const stalled = (start: string) => new Response(new ReadableStream({ start: (controller) => controller.enqueue(encoder.encode(start)) }))

test("a listing whose body stalls is given up on after its 30 s", async () => {
  const { env, vms } = await scenario({ intercept: (route) => (route === "GET /v1/sandboxes" ? stalled("{") : null) })
  env.NODE_OPTIONS = COLLECTING
  const started = Date.now()
  const { code, stdout, stderr } = await vms("ls")
  expect({ code, stdout }).toEqual({ code: 125, stdout: "" })
  expect(stderr).toMatch(/timed? ?out/i)
  expect(Date.now() - started).toBeGreaterThan(25_000)
})

test("a shell gives up on reattaching when its window ends, though the server's answer stalls", async () => {
  let gone = false
  let stalls = 0
  const { server, env, cwd, vms } = await scenario({
    intercept: (route) => {
      if (!gone) return null
      if (route.endsWith("/tty")) return new Response("restarting", { status: 503 })
      if (!route.endsWith("/tty/sessions")) return null
      stalls++
      return stalled("{")
    },
  })
  Object.assign(env, { NODE_OPTIONS: COLLECTING, KYORA_VMS_REATTACH_WINDOW_MS: "3000" })
  const id = (await vms("create")).stdout.trim()
  const io = terminal(["shell", id], env, cwd)
  await io.see("\x1b[H\x1b[2J")
  gone = true
  server.tty.cut()
  const started = Date.now()
  expect(await io.done).toBe(125)
  expect(io.output).toContain("gave up reattaching after")
  expect(stalls).toBeGreaterThan(0)
  expect(Date.now() - started).toBeLessThan(15_000)
})
