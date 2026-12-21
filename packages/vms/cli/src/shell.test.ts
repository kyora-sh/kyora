import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { VmsClient } from "./api"
import { ClipboardFilter, Escapes, shell, type ShellOptions, type TerminalIo, type TerminalSignal } from "./shell"
import { KEY, startFakePlatform, startFakeVmd, TOKEN, type FakeVmd } from "../test/support/fake-vmd"
import { waitFor } from "../test/support/fixtures"

setDefaultTimeout(30_000)

/** the local terminal: keys typed, sizes, signals; what was written and said; raw mode as it went */
class FakeTerminal implements TerminalIo {
  isTTY = true
  term = "xterm-256color"
  cols = 100
  rows = 30
  readonly raw: boolean[] = []
  output = ""
  readonly statuses: string[] = []
  private readonly keys = new Set<(data: Uint8Array) => void>()
  private readonly resizes = new Set<() => void>()
  private readonly signals = new Set<(signal: TerminalSignal) => void>()

  size() {
    return { cols: this.cols, rows: this.rows }
  }
  setRaw(on: boolean): void {
    this.raw.push(on)
  }
  onKeys(listener: (data: Uint8Array) => void) {
    this.keys.add(listener)
    return () => this.keys.delete(listener)
  }
  onResize(listener: () => void) {
    this.resizes.add(listener)
    return () => this.resizes.delete(listener)
  }
  onSignal(listener: (signal: TerminalSignal) => void) {
    this.signals.add(listener)
    return () => this.signals.delete(listener)
  }
  async write(data: Uint8Array | string): Promise<void> {
    this.output += typeof data === "string" ? data : new TextDecoder().decode(data)
  }
  status(text: string): void {
    this.statuses.push(text)
  }
  type(text: string): void {
    for (const listener of this.keys) listener(new TextEncoder().encode(text))
  }
  resize(cols: number, rows: number): void {
    this.cols = cols
    this.rows = rows
    for (const listener of this.resizes) listener()
  }
  signal(name: TerminalSignal): void {
    for (const listener of this.signals) listener(name)
  }
  /** listeners still subscribed (all gone once the shell ended) */
  get listening(): number {
    return this.keys.size + this.resizes.size + this.signals.size
  }
}

const fast: Partial<ShellOptions> = { backoffBaseMs: 20, backoffMaxMs: 100, machineSilentMs: 600, pingEveryMs: 100 }

let vmd: FakeVmd | null = null
afterEach(async () => {
  await vmd?.stop()
  vmd = null
})

for (const kind of ["vmd", "platform"] as const) {
  async function setup(keepaliveMs = 100) {
    vmd = kind === "vmd" ? await startFakeVmd({ ttyKeepaliveMs: keepaliveMs }) : await startFakePlatform({ ttyKeepaliveMs: keepaliveMs })
    const api = new VmsClient({ url: vmd.url, key: kind === "vmd" ? KEY : TOKEN, keySource: "test", urlSource: "test", credentials: "/dev/null" })
    const { id } = await api.create({})
    const io = new FakeTerminal()
    const fake = vmd
    const run = (options: Partial<ShellOptions> = {}) => shell(api, id, { name: "main", control: true, io, ...fast, ...options })
    const sent = (kind_: number) => fake.tty.messages.filter((message) => message.kind === kind_)
    return { vmd: fake, api, id, io, run, sent }
  }

  describe(`kyora vms shell (${kind === "vmd" ? "kyora-vmd" : "kyora cloud"})`, () => {
    test("a connection the machine went quiet on is a break, whatever a relay keeps sending", async () => {
      const { vmd, io, run } = await setup()
      const done = run()
      await waitFor(() => io.output.includes("\x1b[H\x1b[2J"), 5_000, "the attach")
      await waitFor(() => vmd.tty.messages.some((m) => m.control?.type === "ping"), 5_000, "a client ping")
      // the machine's keepalives stop; a relay goes on with plain ones of its own
      vmd.tty.silence(true)
      await waitFor(() => vmd.tty.attaches.length === 2, 5_000, "the reattach")
      expect(io.statuses).toContain("reconnecting…")
      io.type("\r~.")
      expect(await done).toBe(0)
    })

    test("a refused upgrade that only says error (Node 22's WebSocket, no close after it) is asked about at once", async () => {
      const { vmd, api, id, io, run } = await setup()
      vmd.tty.refuseAttach = { status: 501, error: "unsupported", message: "this sandbox's image has no terminals (no tmux)" }
      const socket = api.ttySocket.bind(api)
      // the runtime's socket, with every close event withheld
      api.ttySocket = (...args: Parameters<typeof api.ttySocket>) => {
        const ws = socket(...args)
        const add = ws.addEventListener.bind(ws)
        ws.addEventListener = ((type: string, listener: EventListener) => { if (type !== "close") add(type, listener) }) as typeof ws.addEventListener
        return ws
      }
      const started = Date.now()
      expect(await run({ openMs: 20_000 })).toBe(125)
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(io.statuses.at(-1)).toBe(`attach to ${id}: this sandbox's image has no terminals (no tmux) (501)`)
    })

    test("letGo's words replace the detach hint when tmux lets the client go, asked with the terminal restored; ~. never asks", async () => {
      const { io, run } = await setup()
      const asked: unknown[] = []
      const leave = async (keys: string) => {
        const redraws = io.output.split("\x1b[H\x1b[2J").length
        const done = run({ letGo: async () => { asked.push([io.raw.at(-1), io.listening]); return "it ended" } })
        await waitFor(() => io.output.split("\x1b[H\x1b[2J").length > redraws, 5_000, "the attach")
        io.type(keys)
        expect(await done).toBe(0)
        return io.statuses.splice(0)
      }
      expect(await leave("\x02d")).toEqual(["it ended"])
      expect(asked).toEqual([[false, 0]])
      expect((await leave("\r~.")).at(-1)).toContain("detached from main; it keeps running")
      expect(asked).toHaveLength(1)
    })
  })
}

