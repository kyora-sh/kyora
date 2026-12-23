import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, parse, resolve } from "node:path"
import { removeTree } from "../support/fake-vmd"
import { sh, tempDir, write } from "../support/fixtures"

setDefaultTimeout(60_000)

const WINDOWS = process.platform === "win32"
/** the release's archives; elsewhere than on Windows a small script stands in for the binary without them */
const archives = process.env.KYORA_TEST_ARCHIVES && resolve(process.env.KYORA_TEST_ARCHIVES)
const native = join(import.meta.dir, "../../../native")
const target = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${WINDOWS ? "pc-windows-msvc" : process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`
const archive = `kyora-${target}.${WINDOWS ? "zip" : "tar.gz"}`
const program = WINDOWS ? "kyora.exe" : "kyora"
/** Path in PowerShell, PATH in Git Bash; a second one in other letters would win or lose by chance */
const PATH = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
const shells = (WINDOWS ? ["powershell", "pwsh"] : ["sh", "dash", "bash", "busybox"]).filter((shell) => Bun.which(shell))
/** on an ARM machine Windows PowerShell also runs as a program of the other two kinds, which Windows tells of another machine: as x64 when an x64 program starts it */
const EMULATED: Record<string, string[]> = WINDOWS && process.arch === "arm64"
  ? {
      "powershell for x64": [join(process.env.KYORA_TEST_NODE_X64 ?? "", "node.exe"), "-e", "process.exit(require('child_process').spawnSync('powershell', process.argv.slice(1), { stdio: 'inherit' }).status ?? 1)", "--"],
      "powershell for x86": ["C:\\Windows\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe"],
    }
  : {}
shells.push(...Object.keys(EMULATED))

let root: string
let home: string
let server: ReturnType<typeof Bun.serve>
let requests: string[]
let sums: string
let pages: string[][]

beforeEach(async () => {
  root = await realpath(await tempDir("install"))
  home = join(root, "home dir")
  await mkdir(join(root, "tmp"), { recursive: true })
  await mkdir(home)
  requests = []
  // the CLI's releases sit among the other packages', a page down
  pages = [["@kyora-sh/sdk@100.0.0", "pypi/kyora@100.0.0", "kyora@0.7.1"], ["cli-v101.0.0-rc.1", "cli-v2.9.9", "cli-v2.10.0", "cli-v0.9.0"]]
  const file = archives ? join(archives, archive) : join(root, archive)
  if (!archives && !WINDOWS) {
    await write(root, "release/kyora", "#!/bin/sh\necho new\n", 0o755)
    sh(["tar", "-czf", file, "-C", join(root, "release"), "kyora"])
  }
  sums = `${"0".repeat(64)}  kyora-other.tar.gz\n${new Bun.CryptoHasher("sha256").update(await Bun.file(file).bytes()).digest("hex")}  ${archive}\n`
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname, search, searchParams } = new URL(request.url)
      requests.push(pathname + search)
      if (pathname === "/") return Response.json((pages[Number(searchParams.get("page")) - 1] ?? []).map((tag_name) => ({ tag_name, body: 'notes with "tag_name": "cli-v999.0.0" in them', draft: false, prerelease: tag_name.includes("rc") })))
      if (pathname === "/download/cli-v2.10.0/SHA256SUMS" || pathname === "/download/cli-v0.9.0/SHA256SUMS") return new Response(sums)
      if (pathname === `/download/cli-v2.10.0/${archive}` || pathname === `/download/cli-v0.9.0/${archive}`) return new Response(Bun.file(file))
      return new Response(null, { status: 404 })
    },
  })
})

afterEach(async () => {
  await server.stop(true)
  await removeTree(root)
})

const dir = () => join(home, ".local", "bin")
const installed = () => Bun.file(join(dir(), program))
/** what the script leaves behind when it changes nothing */
const nothing = async () => {
  expect(await readdir(join(root, "tmp"))).toEqual([])
  expect((await readdir(dir()).catch(() => [])).filter((name) => name !== program)).toEqual([])
}

/** what PowerShell runs first on an ARM machine: it leaves out the modules of GitHub's runner, which Windows PowerShell there searches for 22 seconds at every start */
const OWN_MODULES = process.arch === "arm64" ? "$env:PSModulePath = $PSHOME + '\\Modules'; " : ""

/** the script through a pipe, as its first line says to run it */
async function install(env: Record<string, string> = {}, shell = shells[0]!, script?: string) {
  const text = script ?? (await Bun.file(join(native, WINDOWS ? "install.ps1" : "install.sh")).text())
  const cmd = WINDOWS ? [...(EMULATED[shell] ?? [shell]), "-NoProfile", "-NonInteractive", "-Command", `${OWN_MODULES}[Console]::In.ReadToEnd() | Invoke-Expression`] : shell === "busybox" ? [shell, "sh"] : [shell]
  const base = WINDOWS ? { ...(process.env as Record<string, string>), USERPROFILE: home, TEMP: join(root, "tmp"), TMP: join(root, "tmp") } : { HOME: home, TMPDIR: join(root, "tmp"), PATH: "/usr/bin:/bin" }
  const child = Bun.spawn([Bun.which(cmd[0]!)!, ...cmd.slice(1)], { cwd: root, env: { ...base, KYORA_INSTALL_URL: server.url.origin, ...env }, stdin: Buffer.from(text), stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout: stdout.replaceAll("\r", ""), stderr: stderr.replaceAll("\r", "") }
}

describe.skipIf(WINDOWS && !archives)("the install script", () => {
  for (const shell of shells) {
    test(`in ${shell}, installs the newest release of the CLI and says how to get it on PATH`, async () => {
      const { code, stdout, stderr } = await install({}, shell)
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
      expect(stdout).toStartWith(`downloading kyora 2.10.0\nkyora 2.10.0 is installed: ${join(dir(), program)}\n${dir()} is not on your PATH.`)
      expect(sh([join(dir(), program), "--version"])).toMatch(/^(new|\d+\.\d+\.\d+)$/)
      expect(requests).toEqual(["/?per_page=100&page=1", "/?per_page=100&page=2", "/download/cli-v2.10.0/SHA256SUMS", `/download/cli-v2.10.0/${archive}`])
      await nothing()
    })

    test(`in ${shell}, a download that does not match its checksum changes nothing`, async () => {
      await write(dir(), program, "old", 0o755)
      sums = `${"0".repeat(64)}  ${archive}\n`
      const { code, stdout, stderr } = await install({}, shell)
      expect(code).toBe(1)
      expect(stdout).toBe("downloading kyora 2.10.0\n")
      expect(stderr.replace(/\s+/g, " ")).toContain(`kyora: ${archive} does not match its checksum in SHA256SUMS; nothing was installed`)
      expect(await installed().text()).toBe("old")
      await nothing()
    })
  }

  test("replaces an older kyora, and is quiet when the directory is on PATH", async () => {
    await write(dir(), program, "old", 0o755)
    const { code, stdout } = await install({ [PATH]: `${dir()}${WINDOWS ? ";" : ":"}${WINDOWS ? process.env[PATH] : "/usr/bin:/bin"}` })
    expect(code).toBe(0)
    expect(stdout).toBe(`downloading kyora 2.10.0\nkyora 2.10.0 is installed: ${join(dir(), program)}\n`)
    expect(await installed().text()).not.toBe("old")
  })

  test.skipIf(!WINDOWS)("replaces a kyora that runs, and another while that one still does", async () => {
    await mkdir(dir(), { recursive: true })
    const running: Array<ReturnType<typeof Bun.spawn>> = []
    try {
      for (let round = 0; round < 2; round++) {
        await rm(join(dir(), program), { force: true })
        await copyFile(process.execPath, join(dir(), program))
        running.push(Bun.spawn([join(dir(), program), "-e", "console.log(1); setTimeout(() => {}, 60_000)"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" }))
        await (running.at(-1)!.stdout as ReadableStream<Uint8Array>).getReader().read()
        const { code, stderr } = await install()
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
        expect(sh([join(dir(), program), "--version"])).toMatch(/^\d+\.\d+\.\d+$/)
        expect(await readdir(dir())).toHaveLength(round + 2)
      }
    } finally {
      for (const child of running) child.kill()
      await Promise.all(running.map((child) => child.exited))
    }
    expect((await install()).code).toBe(0)
    expect(await readdir(dir())).toEqual([program])
  })

  test("KYORA_VERSION installs that version without a lookup, and one that does not exist changes nothing", async () => {
    expect((await install({ KYORA_VERSION: "0.9.0" })).stdout).toStartWith("downloading kyora 0.9.0\nkyora 0.9.0 is installed: ")
    expect(requests).toEqual(["/download/cli-v0.9.0/SHA256SUMS", `/download/cli-v0.9.0/${archive}`])
    const { code, stderr } = await install({ KYORA_VERSION: "3.0.0" })
    expect(code).toBe(1)
    expect(stderr.replace(/\s+/g, " ")).toContain("kyora: cannot download SHA256SUMS of kyora 3.0.0")
    await nothing()
  })

  test.skipIf(!WINDOWS)("a release from before this machine had a build says so, and the archive of another one is left alone", async () => {
    sums = sums.replace(archive, `kyora-${process.arch === "arm64" ? "x86_64" : "aarch64"}-pc-windows-msvc.zip`)
    const { code, stderr } = await install()
    expect(code).toBe(1)
    expect(stderr.replace(/\s+/g, " ")).toContain(`kyora: kyora 2.10.0 has no build for Windows ${process.arch === "arm64" ? "ARM64" : "AMD64"}; nothing was installed`)
    expect(requests).toEqual(["/?per_page=100&page=1", "/?per_page=100&page=2", "/download/cli-v2.10.0/SHA256SUMS"])
    await nothing()
  })

  test("says so when no release holds the CLI, and when only another server is named", async () => {
    pages = [["@kyora-sh/sdk@100.0.0"]]
    const none = await install()
    expect({ code: none.code, stdout: none.stdout }).toEqual({ code: 1, stdout: "" })
    expect(none.stderr.replace(/\s+/g, " ")).toContain("kyora: found no release of the CLI")
    const other = await install({ KYORA_INSTALL_URL: "https://example.com" })
    expect(other.code).toBe(1)
    expect(other.stderr.replace(/\s+/g, " ")).toContain("kyora: KYORA_INSTALL_URL takes http://127.0.0.1:<port>")
    expect(await installed().exists()).toBe(false)
  })

  test.each(WINDOWS ? ["Windows x86", "Windows ARM"] : ["Linux armv7l", "Linux i686", "Linux riscv64", "FreeBSD amd64"])("%s, which has no build, is named before anything is downloaded", async (platform) => {
    if (!WINDOWS) await write(root, "path/uname", `#!/bin/sh\necho ${platform}\n`, 0o755)
    // set inside PowerShell: Windows gives a program its own values of these variables
    const script = WINDOWS ? `$env:PROCESSOR_ARCHITEW6432 = ""\n$env:PROCESSOR_ARCHITECTURE = "${platform.split(" ")[1]}"\n${await Bun.file(join(native, "install.ps1")).text()}` : undefined
    const { code, stderr } = await install(WINDOWS ? {} : { PATH: `${join(root, "path")}:/usr/bin:/bin` }, shells[0]!, script)
    expect(code).toBe(1)
    expect(stderr.replace(/\s+/g, " ")).toContain(`kyora: there is no build for ${platform}`)
    expect(requests).toEqual([])
  })

  test.skipIf(WINDOWS)("Git Bash is pointed to PowerShell", async () => {
    await write(root, "path/uname", "#!/bin/sh\necho MINGW64_NT-10.0-26200-ARM64 x86_64\n", 0o755)
    const { code, stderr } = await install({ PATH: `${join(root, "path")}:/usr/bin:/bin` })
    expect({ code, stderr }).toEqual({ code: 1, stderr: "kyora: on Windows, run this in PowerShell: irm https://kyora.sh/install.ps1 | iex\n" })
    expect(requests).toEqual([])
  })
})

