import { spawn } from "node:child_process"
import { accessSync, constants } from "node:fs"
import { createRequire } from "node:module"
import { constants as system } from "node:os"
import { basename } from "node:path"
import { isatty } from "node:tty"
import { fileURLToPath } from "node:url"

const windows = process.platform === "win32"
/** dist/kyora-vms.js is the same file under its deprecated name, which the binary reads from argv[0] */
const name = basename(fileURLToPath(import.meta.url), ".js")

function fail(message: string): never {
  console.error(`kyora: ${message}`)
  process.exit(127)
}

/** the kinds of binary this machine runs: Windows on ARM has two, and what installed kyora may be another kind than what runs this */
function kinds(): string[] {
  const arm = process.arch === "arm64" || process.env.PROCESSOR_IDENTIFIER?.startsWith("ARM")
  return windows && arm ? ["arm64", "x64"] : [process.arch]
}

function binary(): string {
  for (const kind of kinds()) {
    try {
      const path = createRequire(import.meta.url).resolve(`@kyora-sh/cli-${process.platform}-${kind}/bin/${windows ? "kyora.exe" : "kyora"}`)
      accessSync(path, windows ? constants.R_OK : constants.X_OK)
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EACCES") fail((error as Error).message)
    }
  }
  return fail(`@kyora-sh/cli-${process.platform}-${process.arch} is not installed. Install kyora again with optional dependencies; if there is no such package, kyora has no build for this platform`)
}

/** runs the binary as a child, for runtimes that cannot replace their own process */
function run(path: string, args: string[]): void {
  // a terminal sends these to the child as well, and a second one makes it exit without cleaning up
  const shared = windows || [0, 1, 2].some((fd) => isatty(fd))
  // before the child starts: a signal in between would end this process alone
  for (const signal of ["SIGINT", "SIGQUIT", "SIGHUP", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (signal === "SIGTERM" || !shared) child.kill(signal)
    })
  }
  const child = spawn(path, args, { argv0: name, stdio: "inherit" })
  child.on("error", (error) => fail(error.message))
  child.on("exit", (code, signal) => {
    if (signal === null) process.exit(code ?? 1)
    process.exitCode = 128 + system.signals[signal]
    process.removeAllListeners(signal)
    process.kill(process.pid, signal)
  })
}

const path = binary()
const args = process.argv.slice(2)
if (!windows && typeof process.execve === "function") process.execve(path, [name, ...args], process.env)
else run(path, args)
