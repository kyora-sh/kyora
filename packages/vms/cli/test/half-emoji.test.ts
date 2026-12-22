import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { cli, write } from "./support/fixtures"
import { failure, ID, stream, useScenarios } from "./support/scenario"

/** a server that cuts a string in the middle of an emoji sends half of it, as an escape */
const HALF = "\ud83d"
const scenario = useScenarios()

describe("half an emoji in a server's string", () => {
  test("a command's output and its exit code arrive", async () => {
    const events = [
      { type: "started", id: "a".repeat(32), resumable: false },
      { type: "stdout", data: `one ${HALF}` },
      { type: "stdout", data: "\ude00 two\n" },
      { type: "stderr", data: `three ${HALF} \u{1f600}\n` },
      { type: "exit", code: 7, signal: null, note: HALF },
    ]
    const { vms } = await scenario({ exec: () => stream(events) })
    const id = (await vms("create")).stdout.trim()
    const result = await vms("exec", id, "--", "true")
    expect(result.stdout).toBe("one \ufffd\ufffd two\n")
    expect(result.stderr).toStartWith("three \ufffd \u{1f600}\n")
    expect(result.code).toBe(7)
    expect((await vms("exec", id, "--json", "--", "true")).stdout).toBe(events.map((event) => `${JSON.stringify(event)}\n`).join(""))
  })

  test("a command's error says what the server said", async () => {
    const { vms } = await scenario({ exec: () => stream([{ type: "started", id: "a".repeat(32), resumable: false }, { type: "error", message: `no space ${HALF}` }]) })
    const result = await vms("exec", (await vms("create")).stdout.trim(), "--", "true")
    expect(result.stderr).toContain("remote error: no space \ufffd\n")
    expect(result.code).toBe(125)
  })

  test("a refusal keeps its code, and with it what the CLI does about it", async () => {
    const { vms } = await scenario({
      respond: (request) => (request.method === "POST" ? failure(503, "image_unavailable", `no node has ${HALF}`) : failure(404, "not_found", `no sandbox ${HALF}`, { ended: "expired", endedCause: "expired" })),
    })
    const create = await vms("create", "--image", "platform")
    expect(create.stderr).toContain("no node has \ufffd")
    expect(create.code).toBe(123)
    expect((await vms("rename", ID, "fox")).stderr).toContain("no sandbox \ufffd: its lifetime (ttlSeconds) ran out")
  })

  test("a listing shows it, and --json passes it on", async () => {
    const answer = { sandboxes: [{ id: ID, name: `otter ${HALF}`, status: "running", network: "none", vcpus: 2, memoryMb: 2048, diskGb: 10, expiresAt: null, createdAt: "2026-12-01T00:00:00.000Z" }] }
    const { vms } = await scenario({ respond: () => Response.json(answer) })
    expect((await vms("ls")).stdout).toContain("otter \ufffd ")
    expect((await vms("ls", "--json")).stdout).toBe(`${JSON.stringify(answer, null, 2)}\n`)
  })

  test("a login file that holds it is read, and written back as it was", async () => {
    const { server, cwd } = await scenario()
    const path = ".config/kyora/credentials.json"
    const other = { url: "https://other.example", token: "t", login: `otter ${HALF}` }
    await write(cwd, path, JSON.stringify({ [server.url]: { url: server.url, token: "x" }, [other.url]: other }))
    const result = await cli(["logout"], { cwd, env: { HOME: cwd, KYORA_VMS_URL: server.url } })
    expect(result.code, result.stderr).toBe(0)
    expect(await readFile(join(cwd, path), "utf8")).toBe(`${JSON.stringify({ [other.url]: other }, null, 2)}\n`)
  })
})
