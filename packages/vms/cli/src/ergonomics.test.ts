import { afterEach, expect, test } from "bun:test"
import { VmsClient, type Sandbox } from "./api"
import { completion, completionNames } from "./completion"
import { attachSandbox, newSandbox, selectSandbox } from "./ergonomics"
import { friendlyName, resolveDestructiveTarget, resolveTarget, resolveSandbox, sandboxArgs, shortIds, validName } from "./names"
import { KEY, startFakeVmd, type FakeVmd } from "../test/support/fake-vmd"
import { baseEnv, cli } from "../test/support/fixtures"

let vmd: FakeVmd | undefined
afterEach(async () => { await vmd?.stop() })

async function setup() {
  vmd = await startFakeVmd()
  return new VmsClient({ url: vmd.url, key: KEY, keySource: "test", urlSource: "test", credentials: "/dev/null" })
}

const box = (id: string, name?: string) => ({ id, name } as Sandbox)

test("names validate and generated names are friendly", () => {
  for (const name of ["brisk-otter", "a", "a".repeat(32), "a-0"]) expect(validName(name)).toBe(name)
  for (const name of ["", "UPPER", "with_space", "a".repeat(33), "a.b", "a/b"]) expect(() => validName(name)).toThrow("name must")
  for (let i = 0; i < 100; i++) expect(friendlyName()).toMatch(/^[a-z]+-[a-z]+$/)
})

test("resolution: exact name/id, unique prefixes, ambiguity and missing", () => {
  const sandboxes = [box("sb_abc111", "brisk-otter"), box("sb_abc222", "calm-fox"), box("sb_def333")]
  expect(resolveSandbox(sandboxes, "brisk-otter")).toBe(sandboxes[0]!)
  expect(resolveSandbox(sandboxes, "sb_abc111")).toBe(sandboxes[0]!)
  expect(resolveSandbox(sandboxes, "sb_def")).toBe(sandboxes[2]!)
  expect(() => resolveSandbox(sandboxes, "sb_abc")).toThrow("brisk-otter  sb_abc111\n  calm-fox  sb_abc222")
  expect(() => resolveSandbox(sandboxes, "missing")).toThrow("no sandbox")
  expect(() => resolveSandbox(sandboxes, "")).toThrow("must not be empty")
  const ids = shortIds(sandboxes)
  expect(new Set(ids).size).toBe(3)
  ids.forEach((id, i) => expect(resolveSandbox(sandboxes, id)).toBe(sandboxes[i]!))
})

test("new creates with interactive defaults before attaching main, carrying a command", async () => {
  const api = await setup()
  vmd!.options.defaultTtlSeconds = 5400
  const calls: unknown[] = []
  const open = async (_api: VmsClient, id: string, options: Parameters<typeof attachSandbox>[2]) => {
    calls.push({ id, options, present: vmd!.sandboxes.has(id) })
    return 0
  }
  expect(await newSandbox(api, { name: "brisk-otter" }, 0, { io: { isTTY: true } as any, cmd: ["htop"] }, open)).toBe(0)
  expect(vmd!.created[0]).toMatchObject({ name: "brisk-otter", network: "registries", idleSeconds: 3600 })
  expect(vmd!.created[0]).not.toHaveProperty("ttlSeconds")
  const created = [...vmd!.sandboxes.values()][0]!
  expect(Math.round((Date.parse(created.expiresAt!) - Date.parse(created.createdAt)) / 60_000)).toBe(90)
  expect(calls[0]).toMatchObject({ present: true, options: { name: "main", sandboxName: "brisk-otter", cmd: ["htop"] } })
})

