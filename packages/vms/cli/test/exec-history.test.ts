import { expect, test } from "bun:test"
import { notes, stream, useScenarios } from "./support/scenario"

const scenario = useScenarios()
const history = "r_AbCdEfGh-_123456"
const command = "a".repeat(32)

test("vms exec and vms new -- cmd use only the header's history id, else the command's id", async () => {
  for (const source of ["header", "event", "none"]) {
    const { vms } = await scenario({ exec: () => stream([
      { type: "started", id: command, resumable: true, historyId: source === "event" ? history : undefined },
      { type: "error", message: "boom" },
    ], source === "header" ? { "x-kyora-exec-history": history } : {}) })
    const created = await vms("create")
    expect(created.code, created.stderr).toBe(0)
    for (const args of [["exec", created.stdout.trim()], ["new"]]) {
      const result = await vms(...args, "--", "true")
      expect(result.code).toBe(125)
      expect(notes(result.stderr)).toContain(`exec ${source === "header" ? history : command}: remote error: boom`)
    }
  }
}, 15_000)

test("an image build's exec failure names the history id the same way", async () => {
  for (const header of [true, false]) {
    let calls = 0
    const { vms } = await scenario({ exec: () => ++calls === 1
      ? stream([{ type: "stdout", data: '{"id":"full-0123"}' }, { type: "exit", code: 0 }])
      : stream([{ type: "started", id: command, resumable: true, historyId: header ? undefined : history }, { type: "error", message: "boom" }], header ? { "x-kyora-exec-history": history } : {}) })
    const result = await vms("image", "build", "ci-web", "--from", "gha-runner", "--package", "jq")
    expect(result.code, result.stderr).toBe(1)
    expect(result.stderr).toContain(`exec ${header ? history : command}: remote error: boom`)
    expect(calls).toBe(2)
  }
}, 15_000)
