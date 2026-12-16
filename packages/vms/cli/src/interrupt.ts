import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { note } from "./output"

const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const
type Handled = keyof typeof SIGNALS

let ignoredHangup: boolean | undefined

/** Check before the first listener replaces the disposition inherited from nohup. */
export function shouldHandleSignal(signal: NodeJS.Signals): boolean {
  return signal !== "SIGHUP" || !(ignoredHangup ??= ignoresHangup())
}

function ignoresHangup(): boolean {
  try {
    if (process.platform === "linux") {
      // SIGHUP is signal 1, the low bit of SigIgn.
      return /^SigIgn:[ \t]+[0-9a-f]*[13579bdf]$/im.test(readFileSync("/proc/self/status", "utf8"))
    }
    if (process.platform === "darwin" && process.versions.bun) {
      const { dlopen, ptr } = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi")
      const libc = dlopen("/usr/lib/libSystem.B.dylib", { sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" } })
      try {
        // Darwin's struct sigaction starts with the handler pointer. SIG_IGN is 1.
        const action = new BigUint64Array(2)
        return libc.symbols.sigaction(1, null, ptr(action)) === 0 && action[0] === 1n
      } finally { libc.close() }
    }
  } catch {
    // When the disposition is unavailable, keep the usual cleanup handler.
  }
  return false
}

export class Interrupted extends Error {
  constructor(readonly signal: Handled) {
    super(`interrupted by ${signal}`)
  }
}

/**
 * The first Ctrl-C (or SIGTERM from an agent's tool timeout) aborts whatever
 * request is in flight (dropping the exec stream is what makes the host kill the
 * remote process group) and lets the caller still destroy the sandbox. A second
 * one exits on the spot.
 */
export class Interrupt {
  private readonly controller = new AbortController()
  private readonly listeners: [Handled, () => void][] = []
  code: number | null = null

  constructor(private readonly doing = "stopping the remote command and cleaning up") {
    for (const signal of Object.keys(SIGNALS) as Handled[]) {
      if (!shouldHandleSignal(signal)) continue
      const listener = () => this.fire(signal)
      process.on(signal, listener)
      this.listeners.push([signal, listener])
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get interrupted(): boolean {
    return this.code !== null
  }

  throwIfInterrupted(): void {
    if (this.controller.signal.aborted) throw this.controller.signal.reason
  }

  private fire(signal: Handled): void {
    if (this.code !== null) {
      note(`${signal} again: exiting without cleanup`)
      process.exit(this.code)
    }
    this.code = 128 + SIGNALS[signal]
    note(`${signal}: ${this.doing} (send it again to exit now)`)
    this.controller.abort(new Interrupted(signal))
  }

  dispose(): void {
    for (const [signal, listener] of this.listeners) process.off(signal, listener)
  }
}
