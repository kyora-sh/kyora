import type { Addon } from "./engine.js"

type Loose = Record<string, any>

/** The addon for this machine, nothing where there is none. No `import` names a module of Node's or the addon: bundlers would follow it. */
export function load(): Addon | undefined {
  const { process, Deno, Bun } = globalThis as Loose
  // its `fetch` is as fast there
  if (Bun) return undefined
  try {
    if (Deno && ["ffi", "read"].some((name) => Deno.permissions.querySync({ name }).state !== "granted")) return undefined
    const require = process.getBuiltinModule("node:module").createRequire(import.meta.url)
    return require(["@kyora-sh/sdk", process.platform, process.arch].join("-"))
  } catch {
    return undefined
  }
}
