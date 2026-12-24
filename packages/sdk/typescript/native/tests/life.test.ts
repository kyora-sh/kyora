import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cleared, local, prepare, run } from "./programs.js"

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

const program = (runtime: string, name: string, ms: number) => run(runtime, folder, ["life.mjs", "native", name], { BASE: server.url }, ms)
const fine = { alive: false, code: 0, signal: null, stdout: "done\n", stderr: "" }

describe.each(runtimes)("%s", (runtime) => {
  test.each(["terminate", "collected", "copies", "exit", "clients"])("%s", async (name) => {
    expect(await program(runtime, name, 60_000)).toEqual(fine)
  }, 70_000)

  test.each(["native", "pure"])("sources with the %s engine", async (engine) => {
    expect(await run(runtime, folder, ["life.mjs", engine, "sources"], { BASE: server.url }, 30_000)).toEqual(fine)
  }, 40_000)

  test.concurrent.each(["idle", "answered", "aborted", "read", "cancelled", "small", "large", "stalled"])("a program ends: %s", async (name) => {
    expect(await program(runtime, name, 30_000)).toEqual(fine)
  }, 40_000)

  test.concurrent.each(["asked", "pause", "line", "exec", "reading"])("a program goes on: %s", async (name) => {
    expect(await program(runtime, name, 3000)).toMatchObject({ alive: true, stdout: "done\n", stderr: "" })
  }, 40_000)

  test("a program ends once its cleanups are through", async () => {
    const before = server.deleted.length
    expect(await program(runtime, "owed", 30_000)).toEqual(fine)
    expect(server.deleted.slice(before)).toEqual(["/owed/v1/sandboxes/sb/uploads/u1"])
  }, 40_000)
})
