import { afterAll, beforeAll, expect, test } from "bun:test"
import { cleared, prepare, run } from "./programs.js"
import { start } from "./worlds.js"

const runtimes = (process.env.KYORA_TEST_RUNTIMES ?? "node,bun").split(",")
const [first, count] = (process.env.KYORA_TEST_SEEDS ?? "0,300").split(",") as [string, string]
let folder: string

beforeAll(async () => {
  folder = await prepare()
})
afterAll(() => cleared(folder))

test.each(runtimes)("random calls end on the addon as they do on the pure code: %s", async (runtime) => {
  const server = await start()
  const { stdout, ...ended } = await run(runtime, folder, ["random.mjs", first, count], { BASE: server.url }, 280_000)
  server.close()
  expect(stdout).toStartWith(`${count} cases, 0 different`)
  expect(ended).toEqual({ alive: false, code: 0, signal: null, stderr: "" })
}, 300_000)
