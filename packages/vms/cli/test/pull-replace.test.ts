import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { write } from "./support/fixtures"
import { ID, useScenarios } from "./support/scenario"

const scenario = useScenarios()

test("a pull that breaks off for good keeps the local file, one that arrives replaces it, and neither leaves anything else", async () => {
  const { cwd, env, server, spawn } = await scenario()
  await write(cwd, "out", "new ".repeat(1024))
  const tar = Bun.spawnSync(["tar", "-cf", "-", "out"], { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" } })
  expect(tar.exitCode).toBe(0)
  await write(cwd, "results/out", "mine")
  env.KYORA_VMS_REATTACH_WINDOW_MS = "300"

  let sent = tar.stdout.indexOf("new new ") + 1024
  let downloads = 0
  server.options.intercept = (route) => {
    if (route !== `GET /v1/sandboxes/${ID}/files`) return null
    downloads++
    return new Response(new Uint8Array(tar.stdout.subarray(0, sent)))
  }
  const pull = () => spawn("pull", ID, "out", "--to", "results").done
  expect((await pull()).code).toBe(125)
  expect(downloads).toBeGreaterThan(1)
  expect(await Bun.file(join(cwd, "results/out")).text()).toBe("mine")
  expect(await readdir(join(cwd, "results"))).toEqual(["out"])

  sent = tar.stdout.length
  expect((await pull()).code).toBe(0)
  expect(await Bun.file(join(cwd, "results/out")).text()).toBe("new ".repeat(1024))
  expect(await readdir(join(cwd, "results"))).toEqual(["out"])
})
