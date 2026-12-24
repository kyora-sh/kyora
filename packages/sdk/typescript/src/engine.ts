type Message = [call: number, kind: number, a: unknown, b: unknown, c: unknown]

interface NativeSession {
  start(call: number, method: string, args: string, given: Uint8Array | number | undefined, text: boolean, last: boolean): string | null
  reading(call: number): Reading | null
}

interface NativeBridge {
  session(config: string, roots?: Uint8Array): NativeSession
  cancel(call: number): void
  settled(call: number): void
  done(call: number, ask: number): void
  failed(call: number, ask: number): void
  chunk(call: number, ask: number, chunk?: Uint8Array | null): void
}

export interface Reading {
  next(call: number): void
  close(): void
}

export interface Addon {
  Bridge: new (post: (messages: unknown[]) => void) => NativeBridge
}

/** why a call failed, as the crate tells it */
export interface Problem {
  code: string
  class: string
  status: number
  retryable: boolean
  retryAfterMs: number | null
  operation: string | null
  message: string
  reason?: { kind: string }
  body?: Uint8Array
  [detail: string]: unknown
}

export class Failure {
  constructor(readonly problem: Problem) {}
}

export type Output = [kind: number, a: unknown, b: unknown, c: unknown]

export interface Callbacks {
  report?: (event: { type: string; id?: string; body?: string; replayed?: boolean | null }) => unknown
  output?: (stderr: boolean, chunk: Uint8Array) => unknown
  source?: ReadableStreamDefaultReader<Uint8Array>
}

export interface RunOptions {
  signal?: AbortSignal
  given?: Uint8Array
  callbacks?: Callbacks
  /** the body of the answer comes as text */
  text?: boolean
}

interface Running {
  callbacks: Callbacks
  raised?: { error: unknown }
  /** the caller's callback that runs */
  busy?: Promise<void>
  end(output: Output): void
}

const NONE: Callbacks = Object.freeze({})
/** these leave nothing behind when they end */
const PLAIN = new Set(["request", "delete"])
const { setInterval } = globalThis

/** One for each environment: it numbers the calls of all clients and gets what the crate says to them. */
class Bridge {
  readonly native: NativeBridge
  readonly running = new Map<number, Running>()
  private last = 0
  private held = 0
  private timer: { ref(): void; unref(): void } | undefined

  constructor(addon: Addon) {
    this.native = new addon.Bridge((messages) => this.receive(messages as (number | unknown)[]))
  }

  add(running: Running): number {
    do this.last = (this.last + 1) >>> 0
    while (this.running.has(this.last))
    this.running.set(this.last, running)
    return this.last
  }

  /** keeps the process alive until as many `drop`s */
  hold(): void {
    if (this.held++ > 0) return
    this.timer ??= setInterval(() => {}, 2 ** 31 - 1) as unknown as { ref(): void; unref(): void }
    this.timer.ref()
  }

  drop(): void {
    if (--this.held === 0) this.timer!.unref()
  }

  private receive(messages: unknown[]): void {
    for (let at = 0; at < messages.length; at += 5) {
      const id = messages[at] as number
      const kind = messages[at + 1] as number
      const running = this.running.get(id)
      if (kind === 2) this.running.delete(id)
      else if (kind === 1 || kind >= 10) running?.end([kind, messages[at + 2], messages[at + 3], messages[at + 4]])
      else if (kind >= 4) this.answer(id, running, kind, messages[at + 2] as number, messages[at + 3], messages[at + 4])
    }
  }

  private answer(id: number, running: Running | undefined, kind: number, ask: number, what: unknown, sizes: unknown): void {
    if (!running) return this.native.failed(id, ask)
    const { report, output, source } = running.callbacks
    const failed = (error: unknown) => {
      running.raised ??= { error }
      this.native.failed(id, ask)
    }
    try {
      let waiting: unknown
      if (kind === 4) waiting = report?.(JSON.parse(what as string))
      else if (kind === 5) waiting = output && hand(output, what as Uint8Array | Uint8Array[], sizes as Uint32Array, 0, 0)
      else if (kind === 6) return void source!.read().then(({ done, value }) => this.native.chunk(id, ask, done ? null : value), failed)
      else if (kind === 7) source!.cancel().catch(() => {})
      if (!thenable(waiting)) return this.native.done(id, ask)
      const busy = Promise.resolve(waiting).then(() => this.native.done(id, ask), failed)
      running.busy = busy.then(() => void (running.busy = undefined))
    } catch (error) {
      failed(error)
    }
  }
}

const thenable = (value: unknown): value is PromiseLike<unknown> => typeof (value as PromiseLike<unknown> | null | undefined)?.then === "function"

