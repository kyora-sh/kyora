import type { AsyncResource } from "node:async_hooks"

interface NativeSession {
  start(call: number, method: string, args: string, given: Uint8Array | number | undefined, wants: number, last: boolean): string | null
  reading(call: number): Reading | null
}

interface NativeBridge {
  session(config: string, roots?: Uint8Array): NativeSession
  hold(held: boolean): void
  take(): unknown[]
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
  reason?: { kind: string; attempt?: number }
  body?: Uint8Array
  [detail: string]: unknown
}

export class Failure {
  constructor(readonly problem: Problem) {}
}

/** The crate could not read what it was given, and nothing was sent. The source is still the caller's. */
export class Unstarted {
  constructor(readonly why: unknown) {}
}

export type Output = [kind: number, a: unknown, b: unknown, c: unknown]

export interface Callbacks {
  /** what it gives is not waited for */
  report?: (event: { type: string; id?: string; body?: string; replayed?: boolean | null }) => unknown
  /** the caller's own error that ended the call, before it is thrown, and what the crate says of the call */
  raised?: (error: unknown, problem: Problem) => void
  output?: (stderr: boolean, chunk: Uint8Array) => unknown
  source?: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> }
}

export interface RunOptions {
  signal?: AbortSignal
  given?: Uint8Array
  callbacks?: Callbacks
  /** the body of the answer comes as text */
  text?: boolean
}

export interface RequestOptions extends RunOptions {
  /** the answer comes with its headers, as pairs in JSON */
  heads?: boolean
}

interface Running {
  callbacks: Callbacks
  signal?: AbortSignal
  /** the async context the call was made in, for the caller's code */
  scope?: AsyncResource
  raised?: { error: unknown }
  /** the caller's callback that runs */
  busy?: Promise<void>
  /** the question for the source's next chunk */
  pull?: number
  end(output: Output): void
  /** nothing runs in the background any more */
  settled?(): void
}

/** a source gave something else; the error for it is made where the caller waits, so that its stack shows them */
const NO_BYTES = Symbol("no bytes")
const NONE: Callbacks = Object.freeze({})
/** these leave nothing behind when they end */
const PLAIN = new Set(["request", "delete"])
/** what these have begun is undone when they fail, and that is waited for */
const UNDONE = new Set(["create", "restore", "exec"])
/** an abort that comes while they undo it leaves their error as it is */
const FIRST = new Set(["create", "restore", "upload"])

/** what waits for a signal, behind one listener: from the eleventh on Node 20 warns of a leak */
const waiting = new WeakMap<AbortSignal, { acts: Set<() => void>; listener: () => void }>()

/** runs `act` at the signal's abort, until the answer is called */
function onAbort(signal: AbortSignal, act: () => void): () => void {
  let one = waiting.get(signal)
  if (!one) {
    const acts = new Set<() => void>()
    one = { acts, listener: () => acts.forEach((act) => act()) }
    waiting.set(signal, one)
    signal.addEventListener("abort", one.listener, { once: true })
  }
  const { acts, listener } = one
  acts.add(act)
  return () => {
    acts.delete(act)
    if (acts.size > 0 || waiting.get(signal)?.acts !== acts) return
    waiting.delete(signal)
    signal.removeEventListener("abort", listener)
  }
}

const hooks = globalThis.process?.getBuiltinModule?.("node:async_hooks")
/** Deno can miss a call from another thread (denoland/deno#37377), so what is there is also fetched every so many ms */
const FETCH_MS = "Deno" in globalThis ? 50 : 0

/** One for each environment: it numbers the calls of all clients and gets what the crate says to them. */
class Bridge {
  readonly native: NativeBridge
  readonly running = new Map<number, Running>()
  private last = 0
  private held = 0
  private timer: ReturnType<typeof setInterval> | undefined
  /** as it was when nothing stood in front of it */
  readonly clock = { setInterval, clearInterval, setTimeout, clearTimeout }

