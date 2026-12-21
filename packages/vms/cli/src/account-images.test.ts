import { expect, setDefaultTimeout, test } from "bun:test"
import { pushImage } from "./account-images"
import { VmsClient } from "./api"
import { TOKEN } from "../test/support/fake-vmd"
import { cloud, imageFile, useAccountImages } from "../test/support/account-images"

setDefaultTimeout(60_000)

useAccountImages()

test("an image too big to keep in memory is read again and still sends only what is missing", async () => {
  const seeded = await imageFile("seed.ext4", [21])
  const api = new VmsClient({ url: cloud.url, key: TOKEN })
  await pushImage(api, seeded.path, { name: "seed" })
  const file = await imageFile("big.ext4", [21, null, 22, 23, 22])
  const pushed = await pushImage(api, file.path, { name: "big", keepBytes: 0 })
  expect(pushed).toMatchObject({ chunks: 4, uploaded: 2 })
  expect(pushed.image.status).toBe("ready")
  expect(cloud.imageChunkPuts).toHaveLength(3)
  expect(new Set(cloud.imageChunkPuts)).toEqual(new Set(file.keys))
})
