import { expect, test } from "bun:test"
import { UNDER_NATIVE } from "./support/fixtures"
import { useScenarios } from "./support/scenario"

const scenario = useScenarios()
const LOOKUPS = ["GET /v1/sandboxes/brisk-otter", "GET /v1/sandboxes/brisk-otter/resolve"]

for (const [verb, ...rest] of [["rename", "calm-pine"], ["ttl", "2h"], ["resize", "--disk", "40G"], ["rm"], ["exec", "--", "true"]] as const) {
  test(`${verb}: a lookup that answers without an id leads to no request without one`, async () => {
    const { vms, server } = await scenario({ intercept: (route) => LOOKUPS.includes(route) ? Response.json({ name: "brisk-otter" }) : null })
    const result = await vms(verb, "brisk-otter", ...rest)
    expect(server.requests.filter((route) => LOOKUPS.includes(route))).toHaveLength(1)
    expect(server.requests.filter((route) => /\/sandboxes\/(\/|$)/.test(route))).toEqual([])
    // the TypeScript CLI asks for a sandbox called undefined
    if (!UNDER_NATIVE) return
    expect(result.code).not.toBe(0)
    expect(result.stderr).toMatch(/(get|resolve) brisk-otter: the answer could not be read \(no id\)/)
    expect(server.requests.filter((route) => !route.startsWith("GET "))).toEqual([])
  })
}

test("run: a create that answers without an id leads to no request without one", async () => {
  const { vms, server } = await scenario({ intercept: (route) => route === "POST /v1/sandboxes" ? Response.json({ name: "brisk-otter" }, { status: 201 }) : null })
  const result = await vms("run", "--", "true")
  expect(server.requests.filter((route) => /\/sandboxes\/(\/|$)/.test(route))).toEqual([])
  if (!UNDER_NATIVE) return
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("create sandbox: the answer could not be read (no id)")
  expect(server.requests.filter((route) => !route.startsWith("GET "))).toEqual(["POST /v1/sandboxes"])
})

test("attach: a sandbox without an id is not attached to", async () => {
  const { vms, server } = await scenario({ intercept: (route) => LOOKUPS.includes(route) ? Response.json({ name: "brisk-otter" }) : null })
  const result = await vms("attach", "brisk-otter")
  expect(server.requests.filter((route) => /\/sandboxes\/(\/|$)/.test(route))).toEqual([])
  expect(result.code).toBe(125)
  if (UNDER_NATIVE) expect(result.stderr).toContain("get brisk-otter: the answer could not be read (no id)")
})
