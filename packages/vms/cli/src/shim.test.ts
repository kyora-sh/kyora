import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { copyFile, mkdir, rm, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { launcher } from "../scripts/launcher"
import { tempDir, waitFor, write } from "../test/support/fixtures"

setDefaultTimeout(30_000)

const SYSTEM = "/usr/bin:/bin"
const NODE = Bun.which("node")!
const platform = `@kyora-sh/cli-${process.platform}-${process.arch}`
/** a runtime without execve, which goes on only when the binary it started has been up for a while */
const WITHOUT_EXECVE = `data:text/javascript,${encodeURIComponent(`
import process from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
delete globalThis.process.execve
const { spawn } = process
process.spawn = (...args) => {
  const child = spawn(...args)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
  return child
}
syncBuiltinESMExports()
`)}`

/** Node.js that takes itself for another system's */
const as = (platform: string, arch: string) => [NODE, "--import", `data:text/javascript,${encodeURIComponent(`for (const [name, value] of Object.entries(${JSON.stringify({ platform, arch })})) Object.defineProperty(process, name, { value })`)}`]

/**
 * Stands in for the binary: `signals` prints every one it gets within a second (a shell's trap would merge two quick
 * ones), `die` ends by one, anything else is echoed.
 */
const BINARY = `#!/bin/sh
case "$1" in
  signals) exec python3 -c '
import os, select, signal, time
r, w = os.pipe()
os.set_blocking(w, False)
signal.set_wakeup_fd(w)
for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    if signal.getsignal(s) != signal.SIG_IGN:
        signal.signal(s, lambda *_: None)
print("ready", flush=True)
got, end = [], time.monotonic() + 1
while (left := end - time.monotonic()) > 0:
    if select.select([r], [], [], left)[0]:
        got += [signal.Signals(n).name for n in os.read(r, 64)]
print(*got, flush=True)
os._exit(9)' ;;
  die) kill -TERM $$; sleep 5 ;;
  *) printf '<%s>' "$@"; exit 7 ;;
esac
`

let root: string
beforeAll(async () => {
  root = await tempDir("shim")
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "shim.ts")], target: "node", minify: true })
  for (const name of ["kyora", "kyora-vms"]) await write(root, `${name}.js`, `${launcher(name)}\n${await built.outputs[0]!.text()}`, 0o755)
})
afterAll(() => rm(root, { recursive: true, force: true }))

/** an installed kyora: its package at `pkg`, the platform's at `binary` (none when undefined), both bins linked in bin/ */
async function install(name: string, pkg: string, binary?: string): Promise<string> {
  const at = join(root, name)
  await write(at, `${pkg}/package.json`, '{"name":"kyora","type":"module"}')
  await mkdir(join(at, pkg, "dist"))
  await mkdir(join(at, "bin"))
  for (const bin of ["kyora", "kyora-vms"]) {
    await copyFile(join(root, `${bin}.js`), join(at, pkg, "dist", `${bin}.js`))
    await symlink(join("..", pkg, "dist", `${bin}.js`), join(at, "bin", bin))
  }
  if (binary) await write(at, `${binary}/bin/kyora`, BINARY, 0o755)
  return join(at, "bin")
}

