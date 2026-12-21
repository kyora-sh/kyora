import { afterAll, afterEach, beforeEach, expect } from "bun:test"
import { randomBytes } from "node:crypto"
import { lstat, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import { KEY, startFakePlatform, TOKEN, type FakeVmd } from "./fake-vmd"
import { tempDir, transcripts, write } from "./fixtures"

export const KiB = 1024
export const MiB = 1024 * KiB

export let root: string
export let cloud: FakeVmd

export function useShards() {
  beforeEach(async () => {
    root = await tempDir("shards")
    cloud = await startFakePlatform()
  })

  afterEach(async () => {
    await cloud.stop()
    await rm(root, { recursive: true, force: true })
  })

  afterAll(() => {
    expect(transcripts.length).toBeGreaterThan(0)
    for (const text of transcripts) for (const secret of [KEY, TOKEN]) expect(text).not.toContain(secret)
  })
}

export const sha = (bytes: Uint8Array | ArrayBuffer) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

/** outside git: incompressible blobs, text, an executable, a symlink and an empty directory */
export async function tree(blobs = 24, size = 96 * KiB): Promise<string> {
  const dir = join(root, "tree")
  for (let i = 0; i < blobs; i++) {
    await mkdir(join(dir, "data"), { recursive: true })
    await Bun.write(join(dir, "data", `blob-${String(i).padStart(2, "0")}.bin`), randomBytes(size))
  }
  await write(dir, "bin/run.sh", "#!/bin/sh\necho ran\n", 0o755)
  await write(dir, "src/a/b/c.txt", "deep\n".repeat(1000))
  await mkdir(join(dir, "empty"), { recursive: true })
  await symlink("src/a/b/c.txt", join(dir, "link"))
  return dir
}

/** path → what is there: a file's sha and exec bit, a link's target, or a directory */
export async function describeTree(dir: string, rel = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const name of (await readdir(join(dir, rel))).sort()) {
    const path = rel ? `${rel}/${name}` : name
    const stats = await lstat(join(dir, path))
    if (stats.isSymbolicLink()) out[path] = `-> ${await readlink(join(dir, path))}`
    else if (stats.isDirectory()) {
      out[path] = "dir"
      Object.assign(out, await describeTree(dir, path))
    } else out[path] = `${sha(await Bun.file(join(dir, path)).arrayBuffer())}${stats.mode & 0o100 ? " x" : ""}`
  }
  return out
}
