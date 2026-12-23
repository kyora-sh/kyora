import { afterEach, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { terminal } from "./support/terminal"
import { startFakeVmd, type FakeVmd } from "./support/fake-vmd"
import { baseEnv, cli, cliCommand, tempDir } from "./support/fixtures"

let vmd: FakeVmd | undefined
afterEach(async () => { await vmd?.stop() })

test("CLI name UX: create stays scriptable, table/json, rename, ttl, multi-rm, sizes", async () => {
  vmd = await startFakeVmd()
  const env = baseEnv(vmd!.url)
  for (const verb of ["create", "new"]) expect((await cli([verb, ""], { env })).code).toBe(125)
  expect(vmd!.created).toHaveLength(0)
  const created = await cli(["create", "brisk-otter", "--size", "l", "--cpus", "4"], { env })
  expect(created.code).toBe(0)
  expect(created.stdout.trim()).toMatch(/^sb_/)
  expect(vmd!.created[0]).toMatchObject({ name: "brisk-otter", vcpus: 4, memoryMb: 16384 })
  expect((await cli(["rm", ""], { env })).code).toBe(125)
  expect((await cli(["ls", ""], { env })).code).toBe(125)
  expect(vmd!.sandboxes.size).toBe(1)
  const listed = await cli(["ls"], { env })
  expect(listed.stdout).toMatch(/NAME\s+ID\s+IMAGE\s+SIZE\s+NET\s+AGE\s+EXPIRES\s+IDLE\s+SHELLS/)
  expect(listed.stdout).toContain("brisk-otter")
  expect(listed.stdout).toContain("4/16G")
  const allJson = await cli(["ls", "--json"], { env })
  expect(JSON.parse(allJson.stdout)).toMatchObject({ sandboxes: [{ name: "brisk-otter", id: created.stdout.trim() }] })
  const json = await cli(["ls", "brisk-otter", "--json"], { env })
  expect(JSON.parse(json.stdout)).toMatchObject({ name: "brisk-otter", id: created.stdout.trim() })
  expect((await cli(["rename", "brisk-otter", "calm-fox"], { env })).code).toBe(0)
  expect((await cli(["ttl", "calm-fox", "2h", "--json"], { env })).code).toBe(0)
  expect((await cli(["ttl", "calm-fox", "9h"], { env })).code).toBe(0)
  const unlimited = await cli(["ttl", "calm-fox", "none", "--json"], { env })
  expect(unlimited.code).toBe(0)
  expect(JSON.parse(unlimited.stdout)).toMatchObject({ ttlSeconds: 0, expiresAt: null })
  expect((await cli(["ls"], { env })).stdout).toContain("no expiry")
  vmd!.options.maxTtlSeconds = 3600
  expect((await cli(["ttl", "calm-fox", "none"], { env })).code).toBe(125)
  expect((await cli(["ttl", "calm-fox", "2h"], { env })).code).toBe(125)
  delete vmd!.options.maxTtlSeconds
  expect((await cli(["exec", "calm-fox", "--", "echo", "hi"], { env })).stdout).toBe("hi\n")
  expect((await cli(["create", "tidy-wren"], { env })).code).toBe(0)
  const removed = await cli(["rm", "calm-fox", "tidy-wren"], { env })
  expect(removed.code).toBe(0)
  expect(removed.stdout).toContain("removed calm-fox")
  expect(vmd!.sandboxes.size).toBe(0)
}, 30_000)

test("new -- command works without a TTY, defaults and overrides; bare new doesn't create", async () => {
  vmd = await startFakeVmd()
  const env = baseEnv(vmd!.url)
  expect((await cli(["new"], { env })).code).toBe(125)
  expect(vmd!.created).toHaveLength(0)
  const result = await cli(["new", "brisk-otter", "--network", "none", "--ttl", "2h", "--", "echo", "hello"], { env })
  expect(result.code).toBe(0)
  expect(result.stdout).toBe("hello\n")
  expect(result.stderr).toContain("back in: kyora vm attach brisk-otter · gone: kyora vm rm brisk-otter")
  expect(vmd!.created[0]).toMatchObject({ network: "none", ttlSeconds: 7200, idleSeconds: 3600 })
})

test("real terminal: bare hints, new creates and attaches, attach picks the only sandbox", async () => {
  if (!Bun.which("python3")) return
  vmd = await startFakeVmd()
  const script = `
import os, pty, sys, time, json, select, signal
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
seen = b""
status = None
detached = False
deadline = time.time() + 8
try:
    while time.time() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.05)
        if ready:
            try:
                seen += os.read(fd, 65536)
            except OSError:
                break
        if not detached and b"\\x1b[2J" in seen:
            os.write(fd, b"~.")
            detached = True
        done, result = os.waitpid(pid, os.WNOHANG)
        if done:
            status = result
            break
    if status is None:
        done, status = os.waitpid(pid, os.WNOHANG)
        if not done:
            os.kill(pid, signal.SIGKILL)
            _, status = os.waitpid(pid, 0)
    print(json.dumps({"code": os.waitstatus_to_exitcode(status), "seen": seen.decode("utf-8", "replace")}))
finally:
    os.close(fd)
`
  const terminal = async (args: string[], extra: Record<string, string> = {}) => {
    const env = Object.fromEntries(Object.entries(baseEnv(vmd!.url, { TERM: "xterm-256color", ...extra })).filter(([, value]) => value !== undefined)) as Record<string, string>
    const proc = Bun.spawn(["python3", "-c", script, ...cliCommand(), ...args], { env, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    expect([code, err]).toEqual([0, ""])
    const report = JSON.parse(out) as { code: number; seen: string }
    expect(report.code).toBe(0)
    return report.seen
  }
  const before = vmd!.requests.length
  const fresh = await terminal([], { KYORA_VMS_KEY: "", KYORA_TOKEN: "" })
  expect(fresh).toContain("kyora vm login")
  expect(fresh).not.toContain("no API key")
  expect(vmd!.requests).toHaveLength(before)
  expect(await terminal([])).toContain("start a fresh VM: kyora vm new")
  expect(await terminal(["new", "brisk-otter"])).toContain("back in: kyora vm attach brisk-otter · gone: kyora vm rm brisk-otter")
  expect(vmd!.created).toHaveLength(1)
  expect(await terminal([])).toContain("back in: kyora vm attach <name>")
  expect(await terminal(["attach"])).toContain("back in: kyora vm attach brisk-otter")
}, 40_000)

test("legacy full ids delete against an older server without a resolver; a GET-expanded prefix never does", async () => {
  const legacy = "sb_AbCdEfGhIjKl_nOp"
  const longer = `${legacy}suffix`
  const requests: string[] = []
  let exact = true
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    const path = new URL(request.url).pathname
    requests.push(`${request.method} ${path}`)
    if (path.endsWith("/resolve")) return Response.json({ error: "not_found", message: "no such route" }, { status: 404 })
    if (request.method === "GET" && path === "/v1/sandboxes") return Response.json({ sandboxes: [{ id: exact ? legacy : longer }] })
    if (request.method === "GET" && path === `/v1/sandboxes/${legacy}`) return Response.json({ id: exact ? legacy : longer, name: "legacy" })
    if (request.method === "DELETE" && path === `/v1/sandboxes/${legacy}`) return new Response(null, { status: 204 })
    return Response.json({ error: "not_found", message: "no such route" }, { status: 404 })
  } })
  try {
    const env = baseEnv(server.url.toString())
    expect((await cli(["ls", legacy, "--json"], { env })).code).toBe(0)
    requests.length = 0
    expect((await cli(["rm", legacy], { env })).code).toBe(0)
    expect(requests).toContain(`GET /v1/sandboxes/${legacy}`)
    expect(requests).toContain(`DELETE /v1/sandboxes/${legacy}`)
    expect(requests).not.toContain("GET /v1/sandboxes")
    exact = false
    requests.length = 0
    expect((await cli(["rm", legacy], { env })).code).toBe(125)
    expect(requests.filter((r) => r.startsWith("DELETE"))).toEqual([])
    expect(requests).not.toContain("GET /v1/sandboxes")
  } finally {
    server.stop(true)
  }
})

