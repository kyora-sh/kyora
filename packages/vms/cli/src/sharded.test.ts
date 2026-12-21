import { describe, expect, setDefaultTimeout, test } from "bun:test"
import type { UploadResult, VmsClient } from "./api"
import { startFakeVmd } from "../test/support/fake-vmd"
import { baseEnv, cli } from "../test/support/fixtures"
import { describeTree, KiB, MiB, root, tree, useShards } from "../test/support/sharded"
import { push } from "./transfer"

setDefaultTimeout(30_000)
useShards()

describe("a kyora-vmd", () => {
  test("takes one streamed PUT without --shards however large the upload, and one per shard with it", async () => {
    // in process, with a listing that claims 5 GiB: a kyora-vmd never splits on its own
    const calls: string[] = []
    const api = {
      kind: async () => "vmd" as const,
      async upload(_id: string, _dest: string, body: ReadableStream<Uint8Array>): Promise<UploadResult> {
        calls.push("PUT")
        await new Response(body).arrayBuffer()
        return { bytes: 1, entries: 1, durationMs: 1 }
      },
    } as unknown as VmsClient
    const dir = await tree(2, KiB)
    const { listFiles } = await import("./pack")
    const listing = { ...(await listFiles(dir, { git: false })), bytes: 5 * 1024 * MiB }
    const whole = await push(api, "sb_1", listing, "/work")
    expect(calls).toEqual(["PUT"])
    expect(whole).toMatchObject({ shards: 1 })
    expect(whole.parts).toBeUndefined()

    const vmd = await startFakeVmd()
    try {
      const id = (await cli(["create"], { cwd: root, env: baseEnv(vmd.url) })).stdout.trim()
      const result = await cli(["push", id, dir, "--shards", "3", "--json"], { cwd: root, env: baseEnv(vmd.url) })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ shards: 3 })
      expect(JSON.parse(result.stdout).parts).toBeUndefined()
      expect(vmd.uploads).toHaveLength(3)
      expect(vmd.requests.filter((request) => request === `PUT /v1/sandboxes/${id}/files`)).toHaveLength(3)
      expect(await describeTree(vmd.work(id))).toEqual(await describeTree(dir))
      // without --shards it is the one PUT it always was, and says nothing of shards
      const plain = await cli(["push", id, dir, "--json"], { cwd: root, env: baseEnv(vmd.url) })
      expect(JSON.parse(plain.stdout).shards).toBeUndefined()
      expect(vmd.uploads).toHaveLength(4)
    } finally {
      await vmd.stop()
    }
  })
})