  constructor(addon: Addon) {
    this.native = new addon.Bridge((messages) => this.receive(messages))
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
    this.native.hold(true)
    if (FETCH_MS) this.timer = this.clock.setInterval(() => this.receive(this.native.take()), FETCH_MS)
  }

  drop(): void {
    if (--this.held > 0) return
    this.native.hold(false)
    this.clock.clearInterval(this.timer)
  }

  private receive(messages: unknown[]): void {
    for (let at = 0; at < messages.length; at += 5) {
      const id = messages[at] as number
      const kind = messages[at + 1] as number
      const running = this.running.get(id)
      if (kind === 2) {
        this.running.delete(id)
        this.drop()
        running?.settled?.()
      } else if (kind === 3) inside(running, () => this.withdraw(running, messages[at + 2] as number))
      else if (kind === 1 || kind >= 10) running?.end([kind, messages[at + 2], messages[at + 3], messages[at + 4]])
      else if (kind >= 4) inside(running, () => this.answer(id, running, kind, messages[at + 2] as number, messages[at + 3], messages[at + 4]))
    }
  }

  /** nobody waits for the source any more, and a read that hangs would keep it open */
  private withdraw(running: Running | undefined, ask: number): void {
    if (running?.pull !== ask) return
    release(running)
  }

  private answer(id: number, running: Running | undefined, kind: number, ask: number, what: unknown, sizes: unknown): void {
    if (!running) return this.native.failed(id, ask)
    const { report, output, source } = running.callbacks
    const failed = (error: unknown) => {
      running.raised ??= { error }
      this.native.failed(id, ask)
    }
    /** an abort inside the caller's callback comes before what it was called for, so a sandbox made meanwhile is not handed out */
    const done = () => (kind === 4 && running.signal?.aborted ? this.native.failed(id, ask) : this.native.done(id, ask))
    try {
      let waiting: unknown
      if (kind === 4) report?.(JSON.parse(what as string))
      else if (kind === 5) waiting = output && hand(output, what as Uint8Array | Uint8Array[], sizes as Uint32Array, 0, 0)
      else if (kind === 6) {
        running.pull = ask
        const read = source!.read().then(({ done, value }) => {
          if (running.pull !== ask || running.signal?.aborted) return this.native.failed(id, ask)
          running.pull = undefined
          if (!done && !ArrayBuffer.isView(value)) throw NO_BYTES
          this.native.chunk(id, ask, done ? null : value)
        })
        // an abort before that is what the caller hears of
        return void read.catch((error) => (running.signal?.aborted ? this.native.failed(id, ask) : failed(error)))
      }
      else if (kind === 7) release(running)
      if (!thenable(waiting)) return done()
      const busy = Promise.resolve(waiting).then(done, failed)
      running.busy = busy.then(() => void (running.busy = undefined))
    } catch (error) {
      failed(error)
    }
  }
}

const inside = (running: Running | undefined, work: () => void): void => (running?.scope ? running.scope.runInAsyncScope(work) : work())