async function setup() {
  vmd = await startFakeVmd()
  return baseEnv(vmd.url)
}

async function create(name: string) {
  const result = await cli(["create", name], { env: baseEnv(vmd!.url) })
  expect(result.code).toBe(0)
  return vmd!.sandboxes.get(result.stdout.trim())!
}

test("new creates with interactive defaults before attaching main, carrying a command", async () => {
  const env = await setup()
  vmd!.options.defaultTtlSeconds = 5400
  const term = terminal(["new", "brisk-otter", "--", "htop"], env)
  await term.see("[window: htop]")
  term.type("~.")
  expect(await term.done).toBe(0)
  expect(vmd!.created[0]).toMatchObject({ name: "brisk-otter", network: "registries", idleSeconds: 3600 })
  expect(vmd!.created[0]).not.toHaveProperty("ttlSeconds")
  const created = [...vmd!.sandboxes.values()][0]!
  expect(Math.round((Date.parse(created.expiresAt!) - Date.parse(created.createdAt)) / 60_000)).toBe(90)
  expect(vmd!.tty.attaches).toMatchObject([{ sandbox: created.id, name: "main" }])
  expect(term.output).toContain("kyora vm attach brisk-otter")
})

test("attach without an argument: none, one, several and a TTY picker", async () => {
  const env = await setup()
  expect((await cli(["attach"], { env })).stderr).toContain("kyora vm new")
  const first = await create("brisk-otter")
  const attach = async (args: string[], id: string, pick = false) => {
    const term = terminal(["attach", ...args], env)
    if (pick) {
      await term.see("attach to [1]")
      term.type("2\r")
    }
    await term.see("\x1b[2J")
    expect(vmd!.tty.attaches.at(-1)?.sandbox).toBe(id)
    term.type("~.")
    expect(await term.done).toBe(0)
  }
  await attach([], first.id)
  const second = await create("calm-fox")
  expect((await cli(["attach"], { env })).stderr).toContain("several sandboxes")
  await attach([], second.id, true)
  vmd!.requests.length = 0
  await attach(["brisk-otter"], first.id)
  expect(vmd!.requests).toContain("GET /v1/sandboxes/brisk-otter")
  expect(vmd!.requests).not.toContain("GET /v1/sandboxes")
}, 30_000)

