import { expect, test } from "bun:test"
import { TOKEN } from "./support/fake-vmd"
import { cliCommand, KYORA_ENTRY, waitFor } from "./support/fixtures"
import { failure, useScenarios } from "./support/scenario"
import { stripDenoLineClears } from "./support/terminal"

const scenario = useScenarios()
const sample = (at: number) => ({
  verifiedAt: { cpuUsec: at, memMbSeconds: at, netRxBytes: at, netTxBytes: at, diskUsedBytes: at },
  gaps: { cpuUsec: 0, memMbSeconds: 0, netRxBytes: 0, netTxBytes: 0, diskUsedBytes: 0 },
  sampledAt: at, receivedAt: at, startedAt: "2026-10-13T10:00:00Z", cpuUsec: at === 3000 ? 5e6 : 1e6,
  memMbSeconds: at === 3000 ? 5120 : 1024, netRxBytes: 100, netTxBytes: 200, diskUsedBytes: 2 ** 30,
  wallSeconds: at === 3000 ? 3 : 1, memoryMb: 8192, memoryGapMs: 0, lifetime: "vm", generation: "host", sequence: null, resets: 0,
})
const stats = (at: number) => Response.json({ account: "fixture", at, sandboxes: [
  { id: "sb_fixture", name: "builder", region: "eu", vcpus: 4, memoryMb: 8192, diskGb: 30, sample: sample(at) },
] })

test("top authenticates its stats reads and rejects older servers", async () => {
  const calls: unknown[] = []
  const { kyora } = await scenario({ intercept: (_, request) => {
    const url = new URL(request.url)
    calls.push([request.method, url.pathname + url.search, request.headers.get("authorization")])
    return calls.length <= 2 ? stats(calls.length === 1 ? 1000 : 3000) : Response.json({ sandboxes: [] })
  } })
  expect(JSON.parse((await kyora("top", "--json")).stdout)[0].name).toBe("builder")
  const old = await kyora("top", "--once")
  expect(old.code).toBe(125)
  expect(old.stderr).toContain("does not support top")
  expect(calls).toEqual(Array(3).fill(["GET", "/v1/sandboxes?stats=1", `Bearer ${TOKEN}`]))
}, 10_000)

test("--once ignores repeated and backward reports, and stops even if a poll hangs", async () => {
  await Promise.all(["repeated", "backward", "stuck", "hanging"].map(async mode => {
    let calls = 0
    let aborted = false
    const { kyora } = await scenario({ intercept: (_, request) => {
      if (++calls === 1) return stats(1000)
      if (mode === "hanging") return new Promise<Response>(resolve => request.signal.addEventListener("abort", () => {
        aborted = true
        resolve(stats(3000))
      }))
      if (mode === "stuck") return stats(1000)
      return stats(calls >= 4 ? 3000 : mode === "repeated" ? 1000 : 500)
    } })
    const started = Date.now()
    const result = await kyora("top", "--once", "--json")
    expect(result.code, result.stderr).toBe(0)
    const stale = mode === "stuck" || mode === "hanging"
    expect(JSON.parse(result.stdout)[0]).toMatchObject({ name: "builder", cpuPercent: stale ? null : 50 })
    if (!stale) expect(calls).toBe(4)
    else {
      expect(calls).toBeGreaterThan(1)
      expect(Date.now() - started).toBeLessThan(22_000)
      if (mode === "hanging") await waitFor(() => aborted, 1000, "deadline cancellation")
    }
  }))
}, 25_000)

