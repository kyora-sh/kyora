import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, copyFile, mkdir, readdir, rm } from "node:fs/promises"
import { dirname, join, sep } from "node:path"
import { cliCommand, KYORA_ENTRY, sh, tempDir, UNDER_NATIVE, waitFor, WINDOWS, windowsTool, write } from "./support/fixtures"
import { terminal } from "./support/terminal"

const NEW = "#!/bin/sh\necho 99.0.0\n"
const target = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "apple-darwin" : WINDOWS ? "pc-windows-msvc" : "unknown-linux-musl"}`
const archive = `kyora-${target}.${WINDOWS ? "zip" : "tar.gz"}`
const PROGRAM = WINDOWS ? "kyora.exe" : "kyora"

let root: string
let server: ReturnType<typeof Bun.serve>
let lookups: number
let newest: string
let sums: string

beforeEach(async () => {
  root = await tempDir("update")
  lookups = 0
  newest = "cli-v99.0.0"
  await write(root, "release/kyora", NEW, 0o755)
  if (WINDOWS) await copyFile(windowsTool("fresh"), join(root, "release/kyora.exe"))
  sh(["tar", WINDOWS ? "-acf" : "-czf", join(root, archive), "-C", join(root, "release"), PROGRAM])
  sums = `${"0".repeat(64)}  kyora-other.tar.gz\n${new Bun.CryptoHasher("sha256").update(await Bun.file(join(root, archive)).bytes()).digest("hex")}  ${archive}\n`
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/SHA256SUMS") return new Response(sums)
      if (url.pathname === `/${archive}`) return new Response(Bun.file(join(root, archive)))
      if (url.pathname !== "/releases") return new Response(null, { status: 404 })
      lookups++
      const release = (tag_name: string, extra = {}) => ({ tag_name, draft: false, prerelease: false, assets: ["SHA256SUMS", archive].map((name) => ({ name, browser_download_url: `${url.origin}/${name}` })), ...extra })
      // the CLI's releases sit among the SDKs', a page down
      const pages = [[release("@kyora-sh/sdk@100.0.0"), release("kyora@0.7.1")], [release("cli-v100.0.0", { draft: true }), release("cli-v101.0.0-rc.1", { prerelease: true }), release("cli-v0.0.1"), release(newest)]]
      return Response.json(pages[Number(url.searchParams.get("page")) - 1] ?? [])
    },
  })
})

afterEach(async () => {
  await server.stop(true)
  await rm(root, { recursive: true, force: true })
})

// a PATH of stubs alone: a real package manager on this machine must never run
const env = (extra: Record<string, string | undefined> = {}) => ({ HOME: root, PATH: join(root, "path"), KYORA_UPDATE_URL: `${server.url.origin}/releases`, ...extra })

async function install(path: string): Promise<string> {
  const program = join(root, WINDOWS ? `${path}.exe` : path)
  await mkdir(dirname(program), { recursive: true })
  await copyFile(cliCommand(KYORA_ENTRY)[0]!, program)
  await chmod(program, 0o755)
  return program
}

async function run(program: string, args: string[], extra: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([program, ...args], { env: env(extra), stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

describe.skipIf(!UNDER_NATIVE)("kyora update", () => {
  test("a script install is replaced in place, once the checksum matches", async () => {
    const program = await install(".local/bin/kyora")
    const { stdout: version } = await run(program, ["--version"])
    expect(await run(program, ["update"])).toEqual({ code: 0, stdout: `kyora is now 99.0.0 (was ${version.trim()})\n`, stderr: "" })
    expect((await run(program, ["--version"])).stdout).toBe("99.0.0\n")
    // a running program can be moved on Windows, not replaced: the old one stays until the next update
    expect((await readdir(dirname(program))).sort()).toEqual(WINDOWS ? [".kyora-update-old.exe", PROGRAM] : [PROGRAM])
  })

  test("a kyora-vms link beside it keeps pointing at the updated program", async () => {
    const program = await install("tools/kyora")
    sh(["ln", "-s", "kyora", join(root, "tools/kyora-vms")])
    expect((await run(join(root, "tools/kyora-vms"), ["--version"])).code).toBe(0)
    expect((await run(program, ["update"])).code).toBe(0)
    expect((await run(join(root, "tools/kyora-vms"), ["--version"])).stdout).toBe("99.0.0\n")
  })

  test("a download that does not match its checksum changes nothing", async () => {
    const program = await install("bin/kyora")
    sums = `${"0".repeat(64)}  ${archive}\n`
    const { code, stdout, stderr } = await run(program, ["update"])
    expect({ code, stdout }).toEqual({ code: 125, stdout: "" })
    expect(stderr).toBe(`[kyora] ${archive} does not match its checksum in SHA256SUMS; nothing was changed\n`)
    expect((await run(program, ["--version"])).stdout).not.toBe("99.0.0\n")
    expect(await readdir(dirname(program))).toEqual([PROGRAM])
  })

  test("--check only says what there is", async () => {
    const program = await install("bin/kyora")
    const version = (await run(program, ["--version"])).stdout.trim()
    expect(await run(program, ["update", "--check"])).toEqual({ code: 0, stdout: `kyora 99.0.0 is available (this is ${version}): kyora update\n`, stderr: "" })
    newest = `cli-v${version}`
    for (const args of [["update"], ["update", "--check"]]) expect(await run(program, args)).toEqual({ code: 0, stdout: `kyora ${version} is the newest version\n`, stderr: "" })
    expect((await run(program, ["--version"])).stdout.trim()).toBe(version)
  })

  test("an npm, pnpm or bun install is updated by its package manager", async () => {
    for (const [path, command] of [
      ["lib/node_modules/kyora/node_modules/@kyora-sh/cli-x/bin/kyora", "npm i -g kyora@latest"],
      ["pnpm/global/5/.pnpm/@kyora-sh+cli-x@1.0.0/node_modules/@kyora-sh/cli-x/bin/kyora", "pnpm add -g kyora@latest"],
      [".bun/install/global/node_modules/@kyora-sh/cli-x/bin/kyora", "bun add -g kyora@latest"],
    ] as const) {
      const program = await install(path)
      const [manager] = command.split(" ")
      expect(await run(program, ["update"])).toEqual({ code: 125, stdout: "", stderr: `[kyora] ${command}\n[kyora] ${manager} is not on PATH; update with: ${command}\n` })
      await write(root, `path/${manager}`, `#!/bin/sh\necho "${manager} $*"\nexit 3\n`, 0o755)
      expect(await run(program, ["update"])).toEqual({ code: 3, stdout: `${command}\n`, stderr: `[kyora] ${command}\n` })
    }
  })

  test("a kyora in pnpm's store, which a project may share, is left to the person", async () => {
    for (const store of ["pnpm/store", ".pnpm-store"]) {
      const program = await install(`${store}/v11/links/@kyora-sh/cli-x/1.0.0/5f0c/node_modules/@kyora-sh/cli-x/bin/kyora`)
      expect(await run(program, ["update"])).toEqual({ code: 125, stdout: "", stderr: "[kyora] this kyora is in pnpm's store: update it with pnpm add -g kyora@latest, or in the project that uses it\n" })
    }
  })

  test("a project's own kyora is left to the project", async () => {
    const program = await install("app/node_modules/@kyora-sh/cli-x/bin/kyora")
    await write(root, "app/package.json", "{}")
    const { code, stderr } = await run(program, ["update"])
    expect(code).toBe(125)
    expect(stderr).toMatch(new RegExp(`^\\[kyora\\] this kyora is a dependency of .*\\${sep}app: update it there\n$`))
  })

  test("only a loopback server can stand in for the releases", async () => {
    const program = await install("bin/kyora")
    expect(await run(program, ["update"], { KYORA_UPDATE_URL: "https://example.com/releases" })).toEqual({ code: 125, stdout: "", stderr: "[kyora] KYORA_UPDATE_URL takes a loopback URL\n" })
  })

  test("a terminal hears of a new version once a day, from an earlier command's lookup", async () => {
    // opened afresh each time: Bun 1.4 keeps reading a file as empty once it has seen it missing
    const file = () => Bun.file(join(root, ".local/state/kyora/update-check.json"))
    const show = async (args: string[], extra = {}) => {
      const shown = terminal(args, env({ PATH: "/usr/bin:/bin", ...extra }), root, KYORA_ENTRY)
      expect(await shown.done).toBe(0)
      return shown.output
    }
    const line = "kyora 99.0.0 is available"
    for (const extra of [{ CI: "true" }, { KYORA_NO_UPDATE_NOTIFIER: "1" }]) await show(["--version"], extra)
    await run(cliCommand(KYORA_ENTRY)[0]!, ["--version"])
    expect(await file().exists()).toBe(false)

    expect(await show(["--version"])).not.toContain(line)
    await waitFor(() => lookups === 2, 5_000, "the background lookup")
    let state = { checkedAt: 0, notifiedAt: 0, latest: null }
    for (let tries = 0; tries < 100 && state.latest === null; tries++) {
      await Bun.sleep(20)
      state = await file().json()
    }
    expect(state).toMatchObject({ latest: "99.0.0", notifiedAt: 0 })

    for (const extra of [{ CI: "true" }, { KYORA_NO_UPDATE_NOTIFIER: "1" }]) expect(await show(["--version"], extra)).not.toContain(line)
    expect((await run(cliCommand(KYORA_ENTRY)[0]!, ["--version"])).stderr).toBe("")
    expect(await show(["--version"])).toContain(`[kyora] ${line}`)
    expect(await show(["--version"])).not.toContain(line)

    const yesterday = Date.now() - 25 * 60 * 60 * 1000
    await Bun.write(file(), JSON.stringify({ ...(await file().json()), notifiedAt: yesterday }))
    expect(await show(["--version"])).toContain(line)
    expect(lookups).toBe(2)
  })
})
