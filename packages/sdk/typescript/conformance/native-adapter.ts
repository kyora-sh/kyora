import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bundle, cleared, install, surroundings } from "../native/tests/programs.js"

// the argument is the runtime: a program on Node or Deno whose calls the addon runs
const [runtime = "node"] = process.argv.slice(2)
const folder = await mkdtemp(join(tmpdir(), "kyora-adapter-"))
const native = join(import.meta.dir, "../src/native.ts")
try {
  await install(folder)
  await bundle(join(import.meta.dir, "native-program.ts"), folder, "program", [{ name: "native", setup: (build) => void build.onResolve({ filter: /^@kyora-sh\/sdk$/ }, () => ({ path: native })) }])
  const flags = /deno[^\\/]*$/.test(runtime) ? ["run", "-A"] : []
  process.exitCode = await Bun.spawn([runtime, ...flags, join(folder, "program.mjs")], { env: { ...surroundings(), KYORA_VMS_URL: process.env.KYORA_VMS_URL }, stdio: ["inherit", "inherit", "inherit"] }).exited
} finally {
  await cleared(folder)
}