/** nobody wants the source's data any more. A read that is open ends as if the data did, and the crate must not take it for that */
function release(running: Running): void {
  running.pull = undefined
  running.callbacks.source?.cancel().catch(() => {})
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

  /** `answered` hears of each call that the server has answered, also with a refusal */
  constructor(addon: Addon, config: object, roots?: Uint8Array, private readonly answered: () => void = () => {}) {
    if (!hooks) throw new TypeError("no node:async_hooks, so callbacks would lose their context")
    let bridge = bridges.get(addon)
    if (!bridge) bridges.set(addon, (bridge = new Bridge(addon)))
    this.bridge = bridge
    this.session = bridge.native.session(JSON.stringify(config), roots)
  }

  /** runs a method of the crate to its end; `signal` cancels it and its reason is what the call throws */
  call(method: "request", args: object, options?: RequestOptions): Promise<Output>
  call(method: string, args: object, options?: RunOptions): Promise<Output>
  async call(method: string, args: object, options: RequestOptions = {}): Promise<Output> {
    const [, output] = await this.run(method, args, options)
    return output
  }

  /** a call that opens a stream */
  async open(args: object, options: Pick<RunOptions, "signal">, wrap: (problem: Problem) => unknown): Promise<ReadableStream<Uint8Array>> {
    const { operation = "", timeoutMs, endsInMs = Infinity } = args as { operation?: string; timeoutMs?: number | null; endsInMs?: number }
    const time = limited(this.bridge.clock, operation, Math.min(timeoutMs ?? Infinity, endsInMs))
    try {
      const [id] = await this.run("open", args, options)
      return this.stream(this.session.reading(id)!, options.signal, wrap, time)
    } catch (error) {
      time.stop()
      throw error
    }
  }

  private async run(method: string, args: object, options: RequestOptions): Promise<[number, Output]> {
    const { bridge } = this
    const { signal, callbacks = NONE } = options
    const running: Running = { callbacks, signal, scope: hooks && callbacks !== NONE ? new hooks.AsyncResource("KyoraCall") : undefined, end: () => {} }
    const ended = new Promise<Output>((resolve) => (running.end = resolve))
    const last = PLAIN.has(method) && !callbacks.source
    let id = 0
    try {
      const given = JSON.stringify(args)
      // the caller's own code may have run in there
      if (signal?.aborted) throw signal.reason
      id = bridge.add(running)
      const wants = (options.text ? 1 : 0) | (options.heads ? 2 : 0)
      const wrong = this.session.start(id, method, given, callbacks.source ? id : options.given, wants, last)
      if (wrong !== null) throw new Failure(JSON.parse(wrong) as Problem)
    } catch (error) {
      if (running === bridge.running.get(id)) bridge.running.delete(id)
      if (!signal?.aborted) throw new Unstarted(error)
      callbacks.source?.cancel().catch(() => {})
      // the command to attach to runs already
      if (method === "exec") await this.stop(args, { execId: (args as { attach?: string }).attach })
      throw signal.reason
    }
    bridge.hold()
    const heard = signal && onAbort(signal, () => bridge.native.cancel(id))
    const output = await ended
    heard?.()
    if (running.busy) await running.busy
    // an abort after this comes too late
    const aborted = signal?.aborted
    release(running)
    const failed = output[0] === 1 ? failure(output) : undefined
    const cut = aborted && failed && !running.raised && (!FIRST.has(method) || cutOff(failed.problem))
    if (last) {
      bridge.running.delete(id)
      bridge.drop()
    } else {
      // an upload waits for its abort by itself, until the caller's
      const undone = failed && (UNDONE.has(method) || (method === "upload" && aborted && !cut))
      const settled = undone ? new Promise<void>((settled) => (running.settled = settled)) : undefined
      bridge.native.settled(id)
      if (settled) await settled
    }
    if (failed?.problem.status !== 0) this.answered()
    if (!failed) return [id, output]
    if (running.raised) {
      const { error } = running.raised
      if (error === NO_BYTES) throw new TypeError("a source has to give its bytes as Uint8Array")
      callbacks.raised?.(error, failed.problem)
      throw error
    }
    if (cut) {
      if (method === "exec") await this.stop(args, failed.problem)
      throw signal!.reason
    }
    throw failed
  }

  /** cancels the command after an abort that came when the crate was through with the call and had not done it */
  private async stop({ sandbox, cancelOnAbort }: { sandbox?: string; cancelOnAbort?: boolean }, { stopped, execId }: Record<string, unknown>): Promise<void> {
    if (stopped || cancelOnAbort === false || !execId) return
    await this.call("request", { operation: "cancelExec", path: { id: sandbox, execId }, query: {} }).catch(() => {})
  }

  /** the bytes of a stream the crate opened, until its `time` is over; holds the process while somebody waits for them */
  private stream(reading: Reading, signal: AbortSignal | undefined, wrap: (problem: Problem) => unknown, time: Limited): ReadableStream<Uint8Array> {
    let open = true
    let heard: (() => void) | undefined
    const close = () => {
      if (!open) return
      open = false
      heard?.()
      time.stop()
      reading.close()
    }
    let controller: ReadableByteStreamController
    const abort = () => {
      if (!open) return
      close()
      controller.error(signal!.reason)
    }
    const broke: Broke = {
      by: (problem) => {
        if (!open) return
        close()
        controller.error(wrap(problem))
      },
    }
    const ahead = new Ahead(this.bridge, broke)
    const stream = new ReadableStream({
      type: "bytes",
      start: (made) => {
        controller = made
        ahead.ask(reading)
        if (signal?.aborted) abort()
        else if (signal) heard = onAbort(signal, abort)
      },
      pull: async () => {
        const output = await ahead.next()
        if (!open) return
        if (output[0] === 1) broke.by(failure(output).problem)
        else if (output[1] === undefined) {
          close()
          controller.close()
          controller.byobRequest?.respond(0)
        } else {
          controller.enqueue(output[1] as Uint8Array<ArrayBuffer>)
          ahead.ask(reading)
        }
      },
      cancel: close,
    })
    time.ends(broke)
    return stream
  }
}

