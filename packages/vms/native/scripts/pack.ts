// Builds the per-platform npm packages of the native CLI from its release archives and dry-runs npm pack on each.
//   bun packages/vms/native/scripts/pack.ts <archives dir> <output dir>
// Also writes SHA256SUMS next to the archives, which `kyora update` checks a download against.
import { $ } from "bun"
import { chmod, copyFile, mkdir, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"

const TARGETS = [
  { target: "aarch64-apple-darwin", os: "darwin", cpu: "arm64" },
  { target: "x86_64-apple-darwin", os: "darwin", cpu: "x64" },
  { target: "x86_64-unknown-linux-musl", os: "linux", cpu: "x64" },
  { target: "aarch64-unknown-linux-musl", os: "linux", cpu: "arm64" },
  { target: "x86_64-pc-windows-msvc", os: "win32", cpu: "x64" },
]

const cli = join(import.meta.dir, "../../cli")
const vms = join(import.meta.dir, "../..")
const [archives, out] = Bun.argv.slice(2).map((dir) => resolve(dir))
if (!archives || !out) throw new Error("usage: bun pack.ts <archives dir> <output dir>")

const { version, license, author, homepage, repository, publishConfig } = await Bun.file(join(cli, "package.json")).json()
const sums: string[] = []

// what every binary carries to run in Linux sandboxes, the same bytes whatever system built it
const found = (pattern: string) => [...new Bun.Glob(pattern).scanSync(vms)].sort()
const carried = ["image/builder/kyora-image-build", ...found("image/tools/*.py"), ...found("image/rootfs/**/*.sh"), ...found("native/src/**/*.sh")]
const scripts = await Promise.all(carried.map(async (file) => ({ file, bytes: await readFile(join(vms, file)) })))

for (const { target, os, cpu } of TARGETS) {
  const windows = os === "win32"
  const archive = `kyora-${target}.${windows ? "zip" : "tar.gz"}`
  const program = windows ? "kyora.exe" : "kyora"
  const name = `@kyora-sh/cli-${os}-${cpu}`
  const dir = join(out, name)
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, "bin"), { recursive: true })
  sums.push(`${new Bun.CryptoHasher("sha256").update(await Bun.file(join(archives, archive)).bytes()).digest("hex")}  ${archive}`)

  if (windows) await $`unzip -q ${join(archives, archive)} ${program} -d ${join(dir, "bin")}`
  else await $`tar -xzf ${join(archives, archive)} -C ${join(dir, "bin")} ${program}`
  await chmod(join(dir, "bin", program), 0o755)
  const binary = await readFile(join(dir, "bin", program))
  const changed = scripts.filter(({ bytes }) => !binary.includes(bytes)).map(({ file }) => file)
  if (changed.length > 0) throw new Error(`${archive}: carries these otherwise than the repository has them: ${changed.join(", ")}`)
  for (const file of ["LICENSE", "NOTICE"]) await copyFile(join(cli, file), join(dir, file))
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
    files: ["bin", "NOTICE"],
    publishConfig,
  }
  await Bun.write(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)

  const [packed] = await $`npm pack --dry-run --json`.cwd(dir).quiet().json()
  const files = packed.files.map((file: { path: string }) => file.path).sort()
  const expected = ["LICENSE", "NOTICE", `bin/${program}`, "package.json"]
  if (packed.name !== name || packed.version !== version || !Bun.deepEquals(files, expected)) throw new Error(`${name}: packed ${packed.name}@${packed.version} with ${files.join(", ")}`)
  console.log(`${name}@${version}: ${(packed.size / 1e6).toFixed(1)} MB packed, ${(packed.unpackedSize / 1e6).toFixed(1)} MB unpacked`)
}

await Bun.write(join(archives, "SHA256SUMS"), `${sums.join("\n")}\n`)
