import { expect, test } from "bun:test"
import { useScenarios } from "./support/scenario"

const scenario = useScenarios()

const report = { account: { login: "acme" }, period: { id: "2026-10" }, totalUsd: 8,
  spendLimit: { enabled: true, period: "2026-10", limitUsd: 10, remainingUsd: 2 } }

test("monthly usage shows spend, remaining and support, including unknown and disabled limits", async () => {
  let limit: { enabled: boolean; remainingUsd: number | null } = report.spendLimit
  const { vms } = await scenario({ intercept: route => route === "GET /v1/usage" ? Response.json({ ...report, spendLimit: { ...report.spendLimit, ...limit } }) : null })
  const usage = async () => {
    const result = await vms("usage")
    expect(result.code, result.stderr).toBe(0)
    return result.stdout
  }
  const enabled = await usage()
  expect(enabled).toContain("acme, 2026-10: $8.00")
  expect(enabled).toContain("$10.00, $2.00 left")
  expect(enabled).toContain("support@kyora.sh")
  limit = { enabled: true, remainingUsd: null }
  const unknown = await usage()
  expect(unknown).toContain("Monthly spend limit (2026-10): $10.00. Contact support@kyora.sh")
  expect(unknown).not.toContain("partial")
  limit.enabled = false
  expect(await usage()).toContain("Monthly spend limit: off")
})

test("usage fetches the account report and preserves all fields as JSON", async () => {
  const { server, vms } = await scenario({ intercept: () => Response.json(report) })
  const result = await vms("usage", "--json")
  expect(result.code, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual(report)
  expect(server.requests).toEqual(["GET /v1/usage"])
})