interface Broke {
  by(problem: Problem): void
}

interface Limited {
  ends(stream: Broke): void
  stop(): void
}

/**
 * The time of a call that opens a stream, from its begin on: it ends the stream also while nobody asks
 * for more. The timer holds the stream, because who waits for nothing but its end is held by nobody
 * else, but not the process.
 */
function limited(clock: Bridge["clock"], operation: string, limit: number): Limited {
  let stream: Broke | undefined
  let over = false
  const end = () => {
    over = true
    stream?.by({ code: "timeout", class: "transient", status: 0, retryable: true, retryAfterMs: null, operation, message: `${operation}: the deadline passed` })
  }
  // more than a timer can wait
  const timer = limit < 2 ** 31 ? clock.setTimeout(end, Math.max(0, limit)) : undefined
  if (typeof timer === "number") (globalThis as unknown as { Deno: { unrefTimer(id: number): void } }).Deno.unrefTimer(timer)
  else timer?.unref()
  return {
    ends(opened) {
      stream = opened
      if (over) end()
    },
    stop: () => clock.clearTimeout(timer),
  }
}

/**
 * The next chunk of a stream, asked for before somebody reads it, so that a stream nobody reads for a
 * while still breaks at once. The addon's answer finds it here: it must not keep the stream itself alive.
 */
class Ahead {
  private come: Output | undefined
  private wanted: ((output: Output) => void) | undefined
  private readonly broke: WeakRef<Broke>

  constructor(private readonly bridge: Bridge, broke: Broke) {
    this.broke = new WeakRef(broke)
  }

  ask(reading: Reading): void {
    const end = (output: Output) => {
      this.bridge.running.delete(id)
      if (this.wanted) {
        this.bridge.drop()
        this.wanted(output)
        this.wanted = undefined
      } else {
        this.come = output
        if (output[0] === 1) this.broke.deref()?.by(failure(output).problem)
      }
    }
    const id = this.bridge.add({ callbacks: NONE, end })
    reading.next(id)
  }

  next(): Output | Promise<Output> {
    const { come } = this
    if (come) {
      this.come = undefined
      return come
    }
    this.bridge.hold()
    return new Promise((wanted) => (this.wanted = wanted))
  }
}

/** whether the call ended for an abort, not for an error of its own that came before it */
const cutOff = ({ status, code, reason }: Problem): boolean => status === 0 && (code === "cancelled" || reason?.kind === "failed")

function failure([, data, body]: Output): Failure {
  return new Failure({ ...(JSON.parse(data as string) as Problem), ...(body ? { body: body as Uint8Array } : {}) })
}
