import { expect, test } from "bun:test"
import { ID, notes, useScenarios } from "./support/scenario"

const scenario = useScenarios()

async function refused(args: string[], body: unknown, direct = false, anonymous = false) {
  const { env, vms } = await scenario({ intercept: route => route === "GET /v1/health" ? null : Response.json(body, { status: 429 }) }, direct)
  if (anonymous) delete env.KYORA_TOKEN
  const result = await vms(...args)
  expect(result.code).toBe(125)
  return notes(result.stderr).join("\n")
}

test("a 429 rate_limited is the server's own message alone, on every server it comes from", async () => {
  const cases: [string[], string, string, boolean?, boolean?][] = [
    [["create", "--no-wait"], "too many sandbox operations; wait briefly and try again", "create sandbox"],
    [["login"], "too many logins from this address; wait a minute", "login"],
    [["login"], "too many logins from this address; wait a minute", "login", false, true],
    [["domain", "add", "app.example.com", "--to", "web"], "too many custom domain requests; try again in a minute", "add app.example.com"],
    [["rm", ID], "slow down; retry in 2s", `destroy ${ID}`, true],
    [["computer", ID, "screenshot"], "slow down: this sandbox takes 10 computer calls a second; retry in 1s", `computer screenshot in ${ID}`, true],
  ]
  for (const [args, message, action, direct, anonymous] of cases) {
    expect(await refused(args, { error: "rate_limited", message }, direct, anonymous)).toBe(`${action}: ${message}`)
  }
})

test("a 429 with no code, or another code, keeps its old hint", async () => {
  for (const direct of [false, true]) {
    expect(await refused(["rm", ID], { message: "too many" }, direct)).toContain("limit of concurrent sandboxes")
    expect(await refused(["rm", ID], { error: "sandbox_limit", message: "too many" }, direct)).toContain("limit of concurrent sandboxes")
  }
  expect(await refused(["rm", ID], { error: "queue_limit", message: "too many" })).toContain("you already have that many creates waiting for capacity")
  expect(await refused(["rm", ID], { error: "exec_limit", message: "too many" }, true)).toContain("the sandbox has reached its concurrent exec limit")
})