describe.skipIf(!WINDOWS || !archives)("install.ps1", () => {
  test.each(Object.keys(EMULATED))("%s is told of another machine than this one", async (shell) => {
    const { code, stdout } = await install({}, shell, "$env:PROCESSOR_ARCHITECTURE; exit 3")
    expect({ code, stdout }).toEqual({ code: 3, stdout: shell.endsWith("x64") ? "AMD64\n" : "x86\n" })
  })

  /** the script with something else around its last move */
  const lastMove = async (around: (move: string) => string) => {
    const move = "Move-Item $fresh $program"
    const parts = (await Bun.file(join(native, "install.ps1")).text()).split(move)
    expect(parts).toHaveLength(2)
    return parts.join(around(move))
  }

  for (const shell of shells) {
    test(`in ${shell}, the older kyora is back when the new one cannot take its place`, async () => {
      await mkdir(dir(), { recursive: true })
      await copyFile(process.execPath, join(dir(), program))
      // open elsewhere at that moment and for a second after it, as a virus scanner has a new program
      const script = await lastMove((move) => `$open = [IO.File]::Open($fresh, "Open", "Read", "Read"); try { ${move} } catch { $later = New-Object Threading.CancellationTokenSource 1000; [void]$later.Token.Register([Delegate]::CreateDelegate([Action], $open, "Dispose")); throw }`)
      const { code, stdout, stderr } = await install({}, shell, script)
      expect({ code, stdout }).toEqual({ code: 1, stdout: "downloading kyora 2.10.0\n" })
      expect(stderr.replace(/[\s|]+/g, " ")).toContain("being used by another process")
      expect(sh([join(dir(), program), "--version"]).trim()).toBe(Bun.version)
      await nothing()
    })
  }

  test.each(shells)("in %s, waits for programs that are open elsewhere for a moment", async (shell) => {
    await write(dir(), program, "old", 0o755)
    const hold = (file: string, name: string) => `if (-not $global:${name}) { $global:${name} = [IO.File]::Open(${file}, "Open", "Read", "Read"); $global:${name}Later = New-Object Threading.CancellationTokenSource 1000; [void]$global:${name}Later.Token.Register([Delegate]::CreateDelegate([Action], $global:${name}, "Dispose")) }; `
    const first = 'Move-Item (Join-Path $tmp "kyora.exe") $fresh'
    // the last move fails with the new one held, and putting the old one back with that one held
    const parts = (await lastMove((move) => hold("$fresh", "heldNew") + hold("$old", "heldOld") + move)).split(first)
    expect(parts).toHaveLength(2)
    const { code, stderr } = await install({}, shell, parts.join(hold('(Join-Path $tmp "kyora.exe")', "heldUnpacked") + first))
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(sh([join(dir(), program), "--version"])).toMatch(/^\d+\.\d+\.\d+$/)
  })

  // the runner has its temporary folder on C: and the repository on D:
  const drive = parse(import.meta.dir).root
  test.skipIf(drive === parse(tmpdir()).root)("the temporary folder may be on another drive, and the last move is still a rename", async () => {
    const elsewhere = await mkdtemp(join(drive, "kyora-temp-"))
    try {
      await write(dir(), program, "old", 0o755)
      // between drives a move is a copy, which can stop halfway
      const script = await lastMove((move) => `if ((Split-Path -Qualifier $fresh) -ne (Split-Path -Qualifier $program)) { throw "the last move is a copy" }; ${move}`)
      const { code, stderr } = await install({ TEMP: elsewhere, TMP: elsewhere }, shells[0], script)
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
      expect(sh([join(dir(), program), "--version"])).toMatch(/^\d+\.\d+\.\d+$/)
      expect(await readdir(elsewhere)).toEqual([])
      await nothing()
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
    }
  })
})