test("attach without an argument: none, one, several and a TTY picker", async () => {
  const api = await setup()
  await expect(selectSandbox(api, undefined, false)).rejects.toThrow("kyora vms new")
  const first = await api.create({ name: "brisk-otter" })
  expect((await selectSandbox(api, undefined, false)).id).toBe(first.id)
  const second = await api.create({ name: "calm-fox" })
  await expect(selectSandbox(api, undefined, false)).rejects.toThrow("several sandboxes")
  expect((await selectSandbox(api, undefined, true, async () => "2")).id).toBe(second.id)
  expect((await selectSandbox(api, "brisk-otter", false)).id).toBe(first.id)
})

test("completion scripts and five-second cache include sandbox names", async () => {
  const api = await setup()
  await api.create({ name: "brisk-otter" })
  for (const sh of ["bash", "zsh", "fish"]) {
    expect(completion(sh)).toContain("__complete")
    expect(completion(sh)).toContain("attach")
    expect((await cli(["completion", sh], { env: baseEnv(vmd!.url) })).code).toBe(0)
  }
  expect(() => completion("powershell")).toThrow("bash, zsh or fish")
  const cacheKey = crypto.randomUUID()
  expect(await completionNames(api, cacheKey)).toEqual(["brisk-otter"])
  await api.create({ name: "tidy-wren" })
  expect(await completionNames(api, cacheKey)).toEqual(["brisk-otter"])
})

test("images completes like image, under kyora and kyora vms", async () => {
  const script = `${completion("bash")}
for words in "kyora image ch" "kyora images ch" "kyora vms image ch" "kyora vms images ch" "kyora-vms images ch"; do
  read -ra COMP_WORDS <<< "$words"
  COMP_CWORD=$((\${#COMP_WORDS[@]} - 1))
  _kyora
  printf '%s\\n' "\${COMPREPLY[*]}"
done
`
  const proc = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  expect([out, err, code]).toEqual(["check\n".repeat(5), "", 0])
  expect(completion("zsh")).toContain("$words[2] == (image|images)")
  expect(completion("zsh")).toContain("$words[n] == (image|images)")
  expect(completion("fish")).toContain("__fish_seen_subcommand_from image images; and not __fish_seen_subcommand_from vms")
  expect(completion("fish")).toContain("__fish_seen_subcommand_from vms; and __fish_seen_subcommand_from image images'")
})

test("names use authoritative get before list; an old full id remains idempotent", async () => {
  const sandbox = box("sb_abcdef_wIVUMTr4Ov2p5ef6", "brisk-otter")
  const api = { get: async () => sandbox, list: async () => { throw new Error("stale list must not be used") } }
  expect(await resolveTarget(api, "brisk-otter")).toBe(sandbox.id)
  expect(await selectSandbox(api, "brisk-otter", false)).toBe(sandbox)
  expect(await resolveTarget({ ...api, list: async () => [] }, "sb_AbCdEfGhIjKl_nOp")).toBe("sb_AbCdEfGhIjKl_nOp")
  expect(await resolveTarget({ ...api, list: async () => [sandbox] }, sandbox.id.slice(0, 19))).toBe(sandbox.id)
})

test("leading-dash names work after --, including remote command separators", async () => {
  await setup()
  const env = baseEnv(vmd!.url)
  expect((await cli(["create", "--", "-box"], { env })).code).toBe(0)
  const fresh = await cli(["new", "--name=-fresh", "--", "echo", "fresh"], { env })
  expect(fresh.code).toBe(0)
  expect(fresh.stderr).toContain("back in: kyora vms attach -- -fresh · gone: kyora vms rm -- -fresh")
  expect(JSON.parse((await cli(["ls", "--json", "--", "-box"], { env })).stdout)).toMatchObject({ name: "-box" })
  expect((await cli(["exec", "--", "-box", "--", "echo", "escaped"], { env })).stdout).toBe("escaped\n")
  expect(sandboxArgs("shell", [], ["-box"])).toEqual({ positionals: ["-box"], tail: null })
  expect(sandboxArgs("computer", [], ["-box", "type", "--", "-text"])).toEqual({ positionals: ["-box", "type"], tail: ["-text"] })
  expect((await cli(["rename", "--", "-box", "-renamed"], { env })).code).toBe(0)
  expect((await cli(["ttl", "--", "-renamed", "2h"], { env })).code).toBe(0)
  expect((await cli(["rm", "--", "-renamed"], { env })).code).toBe(0)
}, 30_000)

