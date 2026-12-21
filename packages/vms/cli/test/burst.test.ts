import { expect, test } from "bun:test"
import { useScenarios } from "./support/scenario"

const scenario = useScenarios()

test("CLI sends fractional allocation and elastic fields on the existing create endpoint", async () => {
  const { server, vms } = await scenario({
    intercept: route => route === "GET /v1/health" ? Response.json({ ok: true, features: ["vm.burst"] }) : null,
  }, true)
  const shape = { vcpus: 8, allocatedVcpus: 0.5, cpuLimit: 0.75, memoryMb: 1024, maxMemoryMb: 4096, autoscale: true }
  const result = await vms("create", "--cpus", "8", "--allocated-cpus", "0.5", "--cpu-limit", "0.75", "--memory", "1G", "--max-memory", "4G", "--autoscale")
  expect(result.code, result.stderr).toBe(0)
  expect(server.created[0]).toMatchObject(shape)
  expect(server.requests.filter(route => route !== "GET /v1/health")).toEqual(["POST /v1/sandboxes"])
})
