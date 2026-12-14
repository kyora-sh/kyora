import { chmod, readFile, writeFile } from "node:fs/promises"

/**
 * The bins' first two lines. A shell runs them: Bun 1.3.3 or later when it is on PATH, with nothing read from
 * the working directory (no .env, no bunfig.toml; older Bun reads a .env despite --no-env-file), else Node,
 * else an older Bun (config.ts then refuses what a .env planted). Node, Bun and Deno read the two lines as a
 * hashbang, a directive and a comment, so `deno run npm:kyora` and `node dist/kyora.js` skip them.
 */
const BUN = `exec bun --no-env-file --config=/dev/null "$0" "$@"`
const NODE = `exec node "$0" "$@"`
const select = [
  'v=$(bun --version 2>/dev/null) || v=',
  'case "$v" in 0.*|1.[01].*|1.2.[0-9]|1.2.1[0-8]) v=;; esac',
  'case "${0##*/}:$1" in kyora:run|kyora:tui|kyora.js:run|kyora.js:tui) case "$v" in 1.2.*|1.3.[0-9]|1.3.1[0-3]) v=;; esac;; esac',
  `case "$v" in ""|1.2.*|1.3.[0-2]|1.3.[0-2][!0-9]*) ;; *) ${BUN};; esac`,
  `case "$(node --version 2>/dev/null)" in v[0-9].*|v1[0-9].*|v2[01].*|v22.[0-9].*|v22.1[0-4].*) ;; v[0-9]*) ${NODE};; esac`,
  `[ -n "$v" ] && ${BUN}`,
  'echo "kyora: needs Bun 1.2.19 or later, or Node.js 22.15 or later, on PATH (run and tui need Bun 1.3.14 or Node.js 22.15)" >&2',
  "exit 127",
]
export const LAUNCHER = ["#!/bin/sh", `":" //; ${select.join("; ")}`].join("\n")

/** replaces a built bin's hashbang with LAUNCHER */
export async function addLauncher(path: string): Promise<void> {
  const text = await readFile(path, "utf8")
  const body = text.startsWith("#!") ? text.slice(text.indexOf("\n") + 1) : text
  await writeFile(path, `${LAUNCHER}\n${body}`)
  await chmod(path, 0o755)
}

if (import.meta.main) for (const path of process.argv.slice(2)) await addLauncher(path)
