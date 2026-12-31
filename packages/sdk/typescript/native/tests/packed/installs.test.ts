import { $ } from "bun"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, readdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startRegistry } from "../../../../../vms/cli/test/support/registry.js"
import { tarballName } from "../../../../../vms/native/scripts/pack.js"
import { SDK } from "../../scripts/pack.js"
import { NAME, cleared, surroundings } from "../programs.js"

/** what trial.ts made */
const packages = process.env.KYORA_TEST_PACKAGES && resolve(process.env.KYORA_TEST_PACKAGES)
/** a folder with what bundlers/package.json names; CI has it on Linux */
const bundlers = process.env.KYORA_TEST_BUNDLERS

const { version } = await Bun.file(join(import.meta.dir, "../../../package.json")).json()
const mine = NAME.slice(NAME.indexOf("/") + 1)
const said = (by: "addon" | "fetch") => ({ code: 0, stderr: "", stdout: `${JSON.stringify({ by: [by], arch: process.arch, ok: true, exitCode: 7, stdout: "hello\n", chunks: ["stdout", "hello\n"], right: true })}\n` })

async function run(cwd: string, command: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([Bun.which(command[0]!) ?? command[0]!, ...command.slice(1)], { cwd, env: { ...surroundings(), NO_COLOR: "1", ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

describe.skipIf(!packages)("an install of the SDK", () => {
  let root: string
  let registry: Awaited<ReturnType<typeof startRegistry>>
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "kyora-installs-")))
    registry = await startRegistry(packages!, join(root, "registry"))
  })
  afterAll(async () => {
    await registry?.stop()
    if (root) await cleared(root)
  })

  /** a project of its own, and what runs commands in it */
  async function project(name: string, files: Record<string, unknown> = {}) {
    const dir = join(root, name.replace(/\W+/g, "-"))
    const env = {
      NPM_CONFIG_REGISTRY: registry.url,
      PNPM_CONFIG_REGISTRY: registry.url,
      NPM_CONFIG_CACHE: join(dir, ".cache/npm"),
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
      BUN_INSTALL_CACHE_DIR: join(dir, ".cache/bun"),
      PNPM_HOME: join(dir, ".cache/pnpm"),
      XDG_DATA_HOME: join(dir, ".cache/data"),
      XDG_CACHE_HOME: join(dir, ".cache/more"),
      DENO_DIR: join(dir, ".cache/deno"),
    }
    await mkdir(dir)
    for (const [file, text] of Object.entries({ "package.json": { private: true, dependencies: { [SDK]: version } }, ...files })) await Bun.write(join(dir, file), JSON.stringify(text))
    await copyFile(join(import.meta.dir, "smoke.mjs"), join(dir, "smoke.mjs"))
    const done = async (...command: string[]) => {
      const { code, stdout, stderr } = await run(dir, command, env)
      expect(code, stdout + stderr).toBe(0)
    }
    /** the packages with an addon that are there, wherever the manager keeps them */
    const there = () => [...new Set([...new Bun.Glob("**/node_modules/@kyora-sh/sdk-*/package.json").scanSync({ cwd: dir, dot: true })].map((file) => /sdk-\w+-\w+/.exec(file)![0]))]
    return { done, there, run: (...command: string[]) => run(dir, command, env) }
  }

  const managers: Array<[string, string[], string[]]> = [
    ["npm", ["npm", "install"], ["--omit=optional"]],
    ["pnpm", ["pnpm", "install"], ["--no-optional"]],
    ["bun", ["bun", "install"], ["--omit=optional"]],
  ]
  for (const [manager, install, without] of managers) {
    test.concurrent.skipIf(!Bun.which(manager))(`${manager} brings this platform's addon alone, and Node uses it`, async () => {
      const { done, there, run } = await project(manager)
      await done(...install)
      expect(there()).toEqual([mine])
      expect(await run("node", "smoke.mjs")).toEqual(said("addon"))
      expect(await run("bun", "smoke.mjs")).toEqual(said("fetch"))
    }, 120_000)

    test.concurrent.skipIf(!Bun.which(manager))(`${[...install, ...without].join(" ")} leaves the SDK on fetch, silently`, async () => {
      const { done, there, run } = await project(`${manager} without`)
      await done(...install, ...without)
      expect(there()).toEqual([])
      expect(await run("node", "smoke.mjs")).toEqual(said("fetch"))
    }, 120_000)
  }

  for (const nodeLinker of ["pnp", "node-modules"]) {
    test.concurrent.skipIf(!Bun.which("yarn"))(`Yarn brings this platform's addon alone, and Node uses it, linker: ${nodeLinker}`, async () => {
      const settings = { nodeLinker, npmRegistryServer: registry.url, unsafeHttpWhitelist: ["127.0.0.1"], enableImmutableInstalls: false, enableTelemetry: false, globalFolder: ".cache/yarn" }
      const { done, there, run } = await project(`yarn ${nodeLinker}`, { ".yarnrc.yml": settings })
      await done("yarn", "install")
      expect(there()).toEqual([mine])
      expect(await run("yarn", "node", "smoke.mjs")).toEqual(said("addon"))
    }, 120_000)
  }

  for (const nodeModulesDir of ["auto", "none"]) {
    test.concurrent.skipIf(!Bun.which("deno"))(`Deno uses the addon, node_modules: ${nodeModulesDir}`, async () => {
      const { done, run } = await project(`deno ${nodeModulesDir}`, { "package.json": {}, "deno.json": { nodeModulesDir, imports: { [SDK]: `npm:${SDK}@${version}` } } })
      await done("deno", "install")
      expect(await run("deno", "run", "-A", "smoke.mjs")).toEqual(said("addon"))
      // what a program was not allowed is never asked for
      const less = await run("deno", "run", "--allow-net", "--allow-env", "--allow-read", "smoke.mjs")
      expect(less).toEqual(said("fetch"))
    }, 120_000)
  }

  test.concurrent("a lockfile made on another platform brings this one's addon", async () => {
    const { done, there, run } = await project("lockfile")
    const [os, cpu] = mine === "sdk-win32-arm64" ? ["linux", "x64"] : ["win32", "arm64"]
    await done("npm", "install", "--package-lock-only", `--os=${os}`, `--cpu=${cpu}`)
    await done("npm", "ci")
    expect(there()).toEqual([mine])
    expect(await run("node", "smoke.mjs")).toEqual(said("addon"))
  }, 120_000)
})