test("rm cannot turn a stale prefix read into an unchecked full-id DELETE", async () => {
  const api = await setup()
  const first = await api.create({ name: "brisk-otter" })
  const second = await api.create({ name: "calm-fox" })
  const requests: string[] = []
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const url = new URL(request.url)
    requests.push(`${request.method} ${url.pathname}`)
    if (request.method === "GET" && url.pathname === "/v1/sandboxes") return Response.json({ sandboxes: [first] })
    if (url.pathname.endsWith("/resolve")) {
      const input = decodeURIComponent(url.pathname.split("/").at(-2)!)
      const matches = [...vmd!.sandboxes.values()].filter((s) => s.id === input || s.name === input || s.id.startsWith(input))
      if (matches.length > 1) return Response.json({ error: "ambiguous_prefix", message: `ambiguous: ${matches.map((s) => s.id).join(", ")}` }, { status: 409 })
      return Response.json({ id: matches[0]!.id })
    }
    return fetch(new Request(`${vmd!.url}${url.pathname}${url.search}`, request))
  } })
  try {
    const env = baseEnv(proxy.url.toString())
    expect((await cli(["ls", "sb_00000000", "--json"], { env })).code).toBe(0)
    const removed = await cli(["rm", "sb_00000000"], { env })
    expect(removed.code).toBe(125)
    expect(removed.stderr).toContain(second.id)
    for (const args of [["rename", "sb_00000000", "eager-owl"], ["ttl", "sb_00000000", "2h"], ["shell", "sb_00000000", "--kill", "main"]]) {
      const result = await cli(args, { env })
      expect(result.code).toBe(125)
      expect(result.stderr).toContain(second.id)
    }
    expect(requests.filter((request) => request.startsWith("PATCH"))).toEqual([])
    expect(vmd!.sandboxes.size).toBe(2)
    expect(requests.filter((request) => request.startsWith("DELETE"))).toEqual([])
    expect(requests).toContain("GET /v1/sandboxes/sb_00000000/resolve")
    await api.destroy(second.id)
    expect((await cli(["rm", "sb_00000000"], { env })).code).toBe(0)
    expect(vmd!.sandboxes.size).toBe(0)
  } finally {
    proxy.stop(true)
  }
})

test("non-TTY rm --all refuses before DELETE and --yes is an explicit override", async () => {
  const api = await setup()
  await api.create({ name: "brisk-otter" })
  await api.create({ name: "calm-fox" })
  const env = baseEnv(vmd!.url)
  const refused = await cli(["rm", "--all"], { env })
  expect(refused.code).toBe(125)
  expect(refused.stderr).toContain("--yes")
  expect(vmd!.sandboxes.size).toBe(2)
  expect(vmd!.requests.filter((request) => request.startsWith("DELETE"))).toEqual([])
  expect((await cli(["rm", "--all", "--yes"], { env })).code).toBe(0)
  expect(vmd!.sandboxes.size).toBe(0)
})

test("destructive resolution fails closed when the authoritative endpoint is unavailable", async () => {
  let reads = 0
  const api = {
    resolve: async () => { throw new Error("no such route") },
    get: async () => { reads++; return box("sb_0000000000000001", "brisk-otter") },
    list: async () => { reads++; return [box("sb_0000000000000001", "brisk-otter")] },
  }
  for (const input of ["sb_00000000", "brisk-otter"]) await expect(resolveDestructiveTarget(api, input)).rejects.toThrow("no such route")
  expect(reads).toBe(0)
  expect(await resolveDestructiveTarget(api, "sb_0000000000000001")).toBe("sb_0000000000000001")
})