async function completion(shell: string) {
  const result = await cli(["completion", shell], { env: baseEnv(vmd!.url) })
  expect(result.code).toBe(0)
  return result.stdout
}

test("completion scripts and five-second cache include sandbox names", async () => {
  const env = await setup()
  await create("brisk-otter")
  for (const sh of ["bash", "zsh", "fish"]) {
    const script = await completion(sh)
    expect(script).toContain("__complete")
    expect(script).toContain("attach")
  }
  const bad = await cli(["completion", "powershell"], { env })
  expect(bad.code).toBe(125)
  expect(bad.stderr).toContain("bash, zsh or fish")
  const tmp = await tempDir("cache")
  const names = async () => (await cli(["__complete"], { env: { ...env, TMPDIR: tmp } })).stdout.trim().split("\n")
  try {
    expect(await names()).toEqual(["brisk-otter"])
    await create("tidy-wren")
    expect(await names()).toEqual(["brisk-otter"])
    expect(vmd!.requests.filter((request) => request === "GET /v1/sandboxes")).toHaveLength(1)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}, 30_000)

test("images completes like image, under kyora and kyora vm", async () => {
  await setup()
  const script = `${await completion("bash")}
for words in "kyora image ch" "kyora images ch" "kyora vm image ch" "kyora vm images ch" "kyora vms image ch" "kyora vms images ch" "kyora-vms images ch"; do
  read -ra COMP_WORDS <<< "$words"
  COMP_CWORD=$((\${#COMP_WORDS[@]} - 1))
  _kyora
  printf '%s\\n' "\${COMPREPLY[*]}"
done
`
  const proc = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  expect([out, err, code]).toEqual(["check\n".repeat(7), "", 0])
  expect(await completion("zsh")).toContain("$words[2] == (image|images)")
  expect(await completion("zsh")).toContain("$words[n] == (image|images)")
  expect(await completion("zsh")).toContain("CURRENT == 2 )); then candidates=(vm detach ")
  expect(await completion("zsh")).toContain("$words[2] == (vm|vms)")
  expect(await completion("fish")).toContain("complete -c kyora -n '__fish_use_subcommand' -a 'vm detach ")
  expect(await completion("fish")).toContain("__fish_seen_subcommand_from image images; and not __fish_seen_subcommand_from vm vms")
  expect(await completion("fish")).toContain("__fish_seen_subcommand_from vm vms; and __fish_seen_subcommand_from image images'")
})

test("leading-dash names work after --, including remote command separators", async () => {
  await setup()
  const env = baseEnv(vmd!.url)
  expect((await cli(["create", "--", "-box"], { env })).code).toBe(0)
  const fresh = await cli(["new", "--name=-fresh", "--", "echo", "fresh"], { env })
  expect(fresh.code).toBe(0)
  expect(fresh.stderr).toContain("back in: kyora vm attach -- -fresh · gone: kyora vm rm -- -fresh")
  expect(JSON.parse((await cli(["ls", "--json", "--", "-box"], { env })).stdout)).toMatchObject({ name: "-box" })
  expect((await cli(["exec", "--", "-box", "--", "echo", "escaped"], { env })).stdout).toBe("escaped\n")
  expect((await cli(["shell", "--list", "--", "-box"], { env })).code).toBe(0)
  expect((await cli(["computer", "--", "-box", "type", "--", "-text"], { env })).code).toBe(0)
  expect(vmd!.computer.at(-1)?.action).toEqual({ action: "type", text: "-text" })
  expect((await cli(["rename", "--", "-box", "-renamed"], { env })).code).toBe(0)
  expect((await cli(["ttl", "--", "-renamed", "2h"], { env })).code).toBe(0)
  expect((await cli(["rm", "--", "-renamed"], { env })).code).toBe(0)
}, 30_000)

test("rm cannot turn a stale prefix read into an unchecked full-id DELETE", async () => {
  await setup()
  const first = await create("brisk-otter")
  const second = await create("calm-fox")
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
    expect((await cli(["rm", second.id], { env })).code).toBe(0)
    expect((await cli(["rm", "sb_00000000"], { env })).code).toBe(0)
    expect(vmd!.sandboxes.size).toBe(0)
  } finally {
    proxy.stop(true)
  }
}, 30_000)

