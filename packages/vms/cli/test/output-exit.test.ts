import { expect, test } from "bun:test"
import { execRoute, ID, stream, useScenarios } from "./support/scenario"

const scenario = useScenarios()

test("a command that exits right after printing a large result hands all of it to a pipe", async () => {
  const stdout = "x".repeat(1_000_000) + "\n"
  const stderr = "y".repeat(300_000)
  const { vms } = await scenario({ intercept: route => route === execRoute ? stream([
    { type: "stdout", data: stdout }, { type: "stderr", data: stderr }, { type: "exit", code: 3 },
  ]) : null })
  expect(await vms("exec", ID, "--", "build")).toEqual({ code: 3, stdout, stderr })
})
