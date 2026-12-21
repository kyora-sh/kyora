import { expect, test } from "bun:test"

/** L1, for the library: a restore or create that asked for shareable: false and wasn't told so is destroyed and refused */
test("VmsClient.create fails closed on an unconfirmed shareable: false, for creates and restores alike", async () => {
  const { ApiError, VmsClient } = await import("./library")
  const seen: Array<{ method: string; path: string }> = []
  let confirm = false
  const legacy = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    seen.push({ method: request.method, path })
    if (request.method === "DELETE") return new Response(null, { status: 204 })
    const body = await request.json() as Record<string, unknown>
    // a server from before the flag: no `shareable` in its answer (a restore answers 202, starting)
    const sandbox = { id: "sb_abcdef_abcdefghijklmnop", status: body.fromSnapshot ? "starting" : "running", ...(confirm ? { shareable: false } : {}) }
    return Response.json(sandbox, { status: body.fromSnapshot ? 202 : 201 })
  } })
  try {
    const client = new VmsClient({ url: legacy.url.toString().replace(/\/$/, ""), key: "kyora_fake" })
    for (const spec of [{ name: "private-run", shareable: false }, { name: "private-restore", shareable: false, fromSnapshot: "snap_abcdefghijklmnop" }]) {
      const failed = await client.create(spec).then(() => null, (error: unknown) => error)
      expect(failed).toBeInstanceOf(ApiError)
      expect(failed).toMatchObject({ code: "share_policy_unconfirmed" })
      expect(seen.at(-1)).toEqual({ method: "DELETE", path: "/v1/sandboxes/sb_abcdef_abcdefghijklmnop" })
    }
    confirm = true
    expect(await client.create({ name: "private-run", shareable: false })).toMatchObject({ shareable: false })
    expect(seen.at(-1)!.method).toBe("POST")
  } finally {
    legacy.stop(true)
  }
})