describe("ClipboardFilter", () => {
  const text = (filter: ClipboardFilter, ...chunks: string[]) => chunks.map((chunk) => new TextDecoder().decode(filter.push(new TextEncoder().encode(chunk)))).join("")

  test("OSC 52 goes, ended by BEL or ST, whole or in pieces; everything else stays", () => {
    expect(text(new ClipboardFilter(), "a\x1b]52;c;eA==\x07b")).toBe("ab")
    expect(text(new ClipboardFilter(), "a\x1b]52;;eA==\x1b\\b")).toBe("ab")
    // every split point
    const whole = "x\x1b[1mbold\x1b]52;c;aGVsbG8=\x1b\\y\x1b]0;title\x07z"
    for (let at = 0; at <= whole.length; at++) expect([at, text(new ClipboardFilter(), whole.slice(0, at), whole.slice(at))]).toEqual([at, "x\x1b[1mboldy\x1b]0;title\x07z"])
    // other OSCs, and what only starts like one, pass
    expect(text(new ClipboardFilter(), "\x1b]5;x\x07\x1b]520;y\x07\x1b]8;;http://x\x1b\\")).toBe("\x1b]5;x\x07\x1b]520;y\x07\x1b]8;;http://x\x1b\\")
    expect(text(new ClipboardFilter(), "\x1b", "]", "5", "x")).toBe("\x1b]5x")
    // CAN or SUB cuts it short; an ESC that starts something else ends it, and is that something
    expect(text(new ClipboardFilter(), "\x1b]52;c;abc\x18ok")).toBe("ok")
    expect(text(new ClipboardFilter(), "\x1b]52;c;abc\x1b[31mred")).toBe("\x1b[31mred")
    expect(text(new ClipboardFilter(), "\x1b]52;c;abc\x1b", "]52;c;def\x07ok")).toBe("ok")
    // a chunk without ESC is passed as it is
    const plain = new TextEncoder().encode("plain")
    expect(new ClipboardFilter().push(plain)).toBe(plain)
  })
})

describe("Escapes", () => {
  test("~ only right after a newline (or first), across chunks", () => {
    const escapes = new Escapes()
    const text = (data: Uint8Array) => new TextDecoder().decode(data)
    expect(escapes.push(new TextEncoder().encode("~"))).toMatchObject({ detach: false })
    expect(text(escapes.push(new TextEncoder().encode("x")).send)).toBe("~x")
    expect(text(escapes.push(new TextEncoder().encode("a~.")).send)).toBe("a~.")
    expect(escapes.push(new TextEncoder().encode("\n~?")).help).toBe(true)
    expect(escapes.push(new TextEncoder().encode(".")).detach).toBe(false)
    const fresh = new Escapes()
    expect(fresh.push(new TextEncoder().encode("ls\r~"))).toMatchObject({ detach: false })
    expect(fresh.push(new TextEncoder().encode("."))).toMatchObject({ detach: true })
  })
})
