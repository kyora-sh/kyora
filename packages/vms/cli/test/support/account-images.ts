import { afterEach, beforeEach } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { CHUNK_SIZE } from "../../../shared/image-chunks"
import { sha256Hex } from "../../../shared/image-chunks-bun"
import { startFakePlatform, type FakeVmd } from "./fake-vmd"
import { tempDir } from "./fixtures"

export let root: string
export let cloud: FakeVmd

export function useAccountImages() {
  beforeEach(async () => {
    root = await tempDir("images")
    cloud = await startFakePlatform()
  })

  afterEach(async () => {
    await cloud.stop()
    await rm(root, { recursive: true, force: true })
  })
}

/** a chunk of `seed`'s bytes: compressible, but every seed different */
function pattern(seed: number): Uint8Array {
  const chunk = new Uint8Array(CHUNK_SIZE)
  for (let at = 0; at < CHUNK_SIZE; at += 512) chunk[at] = (seed * 31 + at / 512) & 0xff
  chunk[0] = seed
  return chunk
}

/** a file of chunks, null for a hole */
export async function imageFile(name: string, chunks: Array<number | null>): Promise<{ path: string; keys: string[] }> {
  const file = new Uint8Array(chunks.length * CHUNK_SIZE)
  chunks.forEach((seed, index) => {
    if (seed !== null) file.set(pattern(seed), index * CHUNK_SIZE)
  })
  const path = join(root, name)
  await Bun.write(path, file)
  const keys = chunks.filter((seed): seed is number => seed !== null).map((seed) => sha256Hex(new Uint8Array(Bun.zstdCompressSync(pattern(seed), { level: 3 }))))
  return { path, keys: [...new Set(keys)] }
}
