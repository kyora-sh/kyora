import { expect } from "bun:test"
import { cliCommand, ENTRY, transcripts, UNDER_DENO, waitFor } from "./fixtures"

export function stripDenoLineClears(text: string): string {
  const clear = "\x1b[0G\x1b[2K\x1b[J"
  while (UNDER_DENO && text.startsWith(clear)) text = text.slice(clear.length)
  return text
}

const driver = `
import os, pty, sys, json, select, signal, termios, fcntl, struct, time
def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
# the CLI starts once its terminal's modes are read
go, start = os.pipe()
pid, fd = pty.fork()
if pid == 0:
    resize(0, int(sys.argv[1]), 30)
    os.read(go, 1)
    os.execvpe(sys.argv[2], sys.argv[2:], os.environ)
def modes():
    attrs = termios.tcgetattr(fd)
    return [bool(attrs[3] & flag) for flag in (termios.ICANON, termios.ECHO, termios.ISIG)]
before = modes()
os.write(start, b"1")
raw = False
deadline = time.monotonic() + 18
buf = b""
while time.monotonic() < deadline:
    ready, _, _ = select.select([fd, 0], [], [], 0.02)
    if not any(modes()):
        raw = True
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
    if 0 in ready:
        chunk = os.read(0, 65536)
        if not chunk:
            break
        buf += chunk
        while b"\\n" in buf:
            line, buf = buf.split(b"\\n", 1)
            cmd = json.loads(line)
            if "type" in cmd:
                os.write(fd, cmd["type"].encode())
            elif "resize" in cmd:
                resize(fd, *cmd["resize"])
            else:
                os.kill(pid, getattr(signal, cmd["signal"]))
else:
    os.kill(pid, signal.SIGKILL)
_, status = os.waitpid(pid, 0)
print(json.dumps(dict(code=os.waitstatus_to_exitcode(status), raw=raw, restored=before==modes())), file=sys.stderr)
os.close(fd)
`

export function terminal(args: string[], env: Record<string, string | undefined>, cwd?: string, entry = ENTRY, cols = 100) {
  const proc = Bun.spawn(["python3", "-c", driver, String(cols), ...cliCommand(entry), ...args], {
    cwd, env: Object.fromEntries(Object.entries({ ...env, TERM: "xterm-256color" }).filter(([, value]) => value !== undefined)) as Record<string, string>,
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  })
  let output = ""
  let raw = false
  const read = async () => {
    const decoder = new TextDecoder()
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) output += decoder.decode(chunk, { stream: true })
  }
  const state = {
    get output() { return output },
    get raw() { return raw },
    type: (type: string) => send({ type }),
    resize: (cols: number, rows: number) => send({ resize: [cols, rows] }),
    signal: (signal: string) => send({ signal }),
    see: (text: string) => waitFor(() => output.includes(text), 5_000, text),
    done: Promise.all([proc.exited, read(), new Response(proc.stderr).text()]).then(([code, , report]) => {
      transcripts.push(output)
      expect([code, report.startsWith("{")]).toEqual([0, true])
      const result = JSON.parse(report)
      raw = result.raw
      expect(result.restored).toBe(true)
      return result.code as number
    }),
  }
  function send(command: object) {
    proc.stdin.write(JSON.stringify(command) + "\n")
    void proc.stdin.flush()
  }
  return state
}