describe.skipIf(WINDOWS)("install.sh", () => {
  test("a script that arrives in part runs nothing", async () => {
    const text = await Bun.file(join(native, "install.sh")).text()
    const body = text.indexOf("main() {")
    for (const end of [text.indexOf("fetch() {"), body, body + 400, text.indexOf('mv -f "$fresh"'), text.lastIndexOf("main")]) await install({}, "sh", text.slice(0, end))
    expect(requests).toEqual([])
    expect(await readdir(home)).toEqual([])
  })

  test("a link that npm made is left alone", async () => {
    await mkdir(dir(), { recursive: true })
    await symlink("../lib/node_modules/kyora/dist/kyora.js", join(dir(), "kyora"))
    const { code, stderr } = await install()
    expect(code).toBe(1)
    expect(stderr).toBe(`kyora: ${dir()}/kyora is a link to ../lib/node_modules/kyora/dist/kyora.js, from another install: remove that first (npm rm -g kyora)\n`)
    expect(requests).toEqual([])
  })

  test("names another kyora that comes first on PATH", async () => {
    await write(root, "path/kyora", "#!/bin/sh\n", 0o755)
    const { stdout } = await install({ PATH: `${join(root, "path")}:${dir()}:/usr/bin:/bin` })
    expect(stdout).toEndWith(`another kyora comes first on your PATH: ${join(root, "path/kyora")}\n`)
  })

  test("a binary that does not run here changes nothing", async () => {
    await write(root, "bad/kyora", "#!/bin/sh\nexit 1\n", 0o755)
    const bad = join(root, "bad.tar.gz")
    sh(["tar", "-czf", bad, "-C", join(root, "bad"), "kyora"])
    const text = (await Bun.file(join(native, "install.sh")).text()).replace('tar -xzf "$tmp/$archive"', `tar -xzf '${bad}'`)
    const { code, stderr } = await install({}, "sh", text)
    expect({ code, stderr }).toEqual({ code: 1, stderr: "kyora: kyora 2.10.0 does not run on this machine; nothing was installed\n" })
    expect(await installed().exists()).toBe(false)
    await nothing()
  })

  test.skipIf(!Bun.which("wget"))("wget does where there is no curl", async () => {
    await mkdir(join(root, "path"))
    for (const tool of ["wget", "uname", "tr", "sed", "sort", "tail", "mktemp", "rm", "awk", "cut", "tar", "gzip", "mkdir", "cp", "chmod", "mv", "sha256sum", "shasum", "perl", "readlink", "sh"]) {
      const path = Bun.which(tool)
      if (path) await symlink(path, join(root, "path", tool))
    }
    const { code, stderr } = await install({ PATH: join(root, "path") })
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(await installed().exists()).toBe(true)
  })
})
