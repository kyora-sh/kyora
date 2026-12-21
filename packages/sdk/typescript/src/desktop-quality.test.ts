import { expect, test } from "bun:test"
import { client, json } from "./testing/fake.js"

test("desktop quality preserves the revision and uses the settings route only", async () => {
  const revision = "a".repeat(32)
  const requested = { preset: "custom", maxFps: 15, maxMbps: 4 } as const
  const { kyora, requests } = client(() => json(200, { requested, applied: null, revision }))
  const current = await kyora.sandboxes.desktopQuality("sb_1")
  expect(current.applied).toBeNull()
  await kyora.sandboxes.setDesktopQuality("sb_1", { requested, revision: current.revision })
  expect(requests.map(r => [r.method, r.url.pathname])).toEqual(["GET", "PUT"].map(m => [m, "/v1/sandboxes/sb_1/desktop/quality"]))
  expect(requests[1]!.json).toEqual({ requested, revision })
})
