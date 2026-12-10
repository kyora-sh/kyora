import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { startFakePlatform, startFakeVmd, type FakeVmd } from "./testing/fake-vmd"
import { baseEnv, cli, platformEnv } from "./testing/fixtures"

setDefaultTimeout(30_000)

let fake: FakeVmd | null = null

afterEach(async () => {
  await fake?.stop()
  fake = null
})

describe("--compute", () => {
  test("goes into a kyora cloud create as it is: the server checks the name", async () => {
    fake = await startFakePlatform()
    expect((await cli(["create", "--compute", "anything"], { env: platformEnv(fake.url) })).code).toBe(0)
    expect(fake.created.at(-1)!.compute).toBe("anything")
  })

  test("a single kyora-vmd has no compute tiers: refused, nothing sent", async () => {
    fake = await startFakeVmd()
    const refused = await cli(["create", "--compute", "lite"], { env: baseEnv(fake.url) })
    expect(refused.code).toBe(125)
    expect(refused.stderr).toContain("has no compute tiers")
    expect(fake.created).toHaveLength(0)
  })

  test("only create and run take it", async () => {
    fake = await startFakePlatform()
    const refused = await cli(["new", "--compute", "lite"], { env: platformEnv(fake.url) })
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain("--compute")
    expect(fake.created).toHaveLength(0)
  })
})