/** gives the chunks of a batch to the caller, one after the other; a promise when one of them has to be waited for */
function hand(output: NonNullable<Callbacks["output"]>, chunks: Uint8Array | Uint8Array[], sizes: Uint32Array, first: number, from: number): Promise<void> | undefined {
  let at = from
  for (let i = first; i < sizes.length; i++) {
    const size = sizes[i]! >>> 1
    const chunk = Array.isArray(chunks) ? chunks[i]! : sizes.length === 1 ? chunks : chunks.slice(at, at + size)
    at += size
    const waiting = output((sizes[i]! & 1) === 1, chunk)
    if (thenable(waiting)) {
      const next = i + 1
      return Promise.resolve(waiting).then(() => hand(output, chunks, sizes, next, at))
    }
  }
}

const bridges = new WeakMap<Addon, Bridge>()

/** The crate's side of one client. */
export class Engine {
  private readonly bridge: Bridge
  private readonly session: NativeSession

  constructor(addon: Addon, config: object, roots?: Uint8Array) {
    let bridge = bridges.get(addon)
    if (!bridge) bridges.set(addon, (bridge = new Bridge(addon)))
    this.bridge = bridge
    this.session = bridge.native.session(JSON.stringify(config), roots)
  }

  /** runs a method of the crate to its end; `signal` cancels it and its reason is what the call throws */
  async call(method: string, args: object, options: RunOptions = {}): Promise<Output> {
    const [, output] = await this.run(method, args, options)
    return output
  }

  /** a call that opens a stream */
  async open(args: object, options: RunOptions, wrap: (problem: Problem) => unknown): Promise<ReadableStream<Uint8Array>> {
    const [id] = await this.run("open", args, options)
    return this.stream(this.session.reading(id)!, options.signal, wrap)
  }

  private async run(method: string, args: object, options: RunOptions): Promise<[number, Output]> {
    const { bridge } = this
    const { signal, callbacks = NONE } = options
    if (signal?.aborted) throw signal.reason
    const running: Running = { callbacks, end: () => {} }
    const ended = new Promise<Output>((resolve) => (running.end = resolve))
    const id = bridge.add(running)
    const last = PLAIN.has(method) && !callbacks.source
    const wrong = this.session.start(id, method, JSON.stringify(args), callbacks.source ? id : options.given, options.text === true, last)
    if (wrong !== null) {
      bridge.running.delete(id)
      throw new Failure(JSON.parse(wrong) as Problem)
    }
    bridge.hold()
    const abort = signal && (() => bridge.native.cancel(id))
    if (abort) signal.addEventListener("abort", abort, { once: true })
    const output = await ended
    if (abort) signal.removeEventListener("abort", abort)
    if (running.busy) await running.busy
    if (last) bridge.running.delete(id)
    else bridge.native.settled(id)
    bridge.drop()
    if (output[0] !== 1) return [id, output]
    if (signal?.aborted) throw signal.reason
    if (running.raised) throw running.raised.error
    throw failure(output)
  }

  /** the bytes of a stream the crate opened; holds the process until it has ended */
  private stream(reading: Reading, signal: AbortSignal | undefined, wrap: (problem: Problem) => unknown): ReadableStream<Uint8Array> {
    const { bridge } = this
    let open = true
    const close = () => {
      if (!open) return
      open = false
      signal?.removeEventListener("abort", abort)
      reading.close()
      bridge.drop()
    }
    let controller: ReadableByteStreamController
    const abort = () => {
      if (!open) return
      close()
      controller.error(signal!.reason)
    }
    bridge.hold()
    return new ReadableStream({
      type: "bytes",
      start: (made) => {
        controller = made
        if (signal?.aborted) abort()
        else signal?.addEventListener("abort", abort, { once: true })
      },
      pull: async () => {
        const output = await this.next(reading)
        if (!open) return
        if (output[0] === 1) {
          close()
          controller.error(wrap(failure(output).problem))
        } else if (output[1] === undefined) {
          close()
          controller.close()
          controller.byobRequest?.respond(0)
        } else controller.enqueue(output[1] as Uint8Array<ArrayBuffer>)
      },
      cancel: close,
    })
  }

  private next(reading: Reading): Promise<Output> {
    const { bridge } = this
    return new Promise((end) => {
      const id = bridge.add({ callbacks: NONE, end: (output) => (bridge.running.delete(id), end(output)) })
      reading.next(id)
    })
  }
}

function failure([, data, body]: Output): Failure {
  return new Failure({ ...(JSON.parse(data as string) as Problem), ...(body ? { body: body as Uint8Array } : {}) })
}
