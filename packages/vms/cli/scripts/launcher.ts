import { chmod, readFile, writeFile } from "node:fs/promises"

/**
 * The bins' first two lines. A shell runs them: Bun 1.3.3 or later when it is on PATH, with nothing read from
 * the working directory (no .env, no bunfig.toml; older Bun reads a .env despite --no-env-file), else Node,
 * else an older Bun (config.ts then refuses what a .env planted). Node, Bun and Deno read the two lines as a
 * hashbang, a directive and a comment, so `deno run npm:kyora` and `node dist/kyora.js` skip them.
 */
const BUN = `exec bun --no-env-file --config=/dev/null "$0" "$@"`
export const LAUNCHER = [
  "#!/bin/sh",
  `":" //; v=$(bun --version 2>/dev/null) && case "$v" in 0.*|1.[0-2].*|1.3.[0-2]|1.3.[0-2][!0-9]*) ;; *) ${BUN};; esac; command -v node >/dev/null 2>&1 && exec node "$0" "$@"; [ -n "$v" ] && ${BUN}; echo "kyora: needs Bun 1.2.19 or later, or Node.js 22.15 or later, on PATH" >&2; exit 127`,
].join("\n")

/** replaces a built bin's hashbang with LAUNCHER */
export async function addLauncher(path: string): Promise<void> {
  const text = await readFile(path, "utf8")
  const body = text.startsWith("#!") ? text.slice(text.indexOf("\n") + 1) : text
  await writeFile(path, `${LAUNCHER}\n${body}`)
  await chmod(path, 0o755)
}

if (import.meta.main) for (const path of process.argv.slice(2)) await addLauncher(path)
