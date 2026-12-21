import { afterEach, beforeEach } from "bun:test"
import { rm } from "node:fs/promises"
import { startFakePlatform, type FakeAccountImage, type FakeVmd } from "./fake-vmd"
import { platformEnv, tempDir } from "./fixtures"

export let root: string
export let cloud: FakeVmd

export const BUILD = "full-0123"
export const SPEC = { name: "platform", base: "default", apt: ["jq"], node: "24.11.1", pnpm: "10.33.2" }

export function useImages() {
  beforeEach(async () => {
    root = await tempDir("image-cli")
    const regions = [{ region: "eu", available: true, building: false, unknown: false, builds: [BUILD] }]
    cloud = await startFakePlatform({ images: [{ name: "default", regions }, { name: "gha-runner", regions }] })
  })

  afterEach(async () => {
    await cloud.stop()
    await rm(root, { recursive: true, force: true })
  })
}

export const env = () => platformEnv(cloud.url)

export function seed(version: number, fields: Partial<FakeAccountImage> = {}): FakeAccountImage {
  const image: FakeAccountImage = {
    id: `img_seeded${String(version).padStart(6, "0")}`,
    name: "platform",
    version,
    specKey: null,
    base: null,
    status: "ready",
    region: "eu",
    sha256: String(version).repeat(64).slice(0, 64),
    bytes: 4 * 1024 * 1024,
    chunks: [],
    createdAt: "2026-10-06T00:00:00.000Z",
    readyAt: "2026-10-06T00:00:01.000Z",
    ...fields,
  }
  cloud.accountImages.set(image.id, image)
  return image
}
