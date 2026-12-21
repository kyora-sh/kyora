import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { realpath, rm } from "node:fs/promises"
import { startFakePlatform, startFakeVmd, type FakeVmd } from "./support/fake-vmd"
import { baseEnv, cli, cliCommand, platformEnv, tempDir } from "./support/fixtures"
import { refuseListings } from "./support/shell"

setDefaultTimeout(30_000)

const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 }

let vmd: FakeVmd | null = null
afterEach(async () => {
  await vmd?.stop()
  vmd = null
})

describe("kyora vms shell (the command)", () => {
  test("ls and shell --list show unknown sleeping terminals without waking them", async () => {
    vmd = await startFakeVmd()
    const root = await realpath(await tempDir("shell"))
    try {
      const env = baseEnv(vmd.url)
      const id = (await cli(["create"], { cwd: root, env })).stdout.trim()
      const calls = refuseListings(vmd)
      const list = await cli(["ls"], { cwd: root, env })
      expect(list.code).toBe(0)
      expect(list.stdout.trimEnd()).toMatch(/\s-$/)
      expect(list.stdout).not.toContain("0 detached")
      expect(await cli(["shell", id, "--list"], { cwd: root, env })).toMatchObject({ code: 0, stdout: `${id} is asleep: its terminals are unknown until it wakes\n`, stderr: "" })
      const json = await cli(["shell", id, "--list", "--json"], { cwd: root, env })
      expect(json.code).toBe(0)
      expect(JSON.parse(json.stdout)).toEqual({ sessions: null, asleep: true })
      expect(calls).toEqual(["?passive=1", "?passive=1", "?passive=1"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("in a real pty: a signal from outside (SIGTERM, SIGHUP, SIGINT, SIGQUIT) puts the terminal's modes back, and exits 128 + its number", async () => {
    if (!Bun.which("python3")) return
    vmd = await startFakePlatform({ ttyKeepaliveMs: 200 })
    const root = await realpath(await tempDir("shell-sig"))
    try {
      const env = platformEnv(vmd.url)
      const id = (await cli(["create"], { cwd: root, env })).stdout.trim()
      const script = `
import os, pty, sys, termios, time, json, select, signal
sig = getattr(signal, sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[2], sys.argv[2:], os.environ)
def modes():
    attrs = termios.tcgetattr(fd)
    return {"echo": bool(attrs[3] & termios.ECHO), "icanon": bool(attrs[3] & termios.ICANON), "isig": bool(attrs[3] & termios.ISIG), "opost": bool(attrs[1] & termios.OPOST)}
before = modes()
seen = b""
raw = None
sent = None
deadline = time.time() + 15
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            seen += os.read(fd, 65536)
        except OSError:
            break
    if raw is None and b"\\x1b[2J" in seen:
        raw = modes()
        time.sleep(0.2)
        os.kill(pid, sig)
        sent = time.time()
    if sent and time.time() - sent > 5:
        break
# the terminal closing (the EIO above) comes a moment before the exit: wait for that, up to 5 s after the signal
limit = (sent or time.time()) + 5
while True:
    done, status = os.waitpid(pid, os.WNOHANG)
    if done != 0 or time.time() > limit:
        break
    time.sleep(0.02)
if done == 0:
    exited = "still running 5 s after the signal"
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
else:
    exited = os.waitstatus_to_exitcode(status)
print(json.dumps({"before": before, "raw": raw, "after": modes(), "exit": exited}))
`
      for (const [signal, code] of Object.entries(SIGNAL_EXIT)) {
        const proc = Bun.spawn(["python3", "-c", script, signal, ...cliCommand(), "shell", id], { cwd: root, env: Object.fromEntries(Object.entries({ ...env, TERM: "xterm-256color" }).filter(([, value]) => value !== undefined)) as Record<string, string>, stdout: "pipe", stderr: "pipe" })
        const out = await new Response(proc.stdout).text()
        await proc.exited
        const report = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { before: Record<string, boolean>; raw: Record<string, boolean> | null; after: Record<string, boolean>; exit: number | string }
        expect([signal, report.raw?.isig]).toEqual([signal, false])
        expect([signal, report.exit, report.after]).toEqual([signal, code, report.before])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("in a real pty: raw while attached, the terminal's own modes back after ~.", async () => {
    if (!Bun.which("python3")) return
    vmd = await startFakePlatform({ ttyKeepaliveMs: 200 })
    const root = await realpath(await tempDir("shell-pty"))
    try {
      const env = platformEnv(vmd.url)
      const id = (await cli(["create"], { cwd: root, env })).stdout.trim()
      // python's pty: the CLI on a terminal of its own; the script reports that terminal's modes before and after
      const script = `
import os, pty, sys, termios, time, json, select
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
def modes():
    attrs = termios.tcgetattr(fd)
    return {"echo": bool(attrs[3] & termios.ECHO), "icanon": bool(attrs[3] & termios.ICANON), "isig": bool(attrs[3] & termios.ISIG), "opost": bool(attrs[1] & termios.OPOST), "icrnl": bool(attrs[0] & termios.ICRNL)}
before = modes()
seen = b""
deadline = time.time() + 15
raw = None
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try:
            seen += os.read(fd, 65536)
        except OSError:
            break
    if raw is None and b"\\x1b[2J" in seen:
        raw = modes()
        os.write(fd, b"hello\\r")
    if raw is not None and b"hello" in seen.split(b"\\x1b[2J")[-1] and b"~." not in seen:
        os.write(fd, b"~.")
        seen += b"~."
_, status = os.waitpid(pid, 0)
# the pty's modes once the CLI is gone: what it found, put back
after = modes()
print(json.dumps({"before": before, "raw": raw, "after": after, "code": os.waitstatus_to_exitcode(status), "seen": seen.decode("utf-8", "replace")[-400:]}))
`
      const proc = Bun.spawn(["python3", "-c", script, ...cliCommand(), "shell", id], { cwd: root, env: Object.fromEntries(Object.entries({ ...env, TERM: "xterm-256color" }).filter(([, value]) => value !== undefined)) as Record<string, string>, stdout: "pipe", stderr: "pipe" })
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      await proc.exited
      const report = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as { before: Record<string, boolean>; raw: Record<string, boolean> | null; after: Record<string, boolean>; code: number; seen: string }
      expect([report.code, err]).toEqual([0, ""])
      expect(report.before).toEqual({ echo: true, icanon: true, isig: true, opost: true, icrnl: true })
      // raw as ssh makes it: no echo, no line editing, no signals from keys, and no output processing (a newline from tmux moves down, never to the first column)
      expect(report.raw).toEqual({ echo: false, icanon: false, isig: false, opost: false, icrnl: false })
      expect(report.after).toEqual(report.before)
      expect(report.seen).toContain("back in: kyora vms attach")
      expect(vmd.tty.messages.filter((message) => message.kind === 0).map((message) => message.text).join("")).toBe("hello\r")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
