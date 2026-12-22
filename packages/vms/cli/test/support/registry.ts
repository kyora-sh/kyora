import { readFileSync } from "node:fs"
import { chmod, mkdir, readdir, rm } from "node:fs/promises"
import { basename, join } from "node:path"
import { sh, write } from "./fixtures"

type Manifest = { name: string; version: string; optionalDependencies?: Record<string, string> }

/** an npm registry on this machine that serves the tarballs of a directory, and what `release` adds to them */
export async function startRegistry(tarballs: string, work: string) {
  const packages = new Map<string, Array<{ manifest: Manifest; file: string }>>()
  const add = (file: string) => {
    const manifest = JSON.parse(sh(["tar", "-xOzf", file, "package/package.json"])) as Manifest
    packages.set(manifest.name, [...(packages.get(manifest.name) ?? []), { manifest, file }])
  }
  for (const file of await readdir(tarballs)) if (file.endsWith(".tgz")) add(join(tarballs, file))

  const listed = ({ manifest, file }: { manifest: Manifest; file: string }, origin: string) => ({
    ...manifest,
    dist: { tarball: `${origin}/-/${basename(file)}`, integrity: `sha512-${new Bun.CryptoHasher("sha512").update(readFileSync(file)).digest("base64")}` },
  })
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { origin, pathname } = new URL(request.url)
      const path = decodeURIComponent(pathname).slice(1)
      if (path.startsWith("-/")) {
        const file = [...packages.values()].flat().find((entry) => basename(entry.file) === path.slice(2))?.file
        return file ? new Response(Bun.file(file)) : new Response(null, { status: 404 })
      }
      const versions = packages.get(path)
      if (!versions) return Response.json({ error: "not_found" }, { status: 404 })
      const numbers = versions.map(({ manifest }) => manifest.version)
      return Response.json(
        {
          name: path,
          "dist-tags": { latest: numbers.at(-1) },
          versions: Object.fromEntries(versions.map((entry) => [entry.manifest.version, listed(entry, origin)])),
          time: Object.fromEntries(["created", "modified", ...numbers].map((key) => [key, "2026-01-01T00:00:00.000Z"])),
        },
        // or Bun answers from its own copy for some minutes
        { headers: { "cache-control": "max-age=0" } },
      )
    },
  })

  return {
    url: server.url.origin,
    stop: () => server.stop(true),
    /** a newer version of every package, whose binary only prints that version */
    async release(version: string) {
      for (const [name, [first]] of [...packages]) {
        const dir = join(work, version, name)
        await mkdir(dir, { recursive: true })
        sh(["tar", "-xzf", first!.file, "-C", dir])
        const manifest = { ...first!.manifest, version }
        if (manifest.optionalDependencies) manifest.optionalDependencies = Object.fromEntries(Object.keys(manifest.optionalDependencies).map((dependency) => [dependency, version]))
        await write(dir, "package/package.json", JSON.stringify(manifest))
        const binary = join(dir, "package/bin/kyora")
        if (await Bun.file(binary).exists()) {
          await rm(binary)
          await Bun.write(binary, `#!/bin/sh\necho ${version}\n`)
          await chmod(binary, 0o755)
        }
        const file = join(work, version, `${name.replace("@", "").replace("/", "-")}-${version}.tgz`)
        sh(["tar", "-czf", file, "-C", dir, "package"])
        add(file)
      }
    },
  }
}
