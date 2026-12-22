import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, readdir, realpath, rm, symlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import { sh, tempDir } from "../support/fixtures"
import { startRegistry } from "../support/registry"

setDefaultTimeout(120_000)

/** the tarballs scripts/pack.ts made of this version, for every platform */
const packages = process.env.KYORA_TEST_PACKAGES && resolve(process.env.KYORA_TEST_PACKAGES)
const { version } = await Bun.file(join(import.meta.dir, "../../package.json")).json()
const NEXT = "99.0.0"
const TOOLS = ["node", "npm", "npx", "pnpm", "bun", "bunx", "deno"]

describe.skipIf(!packages || process.platform === "win32")("the npm package", () => {
  let root: string
  let releases: ReturnType<typeof Bun.serve>
  beforeAll(async () => {
    root = await realpath(await tempDir("npm"))
    // nothing else on PATH: the tools' own directories may hold a kyora of this machine's
    await mkdir(join(root, "tools"))
    for (const tool of TOOLS) if (Bun.which(tool)) await symlink(Bun.which(tool)!, join(root, "tools", tool))
    releases = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => Response.json(new URL(request.url).searchParams.get("page") === "1" ? [{ tag_name: `cli-v${NEXT}`, draft: false, prerelease: false, assets: [] }] : []),
    })
  })
  afterAll(async () => {
    await releases?.stop(true)
    if (root) await rm(root, { recursive: true, force: true })
  })

  /** a home, a registry and a way to run things in them */
  async function machine(name: string) {
    const home = join(root, name)
    await mkdir(join(home, "tmp"), { recursive: true })
    const registry = await startRegistry(packages!, join(home, "registry"))
    const env = {
      HOME: home,
      TMPDIR: join(home, "tmp"),
      PATH: [...["npm/bin", ".bun/bin", "pnpm", "pnpm/bin"].map((dir) => join(home, dir)), join(root, "tools"), "/usr/bin:/bin"].join(":"),
      NPM_CONFIG_REGISTRY: registry.url,
      NPM_CONFIG_PREFIX: join(home, "npm"),
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
      BUN_INSTALL: join(home, ".bun"),
      PNPM_HOME: join(home, "pnpm"),
      DENO_DIR: join(home, "deno"),
      NO_COLOR: "1",
      KYORA_UPDATE_URL: `${releases.url.origin}/releases`,
    }
    const run = async (cmd: string[], extra: Record<string, string> = {}) => {
      const [program, ...args] = cmd
      const child = Bun.spawn([Bun.which(program!, { PATH: env.PATH }) ?? program!, ...args], { cwd: home, env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      return { code, stdout, stderr }
    }
    return { home, registry, run }
  }

  for (const [manager, install] of [
    ["npm", ["npm", "i", "-g", "kyora"]],
    ["bun", ["bun", "add", "-g", "kyora"]],
    ["pnpm", ["pnpm", "add", "-g", "kyora"]],
  ] as const) {
    test.concurrent.skipIf(!Bun.which(manager))(`${manager} installs this platform's binary alone, and kyora update moves on through ${manager}`, async () => {
      const { home, registry, run } = await machine(manager)
      try {
        const installed = await run([...install])
        expect(installed.code, installed.stdout + installed.stderr).toBe(0)
        for (const bin of ["kyora", "kyora-vms"]) expect(await run([bin, "--version"])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" })
        expect((await run(["kyora-vms", "no-such"])).stderr).toStartWith("[kyora-vms] ")
        const platforms = sh(["find", "-L", home, "-path", "*/@kyora-sh/cli-*/bin/*", "-not", "-path", "*/registry/*"]).split("\n")
        expect(new Set(platforms.map((path) => /cli-[a-z0-9]+-[a-z0-9]+/.exec(path)![0]))).toEqual(new Set([`cli-${process.platform}-${process.arch}`]))

        await registry.release(NEXT)
        // Bun's own copy of the package lists, which older ones trust for five minutes
        if (manager === "bun") sh(["find", join(home, ".bun/install/cache"), "-name", "*.npm", "-delete"])
        const updated = await run(["kyora", "update"])
        expect(updated.stderr).toContain(`[kyora] ${install.join(" ")}@latest\n`)
        expect(updated.code, updated.stdout + updated.stderr).toBe(0)
        for (const bin of ["kyora", "kyora-vms"]) expect((await run([bin, "--version"])).stdout).toBe(`${NEXT}\n`)
      } finally {
        await registry.stop()
      }
    })
  }

  for (const [tool, once, again] of [
    ["npx", ["npx", "--yes", "kyora"], "npx kyora@latest"],
    ["bunx", ["bunx", "kyora"], "bunx kyora@latest"],
    ["pnpm", ["pnpm", "dlx", "kyora"], "pnpm dlx kyora@latest"],
    ["deno", ["deno", "run", "-A", "--no-config", "npm:kyora"], `deno run -A --no-config npm:kyora@${NEXT}`],
  ] as const) {
    test.concurrent.skipIf(!Bun.which(tool))(`${once.slice(0, -1).join(" ")} runs it, and kyora update says how to run a newer one`, async () => {
      const { registry, run } = await machine(`${tool}-once`)
      try {
        const first = await run([...once, "--version"])
        expect({ code: first.code, stdout: first.stdout }, first.stderr).toEqual({ code: 0, stdout: `${version}\n` })
        const update = await run([...once, "update"])
        expect({ code: update.code, stdout: update.stdout }).toEqual({ code: 125, stdout: "" })
        expect(update.stderr).toEndWith(`[kyora] this kyora was fetched to be run, not installed: run ${again}\n`)
        expect((await run([...once, "--version"])).stdout).toBe(`${version}\n`)
      } finally {
        await registry.stop()
      }
    })
  }

  test.concurrent("an install that lacks the platform's package says so", async () => {
    const { home, registry, run } = await machine("missing")
    try {
      expect((await run(["npm", "i", "-g", "kyora"])).code).toBe(0)
      await rm(join(home, "npm/lib/node_modules/kyora/node_modules"), { recursive: true })
      const { code, stderr } = await run(["kyora", "--version"])
      expect(code).toBe(127)
      expect(stderr).toStartWith(`kyora: @kyora-sh/cli-${process.platform}-${process.arch} is not installed.`)
    } finally {
      await registry.stop()
    }
  })

  test("there is a package for every platform the shim names", async () => {
    const names = (await readdir(packages!)).filter((file) => file.endsWith(".tgz")).sort()
    expect(names).toEqual([`kyora-${version}.tgz`, ...["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"].map((platform) => `kyora-sh-cli-${platform}-${version}.tgz`)])
  })
})

describe.skipIf(!packages || process.platform !== "win32")("the npm package on Windows", () => {
  test("runs from Git Bash and under Node, but not from cmd or PowerShell", async () => {
    const root = await realpath(await tempDir("npm"))
    const registry = await startRegistry(packages!, join(root, "registry"))
    // names count in any case here, and the runner sets some of its own
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_config_/i.test(name)))
    const env = { ...inherited, NPM_CONFIG_REGISTRY: registry.url, NPM_CONFIG_PREFIX: join(root, "npm"), NPM_CONFIG_CACHE: join(root, "cache") }
    const run = async (cmd: string[]) => {
      const child = Bun.spawn(cmd, { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      return { code, stdout: stdout.replaceAll("\r", ""), stderr: stderr.replaceAll("\r", "") }
    }
    try {
      const installed = await run([Bun.which("npm")!, "i", "-g", "kyora"])
      expect(installed.code, installed.stdout + installed.stderr).toBe(0)
      const prefix = join(root, "npm").replaceAll("\\", "/")
      for (const cmd of [["C:/Program Files/Git/bin/bash.exe", `${prefix}/kyora`], ["C:/Program Files/Git/bin/bash.exe", `${prefix}/kyora-vms`], ["node", `${prefix}/node_modules/kyora/dist/kyora.js`]]) {
        expect(await run([...cmd, "--version"])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" })
        expect((await run([...cmd, "no-such"])).code).toBe(125)
      }
      // npm's wrappers for these two start /bin/sh, so Windows is pointed to install.ps1
      for (const cmd of [["cmd", "/c", join(root, "npm", "kyora.cmd")], ["pwsh", "-NoProfile", "-File", join(root, "npm", "kyora.ps1")]]) {
        const { stdout, stderr } = await run([...cmd, "--version"])
        expect(stdout).toBe("")
        expect(stderr).toMatch(/cannot find the path|\/bin\/sh/)
      }
    } finally {
      await registry.stop()
      await rm(root, { recursive: true, force: true })
    }
  })
})
