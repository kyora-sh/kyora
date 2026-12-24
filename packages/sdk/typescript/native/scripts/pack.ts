// Packs @kyora-sh/sdk and, for each platform of ../platforms.json, the package with its addon:
//   bun packages/sdk/typescript/native/scripts/pack.ts <addons dir> <output dir> [<commit>]
// The addons are what build.ts made, one <target>.node for each target. The commit is recorded as gitHead, which npm
// keeps in the registry's metadata.
import { $ } from "bun"
import { copyFile, cp, mkdir, readdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pack } from "../../../../vms/native/scripts/pack.js"

export interface Listed {
  /** whether @kyora-sh/sdk is published with these packages */
  released: boolean
  platforms: Array<{ target: string; package: string; file: string }>
}

export const SDK = "@kyora-sh/sdk"
export const listed: Listed = await Bun.file(join(import.meta.dir, "../platforms.json")).json()

/** each package, with the addons in it */
export const addonPackages = ({ platforms }: Listed) =>
  [...new Set(platforms.map((platform) => platform.package))].map((suffix) => ({ suffix, name: `${SDK}-${suffix}`, addons: platforms.filter((platform) => platform.package === suffix) }))

const sdk = resolve(import.meta.dir, "../..")

async function main(addons: string, out: string, gitHead?: string) {
  const { scripts: _scripts, devDependencies: _dev, ...manifest } = await Bun.file(join(sdk, "package.json")).json()
  const { version, license, author, homepage, repository, engines, publishConfig } = manifest
  const packages = addonPackages(listed)
  const given = (await readdir(addons)).sort()
  const expected = listed.platforms.map(({ target }) => `${target}.node`).sort()
  if (!Bun.deepEquals(given, expected)) throw new Error(`${addons} has ${given.join(", ") || "nothing"}, expected ${expected.join(", ")}`)

  const stage = join(out, "stage")
  await rm(out, { recursive: true, force: true })
  const staged = async (name: string) => {
    const dir = join(stage, name)
    await mkdir(dir, { recursive: true })
    for (const file of ["LICENSE", "NOTICE"]) await copyFile(join(sdk, file), join(dir, file))
    return dir
  }

  for (const { suffix, name, addons: own } of packages) {
    const [os, cpu] = suffix.split("-") as [string, string]
    const dir = await staged(name)
    for (const { target, file } of own) await copyFile(join(addons, `${target}.node`), join(dir, file))
    const files = own.map(({ file }) => file)
    // one of the two for Linux, by the system's libc
    if (own.length > 1) {
      await copyFile(join(import.meta.dir, "../index.cjs"), join(dir, "index.cjs"))
      files.unshift("index.cjs")
    }
    await pack(dir, out, {
      name,
      version,
      description: `The native part of ${SDK} for ${os} ${cpu}: install ${SDK}, which picks this package`,
      license,
      author,
      homepage,
      repository: { ...repository, directory: "packages/sdk/typescript/native" },
      os: [os],
      cpu: [cpu],
      engines,
      main: files[0],
      files: [...files, "NOTICE"],
      // Yarn keeps packages zipped, where no addon can be loaded from
      preferUnplugged: true,
      publishConfig,
      gitHead,
    }, files)
  }

  await $`bun run build`.cwd(sdk).quiet()
  const dir = await staged(SDK)
  await cp(join(sdk, "dist"), join(dir, "dist"), { recursive: true })
  for (const file of ["README.md", "openapi.yaml"]) await copyFile(join(sdk, file), join(dir, file))
  const optionalDependencies = Object.fromEntries(packages.map(({ name }) => [name, version]))
  const built = [...new Bun.Glob("dist/**").scanSync(dir)].map((file) => file.replaceAll("\\", "/"))
  await pack(dir, out, { ...manifest, optionalDependencies, gitHead }, ["README.md", "openapi.yaml", ...built])
  await rm(stage, { recursive: true })
}

if (import.meta.main) {
  const [addons, out, commit] = Bun.argv.slice(2)
  if (!addons || !out) throw new Error("usage: bun pack.ts <addons dir> <output dir> [<commit>]")
  await main(resolve(addons), resolve(out), commit)
}
