import { expect, test } from "bun:test"

test("a runtime TypeError fails the adapter instead of reporting argument validation", async () => {
  const child = Bun.spawn(["bun", import.meta.dir + "/adapter.ts"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const input = {
    op: "call", client: { baseUrl: "http://127.0.0.1", token: "test" },
    method: "files.upload", args: { sandbox: "sb_a", files: [null] }, options: {},
  }
  child.stdin.write(JSON.stringify(input) + "\n")
  child.stdin.end()
  expect(await child.exited).not.toBe(0)
  expect(await new Response(child.stdout).text()).toBe("")
  expect(await new Response(child.stderr).text()).toContain("TypeError")
})
