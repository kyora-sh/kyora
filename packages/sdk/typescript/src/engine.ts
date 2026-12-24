/** what the addon makes for one answer it waits for */
interface Reply {
  done(): void
  failed(): void
  chunk(chunk?: Uint8Array | null): void
}

export interface Handle {
  output(): [stderr: boolean, chunk: Uint8Array] | null
  next(call: number, engine: NativeEngine): void
  keep(): void
  release(): void
}

interface NativeCall {
  cancel(): void
  release(): void
  settled(): void
}

interface NativeEngine {
  start(call: number, method: string, args: string, given?: Uint8Array | number): NativeCall | string
  settled(call: number): void
}

type Post = (call: number, kind: number, a: unknown, b: unknown, c: unknown) => void

export interface Addon {
  Engine: new (config: string, roots: Uint8Array | undefined, post: Post) => NativeEngine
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

/** the caller's own exception, which ends the call as it is */
export class Raised {
  constructor(readonly error: unknown) {}
}

export type Output = [kind: number, a: unknown, b: unknown, c: unknown]

export interface Callbacks {
  report?: (event: { type: string; id?: string; body?: string; replayed?: boolean | null }) => unknown
  output?: (stderr: boolean, chunk: Uint8Array) => unknown
  source?: ReadableStreamDefaultReader<Uint8Array>
}

interface Running {
  callbacks: Callbacks
  raised?: Raised
  end(output: Output): void
}

const timers = { setInterval: globalThis.setInterval }

/** keeps the process alive while something is held, with one timer that only counts then */
class Hold {
  private count = 0
  private timer: { ref(): void; unref(): void } | undefined

  take(): void {
    if (this.count++ > 0) return
    this.timer ??= timers.setInterval(() => {}, 2 ** 31 - 1) as unknown as { ref(): void; unref(): void }
    this.timer.ref()
  }

  drop(): void {
    if (--this.count === 0) this.timer!.unref()
  }
}

/** One session of the crate. Each call has a number, under which its messages come back. */
export class Engine {
  private readonly native: NativeEngine
  private readonly running = new Map<number, Running>()
  private readonly hold = new Hold()
  private last = 0

  constructor(addon: Addon, config: object) {
    this.native = new addon.Engine(JSON.stringify(config), undefined, (...message) => this.receive(...message))
  }

  /** runs a method of the crate to its end; `signal` cancels it and its reason is what the call throws */
  async call(method: string, args: object, options: { signal?: AbortSignal; given?: Uint8Array; callbacks?: Callbacks } = {}): Promise<Output> {
    const { signal, callbacks = {} } = options
    if (signal?.aborted) throw signal.reason
    const id = this.number()
    const running: Running = { callbacks, end: () => {} }
    const ended = new Promise<Output>((resolve) => (running.end = resolve))
    this.running.set(id, running)
    const call = this.native.start(id, method, JSON.stringify(args), callbacks.source ? id : options.given)
    if (typeof call === "string") {
      this.running.delete(id)
      throw new Failure(JSON.parse(call) as Problem)
    }
    this.hold.take()
    const abort = () => call.cancel()
    signal?.addEventListener("abort", abort, { once: true })
    const output = await ended
    signal?.removeEventListener("abort", abort)
    this.hold.drop()
    call.settled()
    if (output[0] !== 1) return output
    if (signal?.aborted) throw signal.reason
    if (running.raised) throw running.raised.error
    throw failure(output)
  }

  /** the bytes of a stream the crate opened; holds the process until it has ended */
  stream(handle: Handle, signal: AbortSignal | undefined, wrap: (problem: Problem) => unknown): ReadableStream<Uint8Array> {
    let open = true
    const close = () => {
      if (!open) return
      open = false
      signal?.removeEventListener("abort", abort)
      handle.release()
      this.hold.drop()
    }
    let controller: ReadableByteStreamController
    const abort = () => {
      if (!open) return
      close()
      controller.error(signal!.reason)
    }
    this.hold.take()
    return new ReadableStream({
      type: "bytes",
      start: (made) => {
        controller = made
        if (signal?.aborted) abort()
        else signal?.addEventListener("abort", abort, { once: true })
      },
      pull: async () => {
        const output = await this.next(handle)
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

  private next(handle: Handle): Promise<Output> {
    const id = this.number()
    return new Promise((end) => {
      this.running.set(id, { callbacks: {}, end: (output) => (this.running.delete(id), end(output)) })
      handle.next(id, this.native)
    })
  }

  private number(): number {
    do this.last = (this.last + 1) >>> 0
    while (this.running.has(this.last))
    return this.last
  }

  private receive(id: number, kind: number, a: unknown, b: unknown, c: unknown): void {
    const running = this.running.get(id)
    if (kind === 2) this.running.delete(id)
    else if (kind === 0 || kind === 1 || kind >= 10) running?.end([kind, a, b, c])
    else if (kind >= 4) void this.answer(running, kind, b as Reply, c)
  }

  private async answer(running: Running | undefined, kind: number, reply: Reply, what: unknown): Promise<void> {
    if (!running) return reply.failed()
    const { report, output, source } = running.callbacks
    try {
      if (kind === 4) await report?.(JSON.parse(what as string))
      else if (kind === 5) {
        for (let next = (what as Handle).output(); next; next = (what as Handle).output()) {
          const waiting = output?.(...next)
          if (waiting instanceof Promise || typeof (waiting as PromiseLike<unknown>)?.then === "function") await waiting
        }
      } else if (kind === 6) {
        const { done, value } = await source!.read()
        return reply.chunk(done ? null : value)
      } else if (kind === 7) source!.cancel().catch(() => {})
      reply.done()
    } catch (error) {
      running.raised ??= new Raised(error)
      reply.failed()
    }
  }
}

function failure([, data, body]: Output): Failure {
  return new Failure({ ...(JSON.parse(data as string) as Problem), ...(body ? { body: body as Uint8Array } : {}) })
}