describe.skipIf(!packages || !bundlers)("a bundle with the SDK", () => {
  let alone: string
  beforeAll(async () => {
    alone = await mkdtemp(join(tmpdir(), "kyora-alone-"))
    const tarballs = [SDK, NAME].map((name) => join(packages!, tarballName(name, version)))
    await $`npm install --offline --no-save --no-audit --no-fund ${tarballs}`.cwd(bundlers!).quiet()
    await copyFile(join(import.meta.dir, "smoke.mjs"), join(bundlers!, "smoke.mjs"))
  }, 120_000)
  afterAll(() => cleared(alone))

  for (const [format, near] of [["esm", "addon"], ["cjs", "fetch"]] as const) {
    test(`from esbuild, as ${format}`, async () => {
      const name = `bundle.${format === "esm" ? "mjs" : "cjs"}`
      // top-level await has no place in CommonJS
      const program = await Bun.file(join(bundlers!, "smoke.mjs")).text()
      const [imports, rest] = [program.match(/^import .*$/gm)!.join("\n"), program.replace(/^import .*$/gm, "")]
      await Bun.write(join(bundlers!, "wrapped.mjs"), `${imports}\nvoid (async () => {${rest}})()\n`)
      const built = await run(bundlers!, ["npx", "--no-install", "esbuild", "wrapped.mjs", "--bundle", "--platform=node", `--format=${format}`, `--outfile=${name}`, "--log-level=warning"])
      expect(built).toEqual({ code: 0, stdout: "", stderr: "" })
      expect(await run(bundlers!, ["node", name])).toEqual(said(near))
      await copyFile(join(bundlers!, name), join(alone, name))
      expect(await run(alone, ["node", name])).toEqual(said("fetch"))
    }, 60_000)
  }

  for (const [bundler, flag] of [["Turbopack", "--turbopack"], ["webpack", "--webpack"]]) {
    test(`from Next.js with ${bundler}`, async () => {
      const app = join(bundlers!, `next-${bundler}`)
      const program = (await Bun.file(join(bundlers!, "smoke.mjs")).text()).replace("console.log(JSON.stringify(", "const answer = (JSON.stringify(")
      const [imports, rest] = [program.match(/^import .*$/gm)!.join("\n"), program.replace(/^import .*$/gm, "")]
      await Bun.write(join(app, "app/api/route.js"), `${imports}\nexport const dynamic = "force-dynamic"\nexport async function GET() {${rest}\nreturn new Response(answer)\n}\n`)
      await Bun.write(join(app, "package.json"), "{}")
      await Bun.write(join(app, "next.config.mjs"), `export default { turbopack: { root: ${JSON.stringify(bundlers)} }, outputFileTracingRoot: ${JSON.stringify(bundlers)} }`)
      const env = { NEXT_TELEMETRY_DISABLED: "1", NODE_ENV: "production" }
      const built = await run(app, ["npx", "--no-install", "next", "build", flag!], env)
      expect(built.code, built.stdout + built.stderr).toBe(0)
      expect(built.stdout + built.stderr).not.toMatch(/warn/i)
      const port = 20_000 + Math.floor(Math.random() * 20_000)
      const server = Bun.spawn(["node", join(bundlers!, "node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)], { cwd: app, env: { ...surroundings(), ...env }, stdout: "pipe", stderr: "pipe" })
      try {
        let answer: Response | undefined
        for (let i = 0; i < 100 && !answer; i++) answer = await fetch(`http://127.0.0.1:${port}/api`).catch(() => void Bun.sleepSync(200))
        // Next.js puts a fetch of its own before the runtime's
        expect(await answer?.text()).toBe(said("fetch").stdout.trim())
      } finally {
        server.kill()
        await server.exited
      }
      expect(await new Response(server.stderr).text()).toBe("")
    }, 180_000)
  }
})

test.skipIf(!packages)("there is a package for every platform", async () => {
  const names = (await readdir(packages!)).filter((file) => file.endsWith(".tgz")).sort()
  expect(names).toEqual([SDK, ...["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"].map((suffix) => `${SDK}-${suffix}`)].map((name) => tarballName(name, version)).sort())
})
