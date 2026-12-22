import { chmod, readFile, writeFile } from "node:fs/promises"
import { basename } from "node:path"

/**
 * Runs the platform's binary from where npm, Bun and pnpm put it: inside this package's node_modules or beside this
 * package. No JavaScript runtime starts, and the binary takes this shell's place with its signals, terminal and nohup.
 */
const DIRECT = [
  'p=$0; case "$p" in */*) ;; *) p=./$p;; esac',
  'while [ -L "$p" ]; do l=$(PATH=${PATH:+$PATH:}/usr/bin:/bin; readlink "$p"); case "$l" in /*) p=$l;; *) p=${p%/*}/$l;; esac; done',
  't=; x=; case "$(PATH=${PATH:+$PATH:}/usr/bin:/bin; uname -sm)" in "Darwin arm64") t=darwin-arm64;; "Darwin x86_64") t=darwin-x64;; "Linux x86_64") t=linux-x64;; "Linux aarch64") t=linux-arm64;; MINGW*x86_64|MSYS*x86_64) t=win32-x64; x=.exe;; esac',
  'for d in "${p%/*}/../node_modules" "${p%/*}/../.."; do b=$d/@kyora-sh/cli-$t/bin/kyora$x; [ -x "$b" ] && exec "$b" "$@"; done',
]

/**
 * Any other layout, and kyora-vms, whose name the binary has to see, take the JavaScript below. It runs under Bun 1.3.3
 * or later when that is on PATH, with nothing read from the working directory (no .env, no bunfig.toml), else Node, else
 * an older Bun.
 */
const BUN = `exec bun --no-env-file --config=/dev/null "$0" "$@"`
const NODE = `exec node "$0" "$@"`
const RUNTIME = [
  'v=$(bun --version 2>/dev/null) || v=',
  'case "$v" in 0.*|1.[01].*|1.2.[0-9]|1.2.1[0-8]) v=;; esac',
  `case "$v" in ""|1.2.*|1.3.[0-2]|1.3.[0-2][!0-9]*) ;; *) ${BUN};; esac`,
  `case "$(node --version 2>/dev/null)" in v[0-9].*|v1[0-9].*|v2[01].*|v22.[0-9].*|v22.1[0-4].*) ;; v[0-9]*) ${NODE};; esac`,
  `[ -n "$v" ] && ${BUN}`,
  'echo "kyora: needs Bun 1.2.19 or later, or Node.js 22.15 or later, on PATH" >&2',
  "exit 127",
]

/** a bin's first two lines: a shell runs them, Node, Bun and Deno read them as a hashbang, a directive and a comment */
export const launcher = (name: string) => ["#!/bin/sh", `":" //; ${[...(name === "kyora" ? DIRECT : []), ...RUNTIME].join("; ")}`].join("\n")

/** puts the launcher in front of a built bin */
export async function addLauncher(path: string): Promise<void> {
  await writeFile(path, `${launcher(basename(path, ".js"))}\n${await readFile(path, "utf8")}`)
  await chmod(path, 0o755)
}

if (import.meta.main) for (const path of process.argv.slice(2)) await addLauncher(path)