test("non-TTY rm --all refuses before DELETE and --yes is an explicit override", async () => {
  await setup()
  await create("brisk-otter")
  await create("calm-fox")
  const env = baseEnv(vmd!.url)
  const refused = await cli(["rm", "--all"], { env })
  expect(refused.code).toBe(125)
  expect(refused.stderr).toContain("--yes")
  expect(vmd!.sandboxes.size).toBe(2)
  expect(vmd!.requests.filter((request) => request.startsWith("DELETE"))).toEqual([])
  expect((await cli(["rm", "--all", "--yes"], { env })).code).toBe(0)
  expect(vmd!.sandboxes.size).toBe(0)
}, 30_000)

test("shell resolves names by GET, looks up ambiguous-length ids and accepts absent legacy ids", async () => {
  const env = await setup()
  const sandbox = { id: "sb_abcdef_wIVUMTr4Ov2p5ef6", name: "brisk-otter" }
  const legacy = "sb_AbCdEfGhIjKl_nOp"
  let listed: typeof sandbox[] = []
  vmd!.options.respond = (_, url) => {
    if (url.pathname === "/v1/sandboxes/brisk-otter") return Response.json(sandbox)
    if (url.pathname === "/v1/sandboxes") return Response.json({ sandboxes: listed })
    if (url.pathname.endsWith("/tty/sessions")) return Response.json({ sessions: [] })
    return null
  }
  for (const [input, id] of [[sandbox.name, sandbox.id], [legacy, legacy], [sandbox.id.slice(0, 19), sandbox.id]] as const) {
    if (input === sandbox.id.slice(0, 19)) listed = [sandbox]
    vmd!.requests.length = 0
    expect((await cli(["shell", input, "--list"], { env })).code).toBe(0)
    expect(vmd!.requests.filter((r) => r.includes("/sandboxes"))).toEqual([
      input === sandbox.name ? "GET /v1/sandboxes/brisk-otter" : "GET /v1/sandboxes",
      "GET /v1/sandboxes/" + id + "/tty/sessions",
    ])
  }
})

test("rm refuses names and prefixes without the resolver, full ids go directly to DELETE", async () => {
  const env = await setup()
  const box = await create("brisk-otter")
  vmd!.options.respond = (_, url) => url.pathname.endsWith("/resolve") ? Response.json({ error: "not_found", message: "no such route" }, { status: 404 }) : null
  for (const input of ["sb_00000000", box.name!]) {
    vmd!.requests.length = 0
    const result = await cli(["rm", input], { env })
    expect(result.code).toBe(125)
    expect(result.stderr).toContain("no such route")
    expect(vmd!.requests.filter((r) => r.includes("/sandboxes"))).toEqual(["GET /v1/sandboxes/" + input + "/resolve"])
  }
  vmd!.requests.length = 0
  expect((await cli(["rm", box.id], { env })).code).toBe(0)
  expect(vmd!.requests.filter((r) => r.includes("/sandboxes"))).toEqual(["DELETE /v1/sandboxes/" + box.id])
})
