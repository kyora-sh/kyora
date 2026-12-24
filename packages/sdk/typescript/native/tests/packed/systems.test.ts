import { $ } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { copyFile, mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { tarballName } from "../../../../../vms/native/scripts/pack.js"
import { SDK } from "../../scripts/pack.js"
import { cleared, surroundings } from "../programs.js"

/** what trial.ts made, and which of the packages with an addon is for this machine */
const packages = process.env.KYORA_TEST_PACKAGES && resolve(process.env.KYORA_TEST_PACKAGES)
const suffix = process.env.KYORA_TEST_PACKAGE ?? `${process.platform}-${process.arch}`
const runtimes = (process.env.KYORA_TEST_RUNTIMES ?? "node,deno").split(",")
/** the folder with a Node 20 for Linux: Debian 10 has none that is new enough */
const node20 = process.env.KYORA_TEST_NODE20

const { version } = await Bun.file(join(import.meta.dir, "../../../package.json")).json()
const works = { by: ["addon"], arch: suffix.split("-")[1], ok: true, exitCode: 7, stdout: "hello\n", chunks: ["stdout", "hello\n"], right: true }

describe.skipIf(!packages)(`the package for ${suffix}`, () => {
  let folder: string
  beforeAll(async () => {
    folder = await realpath(await mkdtemp(join(tmpdir(), "kyora-packed-")))
    await Bun.write(join(folder, "package.json"), "{}")
    await copyFile(join(import.meta.dir, "smoke.mjs"), join(folder, "smoke.mjs"))
    const tarballs = [SDK, `${SDK}-${suffix}`].map((name) => join(packages!, tarballName(name, version)))
    await $`npm install --offline --no-audit --no-fund ${tarballs}`.cwd(folder).quiet()
  }, 120_000)
  afterAll(() => cleared(folder))

  async function smoke(command: string[]) {
    const child = Bun.spawn(command, { cwd: folder, env: surroundings(), stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect({ code, stderr, stdout }).toEqual({ code: 0, stderr: "", stdout: `${JSON.stringify(works)}\n` })
  }

  for (const runtime of runtimes) {
    test(`works on ${runtime} here`, () => smoke([runtime, ...(/deno[^\\/]*$/.test(runtime) ? ["run", "-A"] : []), "smoke.mjs"]), 60_000)
  }

  const containers: Array<[string, string, string[], string]> = [
    ["Debian 10 with Node 20", "debian:10-slim", ["-v", `${node20}:/node20:ro`], "/node20/node"],
    ["Alpine with Node 20", "node:20-alpine", [], "node"],
    ["Alpine with Node 26", "node:26-alpine", [], "node"],
  ]
  describe.skipIf(!suffix.startsWith("linux-"))("in a container", () => {
    for (const [name, image, options, node] of containers) {
      test(name, async () => {
        await $`docker image inspect ${image} || docker pull -q ${image}`.quiet()
        await smoke(["docker", "run", "--rm", "--network", "none", "--read-only", "-v", `${folder}:/app:ro`, "-w", "/app", ...options, image, node, "smoke.mjs"])
      }, 180_000)
    }
  })
})
