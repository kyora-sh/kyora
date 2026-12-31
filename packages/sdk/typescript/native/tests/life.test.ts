import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { called, cleared, local, prepare, run } from "./programs.js"

const runtimes = (process.env.KYORA_TEST_RUNTIMES ?? "node,bun").split(",")
let folder: string
let server: Awaited<ReturnType<typeof local>>

beforeAll(async () => {
  folder = await prepare()
  server = await local()
})
afterAll(async () => {
  server.close()
  await cleared(folder)
})

const program = async (runtime: string, name: string, ms: number, engine = "native") => {
  const ended = await run(runtime, folder, ["life.mjs", engine, name], { BASE: server.url }, ms)
  if (engine === "native") expect(server.fetched).toEqual([])
  server.fetched.length = 0
  return ended
}
const fine = { alive: false, code: 0, signal: null, stdout: "done\n", stderr: "" }

describe.each(runtimes)("%s", (runtime) => {
  test.each(["terminate", "collected", "copies", "exit", "clients", "dropped", "awaited", "closed", "moved"])("%s", async (name) => {
    expect(await program(runtime, name, 60_000)).toEqual(fine)
  }, 70_000)

  test.each([["sources", "native"], ["sources", "pure"], ["late", "native"], ["late", "pure"], ["context", "native"], ["context", "pure"], ["refused", "native"], ["refused", "pure"], ["heads", "native"], ["heads", "pure"], ["shared", "native"], ["shared", "pure"], ["time", "native"], ["time", "pure"]])("%s with the %s engine", async (name, engine) => {
    expect(await program(runtime, name, 30_000, engine)).toEqual(fine)
  }, 40_000)

  test.concurrent.each(["idle", "answered", "aborted", "read", "cancelled", "small", "large", "stalled", "paused", "early"])("a program ends: %s", async (name) => {
    expect(await program(runtime, name, 30_000)).toEqual(fine)
  }, 40_000)

  test.if(process.platform === "linux" && called(runtime).startsWith("node"))("a connect that nobody answers has a time limit of its own", async () => {
    expect(await program(runtime, "full", 30_000)).toEqual(fine)
  }, 40_000)

  test.concurrent.each(["asked", "pause", "line", "exec", "reading", "callback", "source"])("a program goes on: %s", async (name) => {
    expect(await program(runtime, name, 6000)).toMatchObject({ alive: true, stdout: "done\n", stderr: "" })
  }, 40_000)

  test.each([
    ["owed", "DELETE /owed/v1/sandboxes/sb/uploads/u1"],
    ["unwanted", "DELETE /unwanted/v1/sandboxes/sb"],
    ["stopped", "POST /loud-stopped/v1/sandboxes/sb/execs/e1/cancel"],
  ])("a program ends once its cleanups are through: %s", async (name, last) => {
    const before = server.undone.length
    expect(await program(runtime, name, 30_000)).toEqual(fine)
    expect(server.undone.slice(before)).toEqual([last])
  }, 40_000)

  test.each(["native", "pure"])("an abort in the caller's code after the deadline stops the command, with the %s engine", async (engine) => {
    const before = server.undone.length
    expect(await program(runtime, "overtime", 30_000, engine)).toEqual(fine)
    expect(server.undone.slice(before)).toEqual(["waits", "blocks"].map((how) => `POST /few-overtime-${how}/v1/sandboxes/sb/execs/e1/cancel`))
  }, 40_000)

  test.each(["native", "pure"])("only onOutput is waited for, with the %s engine", async (engine) => {
    const before = server.undone.length
    expect(await program(runtime, "callbacks", 30_000, engine)).toEqual(fine)
    // the sandbox and the ticket of the callbacks that threw, and those of the calls that were aborted
    expect(server.undone.slice(before).sort()).toEqual(["/line/v1/queue/q1", "/queue-made-onQueued/v1/queue/q1", "/queue-made-onReplayed/v1/queue/q1", "/v1/sandboxes/sb"].map((path) => `DELETE ${path}`))
  }, 40_000)

  test.each(["native", "pure"])("a call that fails has undone what it began, with the %s engine", async (engine) => {
    const before = server.undone.length
    expect(await program(runtime, "undoing", 20_000, engine)).toEqual(fine)
    const tickets = ["line", "queue", "queue-left", "queue-lost-slow", "queue-reported-slow", "queue-slow"].map((way) => `DELETE /${way}/v1/queue/q1`)
    const sandboxes = ["", "/replayed-slow", "/restore-slow"].map((way) => `DELETE ${way}/v1/sandboxes/sb`)
    const uploads = ["denied", "unfinished", "source"].map((how) => `DELETE /parts-${how}-slow/v1/sandboxes/sb/uploads/u1`)
    const objects = ["denied", "unfinished"].map((how) => `DELETE /parts-${how}-object-slow/v1/storage/buckets/b/o/k`)
    const commands = ["stall", "stall-attached", "stall-busy"].map((way) => `POST /${way}/v1/sandboxes/sb/execs/e1/cancel`)
    const undone = server.undone.slice(before).map((one) => one.replace(/-\d+\//, "/"))
    expect(undone.sort()).toEqual([...tickets, ...sandboxes, ...uploads, ...objects, ...commands].sort())
  }, 30_000)

  test.each(["native", "pure"])("nothing is sent after an abort out of the body, with the %s engine", async (engine) => {
    const before = server.asked.length
    expect(await program(runtime, "serialized", 30_000, engine)).toEqual(fine)
    expect(server.asked.slice(before)).toEqual([])
  }, 40_000)

  test("only a sandbox or a place in line that the call made itself is given up", async () => {
    const before = server.undone.length
    expect(await program(runtime, "given", 30_000)).toEqual(fine)
    const made = ["made", "unsaid-fresh"].flatMap((way) => ["sandbox-abort", "sandbox-throw", "sandbox-both", "queue-abort", "queue-throw", "queue-both"].map((how) => `/given-${way}-${how}/v1/${how.startsWith("queue") ? "queue/q1" : "sandboxes/sb"}`))
    expect(server.undone.slice(before).sort()).toEqual(made.map((path) => `DELETE ${path}`).sort())
  }, 40_000)
})
