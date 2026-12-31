// The packages scripts/pack.ts made, with an @kyora-sh/sdk that uses the addon, which the published one does not do yet:
//   bun packages/sdk/typescript/native/tests/packed/trial.ts <packages dir> <output dir>
import { $ } from "bun"
import { cp, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { tarballName } from "../../../../../vms/native/scripts/pack.js"
import { SDK, listed } from "../../scripts/pack.js"

const [packages, out] = Bun.argv.slice(2).map((dir) => resolve(dir))
if (!packages || !out) throw new Error("usage: bun trial.ts <packages dir> <output dir>")
if (listed.released) throw new Error("what is published is what has to be tried: let the packages' own SDK use the addon, and remove this copy")
const { version } = await Bun.file(join(import.meta.dir, "../../../package.json")).json()
await rm(out, { recursive: true, force: true })
await cp(packages, out, { recursive: true })
const tarball = join(out, tarballName(SDK, version))
const dir = await mkdtemp(join(tmpdir(), "kyora-trial-"))
await $`tar -xzf ${tarball} -C ${dir}`
await $`bun x tsc -p ${import.meta.dir} --outDir ${join(dir, "package/dist")}`
const file = Bun.file(join(dir, "package/package.json"))
const manifest = await file.json()
const native = "./dist/native.js"
manifest.exports["."] = { types: "./dist/index.d.ts", bun: "./dist/index.js", node: native, deno: native, import: "./dist/index.js" }
await Bun.write(file, JSON.stringify(manifest))
await $`tar -czf ${tarball} -C ${dir} package`
await rm(dir, { recursive: true })
