import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { realpath, rm } from "node:fs/promises"
import { KEY, startFakePlatform, startFakeVmd, type FakeVmd } from "./support/fake-vmd"
import { baseEnv, cli, cliCommand, platformEnv, tempDir, waitFor } from "./support/fixtures"
import { terminal } from "./support/terminal"
import { refuseListings } from "./support/shell"
import { startSilentProxy } from "./support/silent-proxy"

setDefaultTimeout(30_000)

const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 }

let vmd: FakeVmd | null = null
afterEach(async () => {
  await vmd?.stop()
  vmd = null
})

describe("kyora vm shell (the command)", () => {
  test("--list and --kill; the flags it takes and refuses", async () => {
    vmd = await startFakeVmd()
    const root = await realpath(await tempDir("shell"))
    try {
      const env = baseEnv(vmd.url)
      const id = (await cli(["create"], { cwd: root, env })).stdout.trim()
      expect((await cli(["shell", id, "--list"], { cwd: root, env })).stdout).toContain(`no terminal sessions in ${id}`)
      const opened = await fetch(vmd.url + "/v1/sandboxes/" + id + "/tty/sessions", {
        method: "POST", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" },
        body: JSON.stringify({ name: "job", cmd: ["claude"] }),
      })
      expect(opened.status).toBe(201)
      const listed = await cli(["shell", id, "--list"], { cwd: root, env })
      expect(listed.stdout.split("\n")[0]).toMatch(/^NAME\s+WINDOWS\s+CLIENTS\s+STATE\s+LAST OUTPUT$/)
      expect(listed.stdout).toMatch(/job\s+1\s+detached\s+running claude\s+\S+ ago/)
      expect(JSON.parse((await cli(["shell", id, "--list", "--json"], { cwd: root, env })).stdout).sessions[0]).toMatchObject({ name: "job", busy: true })
      expect(await cli(["shell", id, "--kill", "job"], { cwd: root, env })).toMatchObject({ code: 0, stdout: `killed job in ${id}\n` })
      const missing = await cli(["shell", id, "--kill", "job"], { cwd: root, env })
      expect(missing.code).toBe(125)
      expect(missing.stderr).toContain("no session job")
      for (const args of [["shell"], ["shell", id, "--name", "../x"], ["shell", id, "--kill", "a b"], ["shell", id, "--list", "--kill", "x"], ["shell", id, "--json"], ["shell", id, "--env", "K=v"], ["shell", id, "--"], ["shell", id, "--timeout", "1m"]]) {
        const refused = await cli(args, { cwd: root, env })
        expect([args.join(" "), refused.code]).toEqual([args.join(" "), 125])
      }
      const piped = await cli(["shell", id], { cwd: root, env })
      expect(piped.code).toBe(125)
      expect(piped.stderr).toContain("shell needs a terminal")
      expect(vmd.tty.attaches).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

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
# the CLI starts once its terminal's modes are read
go, start = os.pipe()
pid, fd = pty.fork()
if pid == 0:
    os.read(go, 1)
    os.execvpe(sys.argv[2], sys.argv[2:], os.environ)
def modes():
    attrs = termios.tcgetattr(fd)
    return {"echo": bool(attrs[3] & termios.ECHO), "icanon": bool(attrs[3] & termios.ICANON), "isig": bool(attrs[3] & termios.ISIG), "opost": bool(attrs[1] & termios.OPOST)}
before = modes()
os.write(start, b"1")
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
# the CLI starts once its terminal's modes are read
go, start = os.pipe()
pid, fd = pty.fork()
if pid == 0:
    os.read(go, 1)
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
def modes():
    attrs = termios.tcgetattr(fd)
    return {"echo": bool(attrs[3] & termios.ECHO), "icanon": bool(attrs[3] & termios.ICANON), "isig": bool(attrs[3] & termios.ISIG), "opost": bool(attrs[1] & termios.OPOST), "icrnl": bool(attrs[0] & termios.ICRNL)}
before = modes()
os.write(start, b"1")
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
      expect(report.seen).toContain("back in: kyora vm attach")
      expect(vmd.tty.messages.filter((message) => message.kind === 0).map((message) => message.text).join("")).toBe("hello\r")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("in a real pty: Ctrl-C while new opens its session says how to come back, and the sandbox stays", async () => {
    if (!Bun.which("python3")) return
    vmd = await startFakeVmd()
    const asked = Promise.withResolvers<void>()
    vmd.tty.handle = () => {
      asked.resolve()
      return new Promise<Response>(() => {})
    }
    const term = terminal(["new"], baseEnv(vmd.url))
    await asked.promise
    term.type("\x03")
    expect(await term.done).toBe(130)
    const [sandbox] = vmd.sandboxes.values()
    expect(term.output).toContain(`back in: kyora vm attach ${sandbox!.name} · gone: kyora vm rm ${sandbox!.name}`)
    expect(vmd.requests.filter((request) => request.startsWith("DELETE "))).toEqual([])
  })

  test("in a real pty: shell, attach and new leave every mode of the terminal as they found it", async () => {
    if (!Bun.which("python3")) return
    vmd = await startFakePlatform({ ttyKeepaliveMs: 200 })
    const root = await realpath(await tempDir("shell-modes"))
    try {
      const env = platformEnv(vmd.url)
      const id = (await cli(["create"], { cwd: root, env })).stdout.trim()
      // the script keeps the terminal open itself: closed by its last user, it could lose what the CLI left on it
      const script = `
import os, pty, sys, termios, time, json, select, signal
master, slave = pty.openpty()
before = termios.tcgetattr(slave)
pid = os.fork()
if pid == 0:
    os.close(master)
    for fd in range(3):
        os.dup2(slave, fd)
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
seen = b""
raw = None
deadline = time.time() + 15
while True:
    if select.select([master], [], [], 0.02)[0]:
        seen += os.read(master, 65536)
    if raw is None and b"\\x1b[2J" in seen:
        raw = not termios.tcgetattr(slave)[3] & termios.ICANON
        os.write(master, b"\\r~.")
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        break
    if time.time() > deadline:
        os.kill(pid, signal.SIGKILL)
        deadline += 60
print(json.dumps({"code": os.waitstatus_to_exitcode(status), "raw": raw, "before": repr(before), "after": repr(termios.tcgetattr(slave))}))
`
      for (const args of [["shell", id], ["attach", id], ["new"]]) {
        const proc = Bun.spawn(["python3", "-c", script, ...cliCommand(), ...args], { cwd: root, env: Object.fromEntries(Object.entries({ ...env, TERM: "xterm-256color" }).filter(([, value]) => value !== undefined)) as Record<string, string>, stdout: "pipe", stderr: "pipe" })
        const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
        expect([args[0], await proc.exited, err]).toEqual([args[0], 0, ""])
        const report = JSON.parse(out) as { code: number; raw: boolean | null; before: string; after: string }
        expect([args[0], report.code, report.raw, report.after]).toEqual([args[0], 0, true, report.before])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

const TERMINAL_RESET = "\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1004l\x1b[?1l\x1b>\x1b[?25h\x1b[0m\r\n"
const waking = { status: 503, error: "waking", message: "the sandbox is waking" }

const redraw = "\x1b[H\x1b[2J"

for (const kind of ["vmd", "platform"] as const) {
  async function setup(name?: string) {
    const start = kind === "vmd" ? startFakeVmd : startFakePlatform
    const fake = await start({ ttyKeepaliveMs: 100 })
    vmd = fake
    const env = (kind === "vmd" ? baseEnv : platformEnv)(fake.url, { KYORA_VMS_REATTACH_BASE_MS: "25" })
    const created = await cli(["create", ...(name ? [name] : [])], { env })
    expect(created.code).toBe(0)
    const id = created.stdout.trim()
    if (!name) delete fake.sandboxes.get(id)!.name
    const run = (args: string[] = [], extra = {}, cols = 100) => terminal(["shell", id, ...args], { ...env, ...extra }, undefined, undefined, cols)
    const sent = (k: number) => fake.tty.messages.filter((message) => message.kind === k)
    return { vmd: fake, env, id, run, sent }
  }

  describe("interactive shell on " + kind, () => {
    test("attach and reconnect use plain checks and a 409 during reconnect allows another attempt", async () => {
      const { vmd, run } = await setup()
      const calls = refuseListings(vmd, 1)
      const io = run()
      await io.see(redraw)
      expect(vmd.tty.cut()).toBe(1)
      await waitFor(() => vmd.tty.attaches.length === 2)
      io.type("~.")
      expect(await io.done).toBe(0)
      expect(calls).toEqual(["", ""])
    })

    test("a plain check lets the terminal wait for a cold restore, but stops a command before opening a window", async () => {
      const { vmd, run } = await setup()
      const calls = refuseListings(vmd, 0, waking)
      const refused = run(["--", "true"])
      expect(await refused.done).toBe(125)
      expect(refused.output).toContain("the sandbox is waking")
      expect(refused.raw).toBe(false)
      expect(vmd.tty.sessions.size).toBe(0)
      const io = run()
      await io.see(redraw)
      expect(vmd.tty.attaches).toHaveLength(1)
      io.type("~.")
      expect(await io.done).toBe(0)
      expect(calls).toEqual(["", ""])
    })

    test("a first attach refused with 503 waking is retried and a named shell gives both hints", async () => {
      const { vmd, run } = await setup("brisk-otter")
      vmd.tty.refuseAttach = waking
      const io = run()
      await io.see("reconnecting…")
      vmd.tty.refuseAttach = null
      await io.see(redraw)
      expect(vmd.tty.attaches).toHaveLength(1)
      io.type("~.")
      expect(await io.done).toBe(0)
      expect(io.output).toContain("back in: kyora vm attach brisk-otter · gone: kyora vm rm brisk-otter")
    })

    test("raw mode, its size first, keys and output, acks, resizes; ~. detaches and puts the terminal back", async () => {
      const { vmd, run, sent } = await setup()
      const io = run()
      await waitFor(() => vmd.tty.attaches.length === 1, 5_000, "the attach")
      expect(vmd.tty.attaches[0]).toMatchObject({ name: "main", cols: 100, rows: 30, control: true, term: "xterm-256color" })
      await waitFor(() => io.output.includes("\x1b[H\x1b[2J"), 5_000, "the redraw")
      expect(vmd.tty.messages[0]).toEqual({ attach: 0, kind: 1, control: { type: "resize", cols: 100, rows: 30 } })
      io.type("echo hi\r")
      await waitFor(() => io.output.includes("echo hi\r"), 5_000, "the echo")
      expect(sent(0).map((message) => message.text)).toEqual(["echo hi\r"])
      const shown = io.output
      expect(shown).toBe(redraw + "echo hi\r")
      const total = new TextEncoder().encode(shown).byteLength
      await waitFor(() => sent(1).some((message) => message.control!.type === "ack" && message.control!.bytes === total), 5_000, "the ack")
      io.resize(132, 43)
      await waitFor(() => sent(1).some((message) => message.control!.type === "resize" && message.control!.cols === 132 && message.control!.rows === 43), 5_000, "the resize")
      io.type("a~b\r~~\r~.")
      expect(await io.done).toBe(0)
      await waitFor(() => sent(0).map((message) => message.text).join("") === "echo hi\ra~b\r~\r", 5_000, "the keys before the detach")
      expect(io.raw).toBe(true)
      expect(io.output).toContain(TERMINAL_RESET)
      expect(io.output).toContain("detached from main; it keeps running")
      await waitFor(() => vmd.tty.open === 0, 5_000, "the connection to close")
      expect(vmd.tty.sessions.size).toBe(1)
    })

    test("a reattach does not wait for an idle connection that went silent in the same break", async () => {
      const { vmd, id, run } = await setup()
      const proxy = await startSilentProxy(vmd.url)
      try {
        const io = run([], { KYORA_VMS_URL: proxy.url })
        await io.see(redraw)
        expect(proxy.silence()).toBeGreaterThanOrEqual(2)
        expect(vmd.tty.cut()).toBe(1)
        await waitFor(() => vmd.tty.attaches.length === 2, 10_000, "the reattach")
        await waitFor(() => io.output.split(redraw).length === 3, 5_000, "its redraw")
        vmd.sandboxes.delete(id)
        vmd.tty.cut()
        await waitFor(() => /no (such )?sandbox/.test(io.output), 10_000, "the refusal")
        expect(await io.done).toBe(125)
      } finally {
        proxy.stop()
      }
    })

    test("a reattach does not wait for the connection of a refused one that went silent", async () => {
      const { vmd, run } = await setup()
      const proxy = await startSilentProxy(vmd.url)
      try {
        const io = run([], { KYORA_VMS_URL: proxy.url, KYORA_VMS_REATTACH_BASE_MS: "500" })
        await io.see(redraw)
        let refusals = 0
        vmd.tty.refuseAttach = { ...waking, get status() { return refusals++, waking.status } }
        vmd.tty.cut()
        await waitFor(() => refusals > 0, 10_000, "a refusal")
        // the next attempt is a second away: the refusal is read, and its connection idle
        await Bun.sleep(300)
        proxy.silence()
        vmd.tty.refuseAttach = null
        await waitFor(() => vmd.tty.attaches.length === 2, 5_000, "the reattach")
        io.type("\r~.")
        expect(await io.done).toBe(0)
      } finally {
        proxy.stop()
      }
    })

    test("a cut connection reattaches by itself, once said, and tmux redraws what was there", async () => {
      const { vmd, run, sent } = await setup()
      const io = run()
      await waitFor(() => io.output.includes("\x1b[H\x1b[2J"), 5_000, "the first attach")
      io.type("first-line\r")
      await waitFor(() => io.output.includes("first-line"), 5_000, "the echo")
      expect(vmd.tty.cut()).toBe(1)
      await waitFor(() => vmd.tty.attaches.length === 2 && io.output.split("\x1b[H\x1b[2J").length === 3, 5_000, "the reattach and its redraw")
      expect(io.output.match(/reconnecting…/g)).toHaveLength(1)
      expect(io.output.split("\x1b[H\x1b[2J").at(-1)).toContain("first-line")
      io.type("second-line\r")
      await waitFor(() => io.output.endsWith("second-line\r"), 5_000, "the echo after the reattach")
      vmd.tty.cut()
      await waitFor(() => vmd.tty.attaches.length === 3 && io.output.split("\x1b[H\x1b[2J").length === 4, 5_000, "the third attach and its redraw")
      expect(io.output.match(/reconnecting…/g)).toHaveLength(2)
      io.type("\r~.")
      expect(await io.done).toBe(0)
      expect(vmd.tty.maxOpen).toBe(1)
      expect(vmd.tty.attaches.map((attach) => [attach.name, attach.cols, attach.control])).toEqual([["main", 100, true], ["main", 100, true], ["main", 100, true]])
      await waitFor(() => sent(0).map((message) => message.text).join("") === "first-line\rsecond-line\r\r", 5_000, "the keys")
    })

    test("the session ending, or tmux detaching the client, ends it without reconnecting", async () => {
      const { vmd, run } = await setup()
      const first = run()
      await first.see(redraw)
      first.type("exit\r")
      expect(await first.done).toBe(0)
      expect(first.output).toContain("[exited]")
      expect(first.output).not.toContain("reconnecting…")
      expect(first.output).not.toContain(TERMINAL_RESET)
      const next = run()
      await next.see(redraw)
      next.type("\x02d")
      expect(await next.done).toBe(0)
      expect(next.output).toContain("detached from main")
      expect(vmd.tty.attaches).toHaveLength(2)
      expect([first.raw, next.raw]).toEqual([true, true])
    })

    test("a session or sandbox that went away while disconnected ends the shell", async () => {
      const { vmd, env, id, run } = await setup()
      const first = run()
      await first.see(redraw)
      vmd.tty.refuse = true
      vmd.tty.cut()
      await first.see("reconnecting…")
      vmd.tty.sessions.clear()
      vmd.tty.refuse = false
      expect(await first.done).toBe(0)
      expect(first.output).toContain("the session main ended while this was disconnected")
      expect(first.output).toContain(TERMINAL_RESET)
      const next = run()
      await next.see(redraw)
      vmd.tty.refuse = true
      vmd.tty.cut()
      await next.see("reconnecting…")
      expect((await cli(["rm", id], { env })).code).toBe(0)
      vmd.tty.refuse = false
      expect(await next.done).toBe(125)
      expect(next.output).toContain("no sandbox " + id)
    })

    test("KYORA_VMS_REATTACH_WINDOW_MS bounds reattaching and says how to come back", async () => {
      const { vmd, run, id } = await setup()
      const io = run([], { KYORA_VMS_REATTACH_WINDOW_MS: "400" })
      await io.see(redraw)
      vmd.tty.refuse = true
      const cut = Date.now()
      vmd.tty.cut()
      expect(await io.done).toBe(125)
      expect(Date.now() - cut).toBeLessThan(1500)
      expect(io.output).toMatch(/gave up reattaching after 400ms .*; the session keeps running: kyora vm shell /)
      expect(io.output).toContain("kyora vm shell " + id)
      expect(io.raw).toBe(true)
    })

    test("transient vmd and gateway refusals recover the same session with one status line", async () => {
      const { vmd, run } = await setup()
      const io = run()
      await io.see(redraw)
      io.type("kept screen\r")
      await io.see("kept screen")
      const handle = vmd.tty.handle
      const reconnecting = { error: "node_disconnected", message: "machine reconnecting" }
      const refusals = [
        { status: 503, body: { error: "vmd_unavailable", message: "vmd is restarting" } },
        { status: 502, body: reconnecting },
        { status: 504, body: reconnecting },
        { status: 503, body: reconnecting },
      ]
      let refusal: (typeof refusals)[number] | undefined
      vmd.tty.handle = (request, server, sandbox, rest) => {
        if (rest === "/tty") {
          // each attempt is an upgrade; a client that then asks plainly gets that attempt's refusal again
          if (request.headers.get("upgrade")) refusal = refusals.shift()
          if (refusal) return Response.json(refusal.body, { status: refusal.status })
        }
        return handle(request, server, sandbox, rest)
      }
      vmd.tty.cut()
      await waitFor(() => vmd.tty.attaches.length === 2 && io.output.split(redraw).length === 3 && io.output.split(redraw).at(-1)!.includes("kept screen"))
      expect(io.output.match(/reconnecting…/g)).toHaveLength(1)
      expect(refusals).toEqual([])
      expect(vmd.tty.sessions.size).toBe(1)
      io.type("\r~.")
      expect(await io.done).toBe(0)
    })

    test("-- cmd opens its window once; a reattach doesn't run it again", async () => {
      const { vmd, id, run } = await setup()
      const io = run(["--cwd", "/work/app", "--env", "K=v", "--", "claude", "--resume"])
      await waitFor(() => io.output.includes("[window: claude --resume]"), 5_000, "the window")
      vmd.tty.cut()
      await waitFor(() => vmd.tty.attaches.length === 2, 5_000, "the reattach")
      io.type("\r~.")
      expect(await io.done).toBe(0)
      expect(vmd.tty.sessions.get(`${id}/main`)!.commands).toEqual([{ cmd: ["claude", "--resume"], cwd: "/work/app", env: { K: "v" } }])
    })

    test("--view: the attach is view only, and no key leaves this machine", async () => {
      const { vmd, run, sent } = await setup()
      const io = run(["--view"])
      await waitFor(() => io.output.includes("\x1b[H\x1b[2J"), 5_000, "the attach")
      expect(vmd.tty.attaches[0]!.control).toBe(false)
      expect(io.output).toContain("view only")
      io.type("rm -rf /work\r")
      io.type("~.")
      expect(await io.done).toBe(0)
      expect(sent(0)).toEqual([])
    })

    test("external signals restore the terminal and exit with the signal's code", async () => {
      const { run } = await setup()
      for (const [signal, code] of Object.entries(SIGNAL_EXIT)) {
        const io = run()
        await io.see(redraw)
        io.signal(signal)
        expect([signal, await io.done]).toEqual([signal, code])
        expect(io.output).toContain(TERMINAL_RESET)
        expect(io.raw).toBe(true)
      }
    })

    test("~. or a signal during the initial connection leaves nothing attached", async () => {
      const { vmd, run } = await setup()
      for (const what of ["SIGTERM", "SIGHUP", "~."] as const) {
        const gate = Promise.withResolvers<void>()
        vmd.tty.beforeUpgrade = gate.promise
        const attempts = vmd.tty.attaches.length
        const before = vmd.requests.length
        const io = run()
        try {
          await waitFor(() => vmd.requests.slice(before).some((request) => request.endsWith("/tty")))
          const asked = Date.now()
          if (what === "~.") io.type(what)
          else io.signal(what)
          expect(await io.done).toBe(what === "~." ? 0 : SIGNAL_EXIT[what])
          expect(Date.now() - asked).toBeLessThan(400)
          expect(io.output).toContain("detached from main")
        } finally {
          gate.resolve()
        }
        await waitFor(() => vmd.tty.attaches.length > attempts, 2000, "delayed upgrade")
        expect(vmd.tty.open).toBe(0)
      }
      expect(vmd.tty.messages.filter((message) => message.kind === 0)).toEqual([])
    })

    test("~. while a reattach hangs detaches at once", async () => {
      const { vmd, run } = await setup()
      const io = run()
      await io.see(redraw)
      vmd.tty.hang = true
      try {
        vmd.tty.cut()
        await io.see("reconnecting…")
        await waitFor(() => vmd.requests.filter((request) => request.endsWith("/tty")).length >= 2)
        const asked = Date.now()
        io.type("\r~.")
        expect(await io.done).toBe(0)
        expect(Date.now() - asked).toBeLessThan(400)
      } finally {
        vmd.tty.hang = false
      }
    })

    test("a terminal wider or taller than a server takes is cut to 1000, at the attach and on a resize", async () => {
      const { vmd, run, sent } = await setup()
      const io = run([], {}, 1200)
      await waitFor(() => io.output.includes("\x1b[H\x1b[2J"), 5_000, "the attach")
      expect(vmd.tty.attaches[0]).toMatchObject({ cols: 1000, rows: 30 })
      expect(vmd.tty.messages[0]!.control).toEqual({ type: "resize", cols: 1000, rows: 30 })
      io.resize(1500, 1100)
      await waitFor(() => sent(1).some((message) => message.control!.type === "resize" && message.control!.cols === 1000 && message.control!.rows === 1000), 5_000, "the resize")
      io.type("echo wide\r")
      await waitFor(() => io.output.includes("echo wide\r"), 5_000, "the echo")
      io.type("~.")
      expect(await io.done).toBe(0)
      expect(io.output).not.toContain("reconnecting…")
      expect(vmd.tty.attaches).toHaveLength(1)
    })

    test("a final refusal gives the server's reason and a transient refusal retries", async () => {
      const { vmd, id, run } = await setup()
      vmd.tty.refuseAttach = { status: 501, error: "unsupported", message: "this sandbox's image has no terminals (no tmux)" }
      const started = Date.now()
      const refused = run()
      expect(await refused.done).toBe(125)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(refused.output).toContain("attach to " + id + ": this sandbox's image has no terminals (no tmux) (501)")
      expect(refused.output).toContain(TERMINAL_RESET)
      vmd.tty.refuseAttach = { status: 409, error: "busy", message: "a sandbox takes 8 terminals at once" }
      const io = run()
      await io.see("reconnecting…")
      await waitFor(() => vmd.requests.filter((request) => request.endsWith("/tty")).length >= 6)
      vmd.tty.refuseAttach = null
      await io.see(redraw)
      expect(io.output.match(/reconnecting…/g)).toHaveLength(1)
      io.type("~.")
      expect(await io.done).toBe(0)
    })

    test("OSC 52 from the sandbox never reaches the local terminal's clipboard, unless --clipboard", async () => {
      const { vmd, run } = await setup()
      for (const clipboard of [false, true]) {
        const io = run(clipboard ? ["--clipboard"] : [])
        await waitFor(() => io.output.includes("\x1b[H\x1b[2J"), 5_000, "the attach")
        vmd.tty.print("main", "before\x1b]5")
        vmd.tty.print("main", "2;c;cHduZWQ=\x07after\x1b]52;c;")
        vmd.tty.print("main", "dGhlcmU=\x1b\\end\r\n")
        await waitFor(() => io.output.includes("end\r\n"), 5_000, "the output")
        const shown = io.output
        if (clipboard) expect(shown).toContain("before\x1b]52;c;cHduZWQ=\x07after\x1b]52;c;dGhlcmU=\x1b\\end")
        else expect(shown).toContain("beforeafterend")
        expect(shown.includes("\x1b]52")).toBe(clipboard)
        io.type("\r~.")
        expect(await io.done).toBe(0)
      }
    })

    test("a missing terminal or tmux refuses before raw mode", async () => {
      const { vmd, env, id, run } = await setup()
      const piped = await cli(["shell", id], { env })
      expect(piped.code).toBe(125)
      expect(piped.stderr).toContain("needs a terminal")
      vmd.tty.refuse = true
      const io = run()
      expect(await io.done).toBe(125)
      expect(io.output).toContain("not connected")
      expect(io.raw).toBe(false)
      expect(vmd.tty.attaches).toEqual([])
    })
  })
}

test("an old kyora-vmd without terminals is distinguished from a missing sandbox", async () => {
  const id = "sb_0123456789abcdef"
  const old = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/v1/health") return Response.json({ ok: true, version: "0.9", features: ["exec.resume", "vm.adopt"] })
    if (path === "/v1/sandboxes/" + id) return Response.json({ id })
    return Response.json({ error: "not_found", message: "no such route" }, { status: 404 })
  } })
  try {
    const env = baseEnv(old.url.origin)
    const io = terminal(["shell", id], env)
    expect(await io.done).toBe(125)
    expect(io.output).toContain("terminals are unavailable on " + old.url.origin + "; update the machine software")
    expect(io.raw).toBe(false)
    for (const flags of [["--kill", "main"], ["--list"]]) {
      expect((await cli(["shell", id, ...flags], { env })).stderr).toContain("terminals are unavailable")
    }
    vmd = await startFakeVmd()
    expect((await cli(["shell", id, "--list"], { env: baseEnv(vmd.url) })).stderr).toContain("no sandbox " + id)
  } finally {
    old.stop(true)
  }
})
