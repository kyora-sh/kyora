import { expect, test } from "bun:test"
import { VmsClient } from "./api"
import { calls, SANDBOX_ID, server, state, useSnapshots } from "../test/support/snapshots"

useSnapshots()

const client = () => new VmsClient({ url: server.url.toString(), key: "kvms_test" })

test("client snapshot idempotency header", async () => {
  const api = client()
  state.creatingPolls = 0
  const snapshot = await api.snapshot(SANDBOX_ID, { idempotencyKey: "k" })
  expect(snapshot.status).toBe("ready")
  expect(calls.find((call) => call.method === "POST")!.headers["idempotency-key"]).toBe("k")
})

test("the client never creates a restore when told to stop before", async () => {
  const before = new AbortController()
  before.abort()
  await expect(client().restore("snap_x", {}, { signal: before.signal })).rejects.toBeDefined()
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(0)
})
