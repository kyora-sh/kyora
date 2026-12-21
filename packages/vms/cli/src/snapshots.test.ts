import { expect, test } from "bun:test"
import { VmsClient } from "./api"
import { calls, makeSandbox, SANDBOX_ID, server, state, useSnapshots } from "../test/support/snapshots"

useSnapshots()

const client = () => new VmsClient({ url: server.url.toString(), key: "kvms_test" })

test("client list labels, paging, ports and the snapshot idempotency header", async () => {
  state.sandboxesList = [
    makeSandbox({ id: "sb_match1", labels: { team: "a", env: "prod" } }),
    makeSandbox({ id: "sb_other1", labels: { team: "a" } }),
    makeSandbox({ id: "sb_none11", labels: {} }),
  ]
  const api = client()
  const filtered = await api.list({ labels: { team: "a", env: "prod" } })
  expect(filtered.map((sandbox) => sandbox.id)).toEqual(["sb_match1"])
  expect(calls.at(-1)!.query.getAll("label")).toEqual(["team=a", "env=prod"])
  calls.length = 0
  await api.list()
  expect(calls.at(-1)!.query.toString()).toBe("")
  state.listPaging = true
  expect((await api.list()).map((sandbox) => sandbox.id)).toEqual(["sb_page1", "sb_page2"])
  state.listPaging = false
  state.snapshotPaging = true
  expect((await api.snapshots()).map((snapshot) => snapshot.id)).toEqual(["snap_p1", "snap_p2"])
  state.snapshotPaging = false
  calls.length = 0
  const exposure = await api.expose("sb_test", 3000, { name: "my-app", public: true })
  expect(exposure.url).toBe("https://my-app.kyora.run")
  expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/sandboxes/sb_test/ports", body: { port: 3000, name: "my-app", public: true } })
  expect((await api.ports("sb_test"))[0]!.label).toBe("my-app")
  expect(calls.at(-1)).toMatchObject({ method: "GET", path: "/v1/sandboxes/sb_test/ports" })
  expect((await api.ports())[0]!.label).toBe("my-app")
  expect(calls.at(-1)).toMatchObject({ method: "GET", path: "/v1/ports" })
  await api.unexpose("sb_test", "my-app")
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/sandboxes/sb_test/ports/my-app" })
  await api.releaseName("my-app")
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/ports/my-app" })
  calls.length = 0
  state.creatingPolls = 0
  const snapshot = await api.snapshot(SANDBOX_ID, { idempotencyKey: "k" })
  expect(snapshot.status).toBe("ready")
  expect(calls.find((call) => call.method === "POST")!.headers["idempotency-key"]).toBe("k")
})

test("a 429 body's retryAfterMs wins over the whole-second Retry-After header", async () => {
  state.snapshotError = { status: 429, body: { error: "snapshot_quota", message: "too many snapshots", retryable: true, retryAfterMs: 1_250 } }
  const error = await client().snapshot(SANDBOX_ID).catch((caught: unknown) => caught)
  expect(error).toMatchObject({ code: "snapshot_quota", status: 429, retryAfterMs: 1_250 })
})

test("a listing that never stops paging fails instead of passing off a partial list", async () => {
  state.endlessPaging = true
  const error = await client().snapshots().catch((caught: unknown) => caught)
  expect(error).toMatchObject({ code: "too_many_pages" })
  expect(calls.filter((call) => call.path === "/v1/snapshots")).toHaveLength(100)
})

test("the client destroys a restore it was told to stop, and never creates one when told before", async () => {
  const before = new AbortController()
  before.abort()
  await expect(client().restore("snap_x", {}, { signal: before.signal })).rejects.toBeDefined()
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(0)
  const during = new AbortController()
  await expect(client().restore("snap_x", {}, { signal: during.signal, onProgress: () => during.abort() })).rejects.toBeDefined()
  expect(calls.some((call) => call.method === "DELETE" && call.path === "/v1/sandboxes/sb_restored1")).toBe(true)
})