async function run(cmd: string[], env: Record<string, string> = {}, cwd = root) {
  const child = Bun.spawn(cmd, { cwd, env: { PATH: SYSTEM, HOME: root, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

describe("kyora", () => {
  test("runs the platform's binary with no JavaScript runtime, from every layout a package manager makes", async () => {
    const nested = await install("npm", "lib/node_modules/kyora", `lib/node_modules/kyora/node_modules/${platform}`)
    const flat = await install("flat dir", "node_modules/kyora", `node_modules/${platform}`)
    const store = await install("pnpm", ".pnpm/kyora@1/node_modules/kyora", `.pnpm/kyora@1/node_modules/${platform}`)
    const linked = join(dirname(store), "node_modules/kyora")
    await mkdir(dirname(linked))
    await symlink("../.pnpm/kyora@1/node_modules/kyora", linked)
    for (const program of [join(nested, "kyora"), join(flat, "kyora"), join(store, "kyora"), join(linked, "dist/kyora.js")]) {
      expect(await run([program, "two words", "", "$HOME"])).toEqual({ code: 7, stdout: "<two words><><$HOME>", stderr: "" })
    }
    expect((await run(["kyora", "a"], { PATH: nested })).stdout).toBe("<a>")
    expect((await run(["./kyora", "a"], {}, flat)).stdout).toBe("<a>")
  })

  test("takes the shell's place: signals and nohup are the binary's own", async () => {
    const bin = await install("signals", "node_modules/kyora", `node_modules/${platform}`)
    const child = Bun.spawn(["nohup", join(bin, "kyora"), "signals"], { cwd: root, env: { PATH: SYSTEM }, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
    const out = output(child.stdout)
    await waitFor(() => out.text.includes("ready"))
    child.kill("SIGHUP")
    child.kill("SIGTERM")
    expect(await child.exited).toBe(9)
    await out.done
    expect(out.text).toBe("ready\nSIGTERM\n")
  })

  test("an empty PATH still means the system's readlink and uname", async () => {
    const bin = await install("no-path", "lib/node_modules/kyora", "lib/node_modules/kyora/node_modules/" + platform)
    for (const tool of ["readlink", "uname"]) await write(root, `no-path/here/${tool}`, "#!/bin/sh\necho wrong\n", 0o755)
    expect(await run([join(bin, "kyora"), "a"], { PATH: "" }, join(root, "no-path/here"))).toEqual({ code: 7, stdout: "<a>", stderr: "" })
  })

  test("finds a binary hoisted further up through Node or Bun", async () => {
    const bin = await install("hoisted", "node_modules/other/node_modules/kyora", `node_modules/${platform}`)
    expect(await run([join(bin, "kyora"), "a"], { PATH: `${dirname(NODE)}:${SYSTEM}` })).toEqual({ code: 7, stdout: "<a>", stderr: "" })
  })

  test("says what is missing when the platform's package is not there", async () => {
    const bin = await install("missing", "node_modules/kyora")
    const { code, stdout, stderr } = await run([join(bin, "kyora"), "--version"], { PATH: `${dirname(NODE)}:${SYSTEM}` })
    expect({ code, stdout }).toEqual({ code: 127, stdout: "" })
    expect(stderr).toStartWith(`kyora: ${platform} is not installed.`)
  })
})

/** a kyora with these packages of Windows' beside it, whose binaries say which they are */
async function onWindows(name: string, installed: string[]) {
  const bin = await install(name, "node_modules/kyora")
  for (const kind of installed) await write(root, `${name}/node_modules/@kyora-sh/cli-win32-${kind}/bin/kyora.exe`, `#!/bin/sh\necho ${kind} "$@"\n`, 0o755)
  return bin
}

/** a PATH where `uname -sm` answers this */
async function saying(name: string, uname: string) {
  await write(root, `${name}/uname`, `#!/bin/sh\necho '${uname}'\n`, 0o755)
  return join(root, name)
}

const MISSING = "needs Bun 1.2.19 or later, or Node.js 22.15 or later, on PATH"

describe("which Windows binary runs", () => {
  const ARM = "MINGW64_NT-10.0-26200-ARM64 x86_64"
  const X64 = "MINGW64_NT-10.0-26100 x86_64"
  for (const [uname, installed, runs] of [
    [ARM, ["arm64"], "arm64"],
    [ARM, ["x64"], "x64"],
    [ARM, ["arm64", "x64"], "arm64"],
    ["MSYS_NT-10.0-26200-ARM64 x86_64", ["arm64"], "arm64"],
    [X64, ["x64"], "x64"],
    [X64, ["arm64", "x64"], "x64"],
    [X64, ["arm64"], undefined],
  ] as Array<[string, string[], string?]>) {
    test(`in Git Bash that says ${uname}, with ${installed.join(" and ")} installed and no JavaScript runtime`, async () => {
      const name = `bash ${uname} ${installed.join()}`
      const bin = await onWindows(name, installed)
      const ran = await run([join(bin, "kyora"), "a"], { PATH: await saying(`${name}/path`, uname) })
      expect(ran).toEqual(runs ? { code: 0, stdout: `${runs} a\n`, stderr: "" } : { code: 127, stdout: "", stderr: `kyora: ${MISSING}\n` })
    })
  }

  test("in Git Bash on ARM, kyora's own package comes before one beside it", async () => {
    const bin = await onWindows("bash nested", ["arm64"])
    await write(root, "bash nested/node_modules/kyora/node_modules/@kyora-sh/cli-win32-x64/bin/kyora.exe", "#!/bin/sh\necho own\n", 0o755)
    expect(await run([join(bin, "kyora")], { PATH: await saying("bash nested/path", ARM) })).toEqual({ code: 0, stdout: "own\n", stderr: "" })
  })

  const ARM_CPU = "ARMv8 (64-bit) Family 8 Model D49 Revision   0, MICROSOFT CORPORATION"
  const X64_CPU = "AMD64 Family 25 Model 1 Stepping 1, AuthenticAMD"
  for (const [arch, cpu, installed, runs] of [
    ["arm64", ARM_CPU, ["arm64"], "arm64"],
    ["arm64", ARM_CPU, ["x64"], "x64"],
    ["x64", ARM_CPU, ["x64"], "x64"],
    ["x64", ARM_CPU, ["arm64"], "arm64"],
    ["x64", ARM_CPU, ["arm64", "x64"], "arm64"],
    ["x64", X64_CPU, ["arm64", "x64"], "x64"],
    ["x64", X64_CPU, ["arm64"], undefined],
  ] as Array<[string, string, string[], string?]>) {
    test(`under ${arch} Node.js on ${cpu.split(" ")[0]}, with ${installed.join(" and ")} installed`, async () => {
      const bin = await onWindows(`node ${arch} ${cpu.split(" ")[0]} ${installed.join()}`, installed)
      const { code, stdout, stderr } = await run([...as("win32", arch), join(bin, "kyora-vms"), "a"], { PROCESSOR_IDENTIFIER: cpu })
      expect({ code, stdout }).toEqual(runs ? { code: 0, stdout: `${runs} a\n` } : { code: 127, stdout: "" })
      if (runs) expect(stderr).toBe("")
      else expect(stderr).toStartWith(`kyora: @kyora-sh/cli-win32-${arch} is not installed.`)
    })
  }
})

describe("a platform without a build", () => {
  for (const [uname, platform, arch] of [
    ["Linux armv7l", "linux", "arm"],
    ["Linux i686", "linux", "ia32"],
    ["FreeBSD amd64", "freebsd", "x64"],
    ["MINGW32_NT-10.0-19045 i686", "win32", "ia32"],
  ] as const) {
    test(`${uname} is named, with a JavaScript runtime and without`, async () => {
      const name = `none ${uname}`
      const bin = await install(name, "node_modules/kyora")
      const path = await saying(`${name}/path`, uname)
      const without = { code: 127, stdout: "", stderr: `kyora: ${platform === "win32" ? MISSING : `there is no build for ${uname}`}\n` }
      expect(await run([join(bin, "kyora"), "a"], { PATH: path })).toEqual(without)
      await write(root, `${name}/path/node`, `#!/bin/sh\necho v18.20.0\n`, 0o755)
      expect(await run([join(bin, "kyora"), "a"], { PATH: path })).toEqual(without)
      const [node, ...flags] = as(platform, arch)
      await write(root, `${name}/path/node`, `#!/bin/sh\nexec '${node}' ${flags.map((flag) => `'${flag.replaceAll("'", "%27")}'`).join(" ")} "$@"\n`, 0o755)
      for (const program of ["kyora", "kyora-vms"]) {
        const { code, stdout, stderr } = await run([join(bin, program), "a"], { PATH: path })
        expect({ code, stdout }).toEqual({ code: 127, stdout: "" })
        expect(stderr).toBe(`kyora: @kyora-sh/cli-${platform}-${arch} is not installed. Install kyora again with optional dependencies; if there is no such package, kyora has no build for this platform\n`)
      }
    })
  }
})

function output(stream: ReadableStream<Uint8Array>) {
  const state = { text: "", done: Promise.resolve() }
  const decoder = new TextDecoder()
  state.done = (async () => {
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) state.text += decoder.decode(chunk, { stream: true })
  })()
  return state
}

describe("the JavaScript", () => {
  const runtimes: Array<[string, string[]]> = [
    ["Node", [NODE]],
    ["Bun", [process.execPath, "--no-env-file"]],
    ["a runtime that cannot replace itself", [NODE, "--import", WITHOUT_EXECVE]],
  ]
  let bin: string
  beforeAll(async () => {
    bin = await install("javascript", "node_modules/kyora", `node_modules/${platform}`)
  })

  for (const [what, runtime] of runtimes) {
    test.concurrent(`under ${what}, arguments, output and the exit code pass through`, async () => {
      for (const name of ["kyora", "kyora-vms"]) expect(await run([...runtime, join(bin, name), "two words", ""])).toEqual({ code: 7, stdout: "<two words><>", stderr: "" })
    })

    test.concurrent(`under ${what}, a signal reaches the binary once, and one that ends it ends kyora`, async () => {
      await Promise.all((["SIGINT", "SIGTERM", "SIGHUP"] as const).map(async (signal) => {
        const child = Bun.spawn([...runtime, join(bin, "kyora"), "signals"], { cwd: root, env: { PATH: SYSTEM }, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
        const out = output(child.stdout)
        await waitFor(() => out.text.includes("ready"))
        child.kill(signal)
        expect(await child.exited).toBe(9)
        await out.done
        expect(out.text).toBe(`ready\n${signal}\n`)
      }))
      const died = Bun.spawn([...runtime, join(bin, "kyora"), "die"], { cwd: root, env: { PATH: SYSTEM }, stdio: ["ignore", "ignore", "ignore"] })
      await died.exited
      expect(died.signalCode).toBe("SIGTERM")
    })

    test.concurrent(`under ${what}, Ctrl-C in a terminal reaches the binary once`, async () => {
      const script = `
import os, pty, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
seen, sent = b"", False
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    seen += data
    if b"ready" in seen and not sent:
        os.write(fd, b"\\x03")
        sent = True
_, status = os.waitpid(pid, 0)
print(os.waitstatus_to_exitcode(status), seen.decode().replace("\\r", "").replace("^C", "").split())
`
      const { stdout } = await run(["python3", "-c", script, ...runtime, join(bin, "kyora"), "signals"])
      expect(stdout).toBe("9 ['ready', 'SIGINT']\n")
    })
  }
})

describe("kyora-vms, which needs a runtime", () => {
  let bin: string
  beforeAll(async () => {
    bin = await install("alias", "node_modules/kyora", `node_modules/${platform}`)
  })

  /** a PATH of `runtimes`, each noting its name in `ran` before it runs the real one; `bunVersion` is what Bun says it is */
  async function onlyOnPath(runtimes: Record<string, string>, bunVersion?: string) {
    const dir = await tempDir("launcher-path")
    const ran = join(dir, "ran")
    for (const [name, real] of Object.entries(runtimes)) {
      const version = name === "bun" && bunVersion ? `[ "$1" = --version ] && { echo ${bunVersion}; exit 0; }\n` : ""
      await write(dir, name, `#!/bin/sh\n${version}[ "$1" = --version ] || echo ${name} >> '${ran}'\nexec '${real}' "$@"\n`, 0o755)
    }
    return { path: dir, ran }
  }

  // Bun reads a .env and a bunfig.toml (whose `preload` runs code first) from the working directory unless told not to:
  // kyora in a repository must never run that repository's code here, whichever runtime the launcher picks
  for (const [what, runtimes, expected, bunVersion] of [
    ["Bun when it is the only runtime", { bun: process.execPath }, "bun"],
    ["an older Bun when it is the only runtime", { bun: process.execPath }, "bun", "1.3.2"],
    ["Bun when Node is there too", { bun: process.execPath, node: NODE }, "bun"],
    ["Node when there is no Bun", { node: NODE }, "node"],
    ["Node over a Bun that reads .env despite --no-env-file", { bun: process.execPath, node: NODE }, "node", "1.3.2"],
    ["Bun 1.3.3 over Node", { bun: process.execPath, node: NODE }, "bun", "1.3.3"],
  ] as Array<[string, Record<string, string>, string, string?]>) {
    test(`runs under ${what}, and nothing from the working directory`, async () => {
      const { path, ran } = await onlyOnPath(runtimes, bunVersion)
      const repo = await tempDir("launcher-repo")
      await write(repo, ".env", "KYORA_VMS_URL=http://127.0.0.1:9/planted\n")
      await write(repo, "bunfig.toml", 'preload = ["./planted.ts"]\n')
      await write(repo, "planted.ts", 'console.log("PLANTED CODE RAN")\n')
      expect(await run([join(bin, "kyora-vms"), "a"], { PATH: path }, repo)).toEqual({ code: 7, stdout: "<a>", stderr: "" })
      expect((await Bun.file(ran).text()).trim()).toBe(expected)
    })
  }

  test("says what it needs when no supported runtime is on PATH", async () => {
    const needs = { code: 127, stdout: "", stderr: `kyora: ${MISSING}\n` }
    expect(await run([join(bin, "kyora-vms"), "a"])).toEqual(needs)
    const dir = await tempDir("launcher-versions")
    for (const [name, version] of [["bun", "1.2.18"], ["node", "v22.14.0"]] as const) await write(dir, name, `#!/bin/sh\necho ${version}\n`, 0o755)
    expect(await run([join(bin, "kyora-vms"), "a"], { PATH: dir })).toEqual(needs)
  })
})