test("non-TTY and JSON output take two samples when the second is fresh and compute rates", async () => {
  await Promise.all([false, true].map(async json => {
    let calls = 0
    const { kyora } = await scenario({ intercept: () => stats(++calls === 1 ? 1000 : 3000) })
    const result = await kyora("top", ...json ? ["--json"] : [])
    expect(result.code, result.stderr).toBe(0)
    expect(calls).toBe(2)
    expect(result.stdout).not.toContain("\x1b")
    if (json) expect(JSON.parse(result.stdout)[0]).toMatchObject({ name: "builder", cpuPercent: 50 })
    else {
      expect(result.stdout).toContain("50.0%")
      expect(result.stdout).toContain("2.0G/8.0G~")
      expect(result.stdout).toContain("1.0G/30G~")
    }
  }))
}, 10_000)

test("a number halfway between two is rounded up", async () => {
  let calls = 0
  const { kyora } = await scenario({ intercept: async () => {
    const at = ++calls === 1 ? 1000 : 3000
    const answer = await stats(at).json()
    const [vm] = answer.sandboxes
    Object.assign(vm, { memoryMb: 12_800 })
    Object.assign(vm.sample, { cpuUsec: at === 1000 ? 0 : 500_000, netRxBytes: at === 1000 ? 0 : 4608, guest: { memUsedMb: 2304, diskUsedBytes: 6.25 * 2 ** 30, at } })
    return Response.json(answer)
  } })
  const result = await kyora("top")
  expect(result.code, result.stderr).toBe(0)
  for (const text of ["| 13G RAM |", "4c/13G", "6.3%", "2.3G/13G", "6.3G/30G", "2.3K"]) expect(result.stdout).toContain(text)
}, 10_000)

test("top shows selection with and without color and restores the terminal on q, Ctrl-C, SIGTERM and poll failure", async () => {
  if (!Bun.which("python3")) return
  const script = String.raw`
import os, pty, sys, termios, time, json, select, signal, fcntl, struct
action = sys.argv[1]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 160, 0, 0))
before = termios.tcgetattr(slave)
pid = os.fork()
if pid == 0:
    os.close(master)
    for fd in range(3):
        os.dup2(slave, fd)
    os.execvpe(sys.argv[2], sys.argv[2:], os.environ)
seen = b""
sent = False
deadline = time.monotonic() + 6
while time.monotonic() < deadline:
    if select.select([master], [], [], 0.02)[0]:
        seen += os.read(master, 65536)
    if not sent and b"builder" in seen:
        assert not termios.tcgetattr(slave)[3] & termios.ICANON
        if action == "SIGTERM":
            os.kill(pid, signal.SIGTERM)
        else:
            os.write(master, b"\x03" if action == "ctrl-c" else b"q")
        sent = True
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        while select.select([master], [], [], 0)[0]:
            seen += os.read(master, 65536)
        break
else:
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    raise RuntimeError("top did not exit")
print(json.dumps([os.waitstatus_to_exitcode(status), termios.tcgetattr(slave) == before, seen.decode()]))
`
  for (const action of ["q", "ctrl-c", "SIGTERM", "error"]) {
    const { cwd, env } = await scenario({ intercept: () => action === "error" ? failure(500, "internal", "fixture error") : stats(1000) })
    if (action === "q") delete env.NO_COLOR
    const proc = Bun.spawn(["python3", "-c", script, action, ...cliCommand(KYORA_ENTRY), "top"], { cwd, env, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    expect(code, err).toBe(0)
    const [exit, restored, text] = JSON.parse(out)
    expect(restored).toBe(true)
    expect(stripDenoLineClears(text)).toStartWith("\x1b[?1049h\x1b[?25l")
    expect(text).toContain("\x1b[0m\x1b[?25h\x1b[?1049l")
    if (action === "error") {
      expect(exit).toBe(125)
      expect(text).toContain("fixture error")
    } else {
      expect(exit).toBe(0)
      expect(text).toEndWith("\x1b[0m\x1b[?25h\x1b[?1049l")
      if (action === "q") expect(text).toContain("\x1b[7m")
      else {
        expect(text).toContain("> builder")
        expect(text).not.toMatch(/\x1b\[\d+m[\s\S]*builder/)
      }
    }
  }
}, 30_000)
