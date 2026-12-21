import { expect, setDefaultTimeout, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { open } from "node:fs/promises"
import { join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { CHUNK_SIZE } from "../../shared/image-chunks"
import { sha256Hex } from "../../shared/image-chunks-bun"
import { TOKEN } from "./support/fake-vmd"
import { cli, KYORA_ENTRY, platformEnv, UNDER_DENO } from "./support/fixtures"
import { cloud, imageFile, root, useAccountImages } from "./support/account-images"

/**
 * `kyora vms image push|ls|rm|usage` (account-images.ts) against the fake kyora cloud's account
 * image routes: only the chunks the account lacks go up, holes never do, a chunk repeated inside an
 * image goes once, and a second image sharing chunks uploads only its new ones.
 */

setDefaultTimeout(60_000)

useAccountImages()

const env = () => platformEnv(cloud.url)

// the expected chunk keys are Bun's zstd output; Deno's zstd makes other bytes, so other (still checked) keys
test.skipIf(UNDER_DENO)("push uploads each missing chunk once, skips holes, and a second image only sends its new chunks", async () => {
  const first = await imageFile("first.ext4", [1, null, 1, 2])
  const pushed = await cli(["image", "push", first.path, "--name", "tools"], { cwd: root, env: env() })
  expect(pushed.code).toBe(0)
  expect(pushed.stdout.trim()).toBe("tools@1")
  const id = [...cloud.accountImages.keys()].at(-1)!
  expect(id).toMatch(/^img_/)
  expect(pushed.stderr).toContain("2 of 2 chunks to upload")
  // the repeated chunk 0/2 went up once, the hole never
  expect(cloud.imageChunkPuts.sort()).toEqual([...first.keys].sort())
  const image = cloud.accountImages.get(id)!
  expect(image.status).toBe("ready")
  expect(image.chunks.map((entry) => entry[0])).toEqual([0, 2, 3])
  expect(image.sha256).toBe(sha256Hex(await Bun.file(first.path).bytes()))

  const second = await imageFile("second.ext4", [2, 3])
  const again = await cli(["image", "push", second.path, "--name", "derived", "--region", "us", "--json"], { cwd: root, env: env() })
  expect(again.code).toBe(0)
  const view = JSON.parse(again.stdout) as { id: string; uploaded: number; region: string; status: string }
  expect(view).toMatchObject({ uploaded: 1, region: "us", status: "ready" })
  // only chunk 3's key is new; chunk 2's the account holds from the first image
  expect(cloud.imageChunkPuts).toHaveLength(3)
  expect(cloud.imageChunkPuts.at(-1)).toBe(second.keys.find((key) => !first.keys.includes(key)))

  // a name pushed again is its next version
  const next = await cli(["image", "push", second.path, "--name", "derived"], { cwd: root, env: env() })
  expect(next.code).toBe(0)
  expect(next.stdout.trim()).toBe("derived@2")
  // a kyora image's own name is refused, said plainly
  const taken = await cli(["image", "push", second.path, "--name", "desktop"], { cwd: root, env: env() })
  expect(taken.code).not.toBe(0)
  expect(taken.stderr).toContain("kyora image's name")
})

test.skipIf(UNDER_DENO)("ls, usage and rm round trip; create --image takes an img_ id", async () => {
  const file = await imageFile("one.ext4", [5, null])
  expect((await cli(["image", "push", file.path, "--name", "one"], { cwd: root, env: env() })).stdout.trim()).toBe("one@1")
  const id = [...cloud.accountImages.keys()].at(-1)!
  const listed = await cli(["image", "ls", "--json"], { cwd: root, env: env() })
  expect(listed.code).toBe(0)
  expect((JSON.parse(listed.stdout) as { images: Array<{ id: string; name: string }> }).images.map((image) => [image.id, image.name])).toEqual([[id, "one"]])
  const plain = await cli(["image", "ls"], { cwd: root, env: env() })
  expect(plain.stdout).toContain("one  one@1  1 version  8.0 MB  eu")

  const usage = await cli(["image", "usage", "--json"], { cwd: root, env: env() })
  expect(JSON.parse(usage.stdout)).toMatchObject({ images: 1, rate: 0.0225, storedBytes: cloud.imageChunks.get(file.keys[0]!) })
  expect((await cli(["image", "usage"], { cwd: root, env: env() })).stdout).toContain("$0.0225/GB-month")

  const created = await cli(["create", "--image", id], { cwd: root, env: env() })
  expect(created.code).toBe(0)
  expect((cloud.created.at(-1) as { image?: string }).image).toBe(id)

  expect((await cli(["image", "rm", id], { cwd: root, env: env() })).code).toBe(0)
  expect((JSON.parse((await cli(["image", "ls", "--json"], { cwd: root, env: env() })).stdout) as { images: unknown[] }).images).toEqual([])
  const gone = await cli(["image", "rm", id], { cwd: root, env: env() })
  expect(gone.code).not.toBe(0)
  expect(gone.stderr).toContain("no such image")
  const bad = await cli(["image", "rm", "not-an-id"], { cwd: root, env: env() })
  expect(bad.code).not.toBe(0)
  expect(bad.stderr).toContain("img_")
})

test("a file that is not a whole number of 4 MiB chunks is refused before anything is sent", async () => {
  const path = join(root, "odd.ext4")
  await Bun.write(path, new Uint8Array(CHUNK_SIZE + 1))
  const refused = await cli(["image", "push", path, "--name", "odd"], { cwd: root, env: env() })
  expect(refused.code).not.toBe(0)
  expect(refused.stderr).toContain("whole number of 4 MiB chunks")
  expect(cloud.requests.some((line) => line.startsWith("POST /v1/images"))).toBe(false)
  const nameless = await cli(["image", "push", path], { cwd: root, env: env() })
  expect(nameless.stderr).toContain("--name")
})

test("kyora image … is the same command", async () => {
  const file = await imageFile("k.ext4", [9])
  const { code, stdout, stderr } = await cli(["image", "push", file.path, "--name", "via-kyora"], { cwd: root, env: env(), entry: KYORA_ENTRY })
  expect(code).toBe(0)
  expect(stdout.trim()).toBe("via-kyora@1")
  expect([...cloud.accountImages.values()].at(-1)?.name).toBe("via-kyora")
  expect(stdout + stderr).not.toContain(TOKEN)
})

test("a push larger than the chunk cache skips known chunks, holes and duplicates on the second pass", async () => {
  const seed = await imageFile("seed.ext4", [21])
  expect((await cli(["image", "push", seed.path, "--name", "seed"], { cwd: root, env: env() })).code).toBe(0)
  const file = await imageFile("big.ext4", [21, null, 22, 23, 22])
  const original = await Bun.file(file.path).bytes()
  const handle = await open(file.path, "a")
  try {
    for (let i = 0; i < 65; i++) await handle.writeFile(randomBytes(CHUNK_SIZE))
  } finally {
    await handle.close()
  }
  const received = new Map<string, string>()
  cloud.options.respond = async (request, url) => {
    if (request.method === "PUT" && url.pathname.includes("/chunks/")) {
      const compressed = new Uint8Array(await request.clone().arrayBuffer())
      received.set(url.pathname.split("/").at(-1)!, sha256Hex(zstdDecompressSync(compressed, { maxOutputLength: CHUNK_SIZE })))
    }
    if (request.method === "POST" && url.pathname === "/v1/images") {
      const { chunks } = await request.clone().json() as { chunks: [number, string, string, number][] }
      for (const [index, , key, bytes] of chunks) if (index >= 5) cloud.imageChunks.set(key, bytes)
    }
    return null
  }
  const pushed = await cli(["image", "push", file.path, "--name", "big", "--json"], { cwd: root, env: env() })
  expect(pushed.code).toBe(0)
  expect(JSON.parse(pushed.stdout)).toMatchObject({ chunks: 69, uploaded: 2, status: "ready" })
  const { chunks } = [...cloud.accountImages.values()].at(-1)!
  expect(chunks.slice(0, 4).map(([index]) => index)).toEqual([0, 2, 3, 4])
  expect(chunks.slice(4).reduce((total, entry) => total + entry[3], 0)).toBeGreaterThan(256 * 1024 * 1024)
  expect(cloud.imageChunkPuts).toHaveLength(3)
  expect(new Set(cloud.imageChunkPuts)).toEqual(new Set(chunks.slice(0, 4).map((entry) => entry[2])))
  expect(chunks[1]![2]).toBe(chunks[3]![2])
  for (const [index, raw, key] of chunks.slice(0, 4)) {
    expect(raw).toBe(sha256Hex(original.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)))
    if (index !== 0) expect(received.get(key)).toBe(raw)
  }
})
