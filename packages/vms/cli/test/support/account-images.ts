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

/** a file of chunks, null for a hole, with the sha256 of each distinct non-zero chunk's plaintext */
export async function imageFile(name: string, chunks: Array<number | null>): Promise<{ path: string; shas: string[] }> {
  const file = new Uint8Array(chunks.length * CHUNK_SIZE)
  chunks.forEach((seed, index) => {
    if (seed !== null) file.set(pattern(seed), index * CHUNK_SIZE)
  })
  const path = join(root, name)
  await Bun.write(path, file)
  const shas = chunks.filter((seed): seed is number => seed !== null).map((seed) => sha256Hex(pattern(seed)))
  return { path, shas: [...new Set(shas)] }
}

/** the stored keys an image's manifest gives the chunks with these plaintext hashes (each compressor makes its own bytes) */
export function keysOf(imageId: string, shas: string[]): string[] {
  const chunks = cloud.accountImages.get(imageId)!.chunks
  return shas.map((sha) => chunks.find((entry) => entry[1] === sha)![2])
}
