// Packs npm's kyora and the per-platform packages it installs, from the native CLI's release archives.
//   bun packages/vms/native/scripts/pack.ts <archives dir> <output dir> [<commit>]
// The tarballs go to the output dir, SHA256SUMS next to the archives: `kyora update` and the install scripts check a
// download against it. The commit is recorded as gitHead, which npm keeps in the registry's metadata.
import { $ } from "bun"
import { chmod, copyFile, cp, mkdir, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"

const TARGETS = [
  { target: "aarch64-apple-darwin", os: "darwin", cpu: "arm64" },
  { target: "x86_64-apple-darwin", os: "darwin", cpu: "x64" },
  { target: "x86_64-unknown-linux-musl", os: "linux", cpu: "x64" },
  { target: "aarch64-unknown-linux-musl", os: "linux", cpu: "arm64" },
  { target: "x86_64-pc-windows-msvc", os: "win32", cpu: "x64" },
  { target: "aarch64-pc-windows-msvc", os: "win32", cpu: "arm64" },
]

export const platformPackages = TARGETS.map(({ os, cpu }) => `@kyora-sh/cli-${os}-${cpu}`)

/** the licenses of the crates in a binary, which its archive holds beside it */
const LICENSES = "LICENSE-THIRD-PARTY"

const vms = join(import.meta.dir, "../..")
const cli = join(vms, "cli")

/** npm's name for a package's tarball */
export const tarballName = (name: string, version: string) => `${name.replace("@", "").replace("/", "-")}-${version}.tgz`

/** npm pack of a staged directory, once it holds these files and nothing else */
export async function pack(dir: string, out: string, manifest: { name: string; version: string; [field: string]: unknown }, expected: string[]) {
  await Bun.write(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  const [packed] = await $`npm pack --json --pack-destination ${out}`.cwd(dir).quiet().json()
  const files = packed.files.map((file: { path: string }) => file.path).sort()
  if (!Bun.deepEquals(files, [...expected, "LICENSE", "NOTICE", "package.json"].sort())) throw new Error(`${manifest.name}: packed ${files.join(", ")}`)
  if (packed.filename !== tarballName(manifest.name, manifest.version)) throw new Error(`${manifest.name}: packed as ${packed.filename}`)
  console.log(`${manifest.name}@${manifest.version}: ${(packed.size / 1e6).toFixed(1)} MB packed, ${(packed.unpackedSize / 1e6).toFixed(1)} MB unpacked`)
}

/** what every binary carries to run in Linux sandboxes, the same bytes whatever system built it */
async function carried() {
  const found = (pattern: string) => [...new Bun.Glob(pattern).scanSync(vms)].sort()
  const files = ["image/builder/kyora-image-build", ...found("image/tools/*.py"), ...found("image/rootfs/**/*.sh"), ...found("native/src/**/*.sh")]
  return Promise.all(files.map(async (file) => ({ file, bytes: await readFile(join(vms, file)) })))
}

async function main(archives: string, out: string, gitHead?: string) {
  const { scripts: _scripts, devDependencies: _dev, ...shim } = await Bun.file(join(cli, "package.json")).json()
  const { version, license, author, homepage, repository, publishConfig } = shim
  const stage = join(out, "stage")
  await rm(out, { recursive: true, force: true })
  const staged = async (name: string) => {
    const dir = join(stage, name)
    await mkdir(dir, { recursive: true })
    for (const file of ["LICENSE", "NOTICE"]) await copyFile(join(cli, file), join(dir, file))
    return dir
  }

  const scripts = await carried()
  const sums: string[] = []
  for (const { target, os, cpu } of TARGETS) {
    const windows = os === "win32"
    const archive = `kyora-${target}.${windows ? "zip" : "tar.gz"}`
    const program = windows ? "kyora.exe" : "kyora"
    const name = `@kyora-sh/cli-${os}-${cpu}`
    const dir = await staged(name)
    await mkdir(join(dir, "bin"))
    sums.push(`${new Bun.CryptoHasher("sha256").update(await Bun.file(join(archives, archive)).bytes()).digest("hex")}  ${archive}`)

    for (const [file, to] of [[program, join(dir, "bin")], [LICENSES, dir]] as const) {
      if (windows) await $`unzip -q ${join(archives, archive)} ${file} -d ${to}`
      else await $`tar -xzf ${join(archives, archive)} -C ${to} ${file}`
    }
    await chmod(join(dir, "bin", program), 0o755)
    const binary = await readFile(join(dir, "bin", program))
    const changed = scripts.filter(({ bytes }) => !binary.includes(bytes)).map(({ file }) => file)
    if (changed.length > 0) throw new Error(`${archive}: carries these otherwise than the repository has them: ${changed.join(", ")}`)
    const manifest = {
      name,
      version,
      description: `The kyora CLI for ${os} ${cpu}: install kyora, which picks this package`,
      license,
      author,
      homepage,
      repository: { ...repository, directory: "packages/vms/native" },
      os: [os],
      cpu: [cpu],
      files: ["bin", "NOTICE", LICENSES],
      // Yarn keeps packages zipped, where a program cannot run
      preferUnplugged: true,
      publishConfig,
      gitHead,
    }
    await pack(dir, out, manifest, [`bin/${program}`, LICENSES])
  }
  await Bun.write(join(archives, "SHA256SUMS"), `${sums.join("\n")}\n`)

  await $`bun run build`.cwd(cli).quiet()
  const dir = await staged(shim.name)
  await cp(join(cli, "dist"), join(dir, "dist"), { recursive: true })
  await copyFile(join(cli, "README.md"), join(dir, "README.md"))
  const optionalDependencies = Object.fromEntries(platformPackages.map((name) => [name, version]))
  await pack(dir, out, { ...shim, optionalDependencies, gitHead }, ["README.md", ...Object.values<string>(shim.bin).map((path) => path.replace("./", ""))])
  await rm(stage, { recursive: true })
}

if (import.meta.main) {
  const [archives, out, commit] = Bun.argv.slice(2)
  if (!archives || !out) throw new Error("usage: bun pack.ts <archives dir> <output dir> [<commit>]")
  await main(resolve(archives), resolve(out), commit)
}
