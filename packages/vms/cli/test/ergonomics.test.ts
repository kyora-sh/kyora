import { afterEach, expect, test } from "bun:test"
import { startFakeVmd, type FakeVmd } from "./support/fake-vmd"
import { baseEnv, cli, cliCommand } from "./support/fixtures"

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
  expect(result.stderr).toContain("back in: kyora vms attach brisk-otter · gone: kyora vms rm brisk-otter")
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
  expect(fresh).toContain("kyora vms login")
  expect(fresh).not.toContain("no API key")
  expect(vmd!.requests).toHaveLength(before)
  expect(await terminal([])).toContain("start a fresh VM: kyora vms new")
  expect(await terminal(["new", "brisk-otter"])).toContain("back in: kyora vms attach brisk-otter · gone: kyora vms rm brisk-otter")
  expect(vmd!.created).toHaveLength(1)
  expect(await terminal([])).toContain("back in: kyora vms attach <name>")
  expect(await terminal(["attach"])).toContain("back in: kyora vms attach brisk-otter")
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
