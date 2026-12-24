import { load } from "./addon.js"
import * as pure from "./client.js"
import { Engine, Failure, Unstarted, type Callbacks, type Output, type Problem } from "./engine.js"
import { KyoraError } from "./errors.js"
import { Exec as PureExec, type ByteOffsets, type ExecOptions, type ExecRequest, type ExecResult } from "./exec.js"
import { OPERATIONS, type OperationId } from "./generated/operations.js"
import type { CreateSandboxRequest, PushFilesResponse, PutObjectResponse, Sandbox } from "./generated/schemas.js"
import { callerKey, DEFAULT_RETRY, DEFAULT_TIMEOUTS, endOf, parseJson, randomKey, Transport as PureTransport, type CallOptions, type Reader, type RequestParts, type RetryOptions, type TransportConfig, type WaitOptions } from "./http.js"
import { answer, own, plain } from "./plain.js"
import { callError, execError } from "./problems.js"
import type { TarEntry } from "./tar.js"

export * from "./index.js"

/** what the crate would read in another way than the TypeScript code */
const unfit = (): never => {
  throw new Unstarted(undefined)
}

/** a number that JSON has too: an endless one is a very large one */
function finite(value: number | null | undefined, endless = 1e15): number | undefined {
  if (value === undefined || value === null) return undefined
  if (value === Infinity) return endless
  return Number.isFinite(value) ? value : unfit()
}

function tries(retry: RetryOptions | false | undefined): object | false | undefined {
  if (!retry) return retry
  const { maxAttempts, baseDelayMs, maxDelayMs, maxRetryAfterMs } = retry
  if (Object.values(retry).some((value) => value === undefined || value === null)) unfit()
  return { maxAttempts: finite(maxAttempts, 0xffffffff), baseDelayMs: finite(baseDelayMs), maxDelayMs: finite(maxDelayMs), maxRetryAfterMs: finite(maxRetryAfterMs) }
}

/** the TypeScript code holds each of its waits against `maxRetryAfterMs`, the crate only those the server asks for */
const patient = ({ maxAttempts, baseDelayMs, maxDelayMs, maxRetryAfterMs }: Required<RetryOptions>): boolean => Math.min(maxDelayMs, baseDelayMs * 2 ** (maxAttempts - 2)) <= maxRetryAfterMs

const RETRY = Object.keys(DEFAULT_RETRY) as (keyof RetryOptions)[]
const alike = (one: TransportConfig["retry"], other: TransportConfig["retry"]): boolean => one === other || (one !== false && other !== false && RETRY.every((name) => one[name] === other[name]))

/** the tries that are left to a call which has made some requests; with none left it still makes one */
function left(retry: TransportConfig["retry"], tried: CallOptions["retry"], made: number): CallOptions["retry"] {
  return retry === false || tried === false ? tried : { ...tried, maxAttempts: { ...retry, ...tried }.maxAttempts - made }
}

/** null is no limit for the crate, and nothing is the client's own */
function limits({ timeoutMs, deadline }: WaitOptions): object {
  const left = deadline === undefined ? Infinity : Number(deadline) - Date.now()
  if (left <= 0 || Number(timeoutMs) <= 0) unfit()
  return { timeoutMs: timeoutMs === Infinity ? null : finite(timeoutMs), endsInMs: left === Infinity ? undefined : finite(left) }
}

const bounds = (options: CallOptions): object => ({ ...limits(options), retry: tries(options.retry), headers: options.headers })

/** headers that the SDK or `fetch` have a say in */
const TAKEN = /^(accept.*|authorization|connection|content-.*|cookie2?|date|expect|host|keep-alive|proxy-.*|sec-.*|te|trailer|transfer-encoding|upgrade|user-agent|via)$/i
const NAME = /^[\w!#$%&'*+.^`|~-]+$/
const VALUE = /^([!-~]([\t -~]*[!-~])?)?$/

function sendable(headers: Record<string, string> | undefined): boolean {
  if (!headers) return true
  const names = Object.keys(headers)
  const others = names.map((name) => name.toLowerCase()).filter((name) => name !== "idempotency-key")
  return names.every((name) => NAME.test(name) && !TAKEN.test(name) && typeof headers[name] === "string" && VALUE.test(headers[name])) && new Set(others).size === others.length
}

const strings = (values: object | undefined): Record<string, string | string[]> =>
  Object.fromEntries(Object.entries(values ?? {}).filter(([, value]) => value !== undefined).map(([name, value]) => [name, Array.isArray(value) ? value.map(String) : String(value)]))

/** Node's `fetch` gives up a connect after this, whatever time the call has. Deno's has no such limit */
const CONNECT_MS = "Deno" in globalThis ? undefined : 10_000

/** sends through the addon what nothing in front of `fetch` would see */
class Transport extends PureTransport {
  readonly #token: string | undefined
  #engine: Engine | null | undefined
  #made: TransportConfig
  readonly #checked: boolean
  #encoded = false

  constructor(config: TransportConfig, token: string | undefined) {
    super(config, token)
    this.#token = token
    this.#made = { ...config, retry: config.retry && { ...config.retry } }
    this.#checked = !config.baseUrl.toLowerCase().startsWith("http:")
    if (!own(config.fetch) || Number(config.timeoutMs) <= 0 || !VALUE.test(config.userAgent) || !/^https?:\/\/[^@?#\\\s]+$/i.test(config.baseUrl)) this.#engine = null
  }

  /** the server shows a certificate, and the runtime may trust one that the crate doesn't */
  get checked(): boolean {
    return this.#checked
  }

  /** objects can be stored with an encoding, which is for `fetch` to read: from now on they come through it */
  encoded(): void {
    this.#encoded = true
  }

  /** all calls go through `fetch` from now on */
  detour(): void {
    this.#engine = null
  }

  /** Whether nothing is in front of `fetch`. Each call asks, also one that goes there anyway: what is there now can leave a connection behind for the next one */
  #clear(): boolean {
    try {
      return plain(this.config.baseUrl)
    } catch {
      return false
    }
  }

  /** what runs a call now, nothing when it has to go through `fetch` */
  engine(options: CallOptions, operation?: OperationId): Engine | undefined {
    if (!this.#clear() || this.#engine === null || (this.#encoded && operation === "getObject")) return undefined
    try {
      return this.#usable(options)
    } catch {
      return undefined
    }
  }

  #usable({ signal, headers, retry: tried }: CallOptions): Engine | undefined {
    if (!sendable(headers) || (signal !== undefined && !(signal instanceof AbortSignal))) return undefined
    const { baseUrl, fetch, timeoutMs, retry, userAgent } = this.config
    const made = this.#made
    if (baseUrl !== made.baseUrl || fetch !== made.fetch || timeoutMs !== made.timeoutMs || !alike(retry, made.retry) || userAgent !== made.userAgent || Object.keys(this).length !== 1) return undefined
    if (retry !== false && tried !== false && !patient({ ...retry, ...tried })) return undefined
    return (this.#engine ??= this.#open()) ?? undefined
  }

  #open(): Engine | null {
    const addon = load()
    const { baseUrl, timeoutMs, retry, userAgent } = this.config
    try {
      return addon ? new Engine(addon, { baseUrl, token: this.#token, userAgent, timeoutMs: timeoutMs === Infinity ? null : finite(timeoutMs), retry: tries(retry), builtInRoots: true, connectMs: CONNECT_MS, fallback: true, shared: true }, undefined, answer) : null
    } catch {
      return null
    }
  }

  #request<T>(engine: Engine, operation: OperationId, parts: RequestParts, options: CallOptions, text: boolean, answer: (status: number, body: any) => T, other: (options: CallOptions) => Promise<T>): Promise<T> {
    return through(this, engine, operation, options, async () => {
      const { given, ...args } = request(operation, parts)
      const [, status, body] = await engine.call("request", { ...args, ...bounds(options) }, { signal: options.signal, given, text })
      return answer(status as number, body)
    }, other, OPERATIONS[operation].response === "binary" ? {} : { limitMs: this.config.timeoutMs })
  }

  override json<T>(operation: OperationId, parts: RequestParts = {}, options: CallOptions = {}): Promise<T> {
    const engine = this.engine(options)
    if (!engine) return super.json(operation, parts, options)
    return this.#request(engine, operation, parts, options, true, (status, body) => parseJson<T>(operation, status, body), (options) => super.json(operation, parts, options))
  }

  override jsonWithStatus<T>(operation: OperationId, parts: RequestParts, options: CallOptions): Promise<{ status: number; body: T }> {
    const engine = this.engine(options)
    if (!engine) return super.jsonWithStatus(operation, parts, options)
    return this.#request(engine, operation, parts, options, true, (status, body) => ({ status, body: parseJson<T>(operation, status, body) }), (options) => super.jsonWithStatus(operation, parts, options))
  }

  override bytes(operation: OperationId, parts: RequestParts, options: CallOptions): Promise<Uint8Array> {
    const engine = this.engine(options, operation)
    if (!engine) return super.bytes(operation, parts, options)
    return this.#request<Uint8Array>(engine, operation, parts, options, false, (_, body) => body, (options) => super.bytes(operation, parts, options))
  }

  override send(operation: OperationId, parts: RequestParts = {}, options: CallOptions = {}): Promise<Response> {
    this.#clear()
    return super.send(operation, parts, options)
  }

  /** a HEAD, whose answer is its headers; what reads another answer needs the one of `fetch` */
  override read<T>(operation: OperationId, parts: RequestParts, options: CallOptions, read: Reader<T>): Promise<T> {
    const head = OPERATIONS[operation].method === "HEAD"
    if (!head) this.#clear()
    const engine = head ? this.engine(options) : undefined
    if (!engine) return super.read(operation, parts, options, read)
    const { accept = [], ...rest } = parts
    return through(this, engine, operation, options, async () => {
      const args = { ...request(operation, rest), ...bounds(options) }
      const answered = await engine.call("request", args, { signal: options.signal, heads: true }).catch((error: unknown) => {
        if (error instanceof Failure && accept.includes(error.problem.status)) return [11, error.problem.status, undefined, "[]"] as Output
        throw error
      })
      const [, status, , heads] = answered as [number, number, unknown, string]
      return read(new Response(null, { status, headers: JSON.parse(heads) as [string, string][] }), 1)
    }, (options) => super.read(operation, parts, options, read), { limitMs: this.config.timeoutMs })
  }

  override deleted(operation: OperationId, path: Record<string, string>, options: CallOptions): Promise<boolean> {
    const engine = this.engine(options)
    if (!engine) return super.deleted(operation, path, options)
    return through(this, engine, operation, options, async () => {
      const [, there] = await engine.call("delete", { ...request(operation, { path }), ...bounds(options) }, options)
      return there === 1
    }, (options) => super.deleted(operation, path, options), { limitMs: this.config.timeoutMs })
  }

  override stream(operation: OperationId, parts: RequestParts, options: CallOptions): Promise<ReadableStream<Uint8Array>> {
    const engine = this.engine(options, operation)
    if (!engine) return super.stream(operation, parts, options)
    const { baseUrl } = this.config
    return through(this, engine, operation, options, () => engine.open({ ...request(operation, parts), ...bounds(options) }, options, (problem) => callError(new Failure(problem), operation, baseUrl)), (options) => super.stream(operation, parts, options))
  }
}

/** the arguments of a plain request */
function request(operation: OperationId, { path, query, body, contentType, idempotencyKey, keyed, accept, headersTimeoutMs }: RequestParts): { given?: Uint8Array; [name: string]: unknown } {
  if (idempotencyKey || keyed || accept || headersTimeoutMs !== undefined) unfit()
  const args = { operation, path: strings(path), query: strings(query) }
  const { body: kind } = OPERATIONS[operation]
  if (body === undefined || !kind) return args
  if (kind === "json") return { ...args, body }
  return body instanceof Uint8Array && VALUE.test(contentType ?? "") ? { ...args, contentType, given: body } : unfit()
}

interface Way {
  /** the time a call has when its options don't say */
  limitMs?: number
  told?: (error: unknown) => unknown
}

/** what runs a call now: only this file's transports have it. A public method asks first and else calls the one it overrides at once, so that a stack has no more lines than without the addon */
const engineOf = (transport: PureTransport, options: CallOptions): Engine | undefined => (transport instanceof Transport ? transport.engine(options) : undefined)

/**
 * Runs a call on the engine, or as `other` does it when the crate can't read the arguments: the
 * TypeScript code then says what is wrong with them, or sends them. So it does when the crate has no
 * TLS with the server, because the runtime may have been told to trust it or have older ciphers, and
 * for a GET whose answer has an encoding that it leaves to `fetch`.
 */
async function through<O extends WaitOptions, T>(from: PureTransport, engine: Engine, operation: string, options: O, run: () => Promise<T>, other: (options: O) => Promise<T>, way: Way = {}): Promise<T> {
  const transport = from as Transport
  const { limitMs, told = (error) => callError(error, operation, transport.config.baseUrl) } = way
  const until = endOf(options, limitMs)
  try {
    return await run()
  } catch (error) {
    const timed = until === Infinity ? options : { ...options, deadline: until }
    if (why(error) === "fallback") {
      transport.detour()
      return other(timed)
    }
    if (why(error) === "encoded" && OPERATIONS[operation as OperationId]?.method === "GET") {
      if (operation === "getObject") transport.encoded()
      const { attempt } = (error as Failure).problem.reason!
      return other({ ...timed, retry: left(transport.config.retry, (options as CallOptions).retry, attempt!) })
    }
    const unsent = error instanceof Unstarted || (error instanceof Failure && error.problem.code === "caller_error" && error.problem.status === 0)
    if (!unsent) throw told(error)
  }
  return other(options)
}

const why = (error: unknown): string | undefined => (error instanceof Failure ? error.problem.reason?.kind : undefined)

/** more than this goes up in parts */
const WHOLE_BYTES = 64 * 1024 * 1024

type Read = ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>

/** a source that can still go to the TypeScript code with all that was read, so it isn't cancelled before its call is over */
class Kept {
  #reads: Read[] = []
  #size = 0
  #unwanted = false

  constructor(readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  /** what doesn't fit into one request is asked for only when the server has answered the start of an upload in parts: nothing goes back then */
  async read(): Read {
    if (this.#size > WHOLE_BYTES) this.#reads = []
    const next = this.reader.read()
    this.#reads.push(next)
    const read = await next
    this.#size += read.value?.byteLength ?? 0
    return read
  }

  async cancel(): Promise<void> {
    this.#unwanted = true
  }

  over(): void {
    if (this.#unwanted) this.reader.cancel().catch(() => {})
  }

  rest(): ReadableStream<Uint8Array> {
    return new ReadableStream({
      pull: async (controller) => {
        const { done, value } = await (this.#reads.shift() ?? this.reader.read())
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel: (reason) => this.reader.cancel(reason),
    }, { highWaterMark: 0 })
  }
}

type Data = Uint8Array | ReadableStream<Uint8Array>

/** an archive or an object: bytes at once, or a stream */
function upload<O extends CallOptions, T>(transport: PureTransport, engine: Engine, operation: string, to: object, contentType: string | undefined, data: Data, options: O, other: (data: Data, options: O) => Promise<T>): Promise<T> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let rest: ReadableStream<Uint8Array> | undefined
  return through(transport, engine, operation, options, async () => {
    if (contentType !== undefined && !VALUE.test(contentType)) unfit()
    const args = { ...to, contentType, ...bounds(options) }
    const run = async (given: { given: Uint8Array } | { callbacks: Callbacks }) => {
      const [, body] = await engine.call("upload", args, { signal: options.signal, text: true, ...given })
      return (JSON.parse(body as string) ?? undefined) as T
    }
    if (data instanceof Uint8Array) return run({ given: data })
    if (typeof data?.getReader !== "function") unfit()
    reader = data.getReader()
    if (!(transport as Transport).checked) return run({ callbacks: { source: reader } })
    const kept = new Kept(reader)
    try {
      return await run({ callbacks: { source: kept } })
    } catch (error) {
      if (why(error) === "fallback") rest = kept.rest()
      throw error
    } finally {
      if (!rest) kept.over()
    }
  }, (options) => {
    if (rest) return other(rest, options)
    reader?.releaseLock()
    return other(data, options)
  })
}

export class Sandboxes extends pure.Sandboxes {
  override create(spec: CreateSandboxRequest = {}, options: pure.CreateOptions = {}): Promise<Sandbox> {
    const { transport, region } = (this as unknown as { kyora: pure.Kyora }).kyora
    const engine = engineOf(transport, options)
    if (!engine) return super.create(spec, options)
    return through(transport, engine, "createSandbox", options, async () => {
      const { signal } = options
      const idempotencyKey = callerKey("createSandbox", options.idempotencyKey, options.headers)
      const body = region !== undefined && spec.region === undefined ? { ...spec, region } : spec
      let owned = !idempotencyKey
      // what they return is not waited for
      const report = (event: { type: string; body?: string; replayed?: boolean | null }) => {
        if (event.replayed === false) owned = true
        if (event.type === "replayed") options.onReplayed?.(event.replayed ?? null)
        else if (event.type === "queued") options.onQueued?.(JSON.parse(event.body!))
      }
      // a sandbox of this call is deleted by now
      const raised = (error: unknown, { sandboxId }: Problem) => {
        if (!owned && error instanceof KyoraError && typeof sandboxId === "string") error.sandboxId = sandboxId
      }
      const told = options.onQueued || options.onReplayed ? { report, raised } : undefined
      const [, made] = await engine.call("create", { body, seconds: spec.wait || undefined, idempotencyKey, report: told !== undefined, ...bounds(options) }, { signal, callbacks: told, text: true })
      return JSON.parse(made as string) as Sandbox
    }, (options) => super.create(spec, options), { limitMs: spec?.wait ? spec.wait * 1000 + DEFAULT_TIMEOUTS.queueGraceMs : DEFAULT_TIMEOUTS.createMs })
  }
}

/** a private field of the class below, not one of its own here: somebody may have put a Proxy around the object */
const transportOf = (part: unknown): PureTransport => (part as { transport: PureTransport }).transport

export class Exec extends PureExec {
  override run(sandbox: string, request: ExecRequest, options: ExecOptions = {}): Promise<ExecResult> {
    const transport = transportOf(this)
    const engine = engineOf(transport, options)
    if (!engine) return super.run(sandbox, request, options)
    const start = () => {
      const key = request.key === "" ? unfit() : (request.key ?? randomKey("sdk-"))
      return { run: { body: { ...request, resumable: true, key }, key, stdin: request.stdin ? new TextEncoder().encode(request.stdin).length : 0 } }
    }
    return drive(transport, engine, sandbox, start, options, false, (options) => super.run(sandbox, request, options))
  }

  override attach(sandbox: string, execId: string, options: ExecOptions & { from?: ByteOffsets } = {}): Promise<ExecResult> {
    const transport = transportOf(this)
    const engine = engineOf(transport, options)
    if (!engine) return super.attach(sandbox, execId, options)
    return drive(transport, engine, sandbox, () => ({ attach: execId, from: options.from }), options, true, (options) => super.attach(sandbox, execId, options))
  }
}

function drive<O extends ExecOptions>(transport: PureTransport, engine: Engine, sandbox: string, command: () => object, options: O, attached: boolean, other: (options: O) => Promise<ExecResult>): Promise<ExecResult> {
  const { baseUrl } = transport.config
  let until = Infinity
  return through(transport, engine, "execCommand", options, async () => {
    const { signal, onOutput, maxOutputBytes, reattachWindowMs, idleMs, cancelOnAbort } = options
    until = endOf(options)
    const args = {
      sandbox, ...command(), ...limits(options),
      maxOutputBytes: finite(maxOutputBytes), reattachWindowMs: finite(reattachWindowMs), idleMs: finite(idleMs),
      cancelOnAbort: cancelOnAbort !== false, output: onOutput ? "handed" : undefined,
    }
    const callbacks = onOutput && { output: (stderr: boolean, chunk: Uint8Array) => onOutput(stderr ? "stderr" : "stdout", chunk) }
    return exited(await engine.call("exec", args, { signal, callbacks }))
  }, other, { told: (error) => execError(error, sandbox, baseUrl, attached, Date.now() >= until) })
}

function exited([, data, stdout, stderr]: Output): ExecResult {
  const { exit, truncated, execId, key } = JSON.parse(data as string)
  return { exitCode: exit.code, signal: exit.signal, timedOut: exit.timedOut === true, durationMs: exit.durationMs, stdout: stdout as Uint8Array, stderr: stderr as Uint8Array, truncated, execId, key }
}

interface Entry {
  name: string
  kind: TarEntry["type"]
  mode: number
  size: number
  mtime: number
  linkname: string
  data: Uint8Array
}

export class Files extends pure.Files {
  override uploadTar(sandbox: string, archive: Uint8Array | ReadableStream<Uint8Array>, options: pure.UploadOptions & { contentType?: "application/x-tar" | "application/zstd" } = {}): Promise<PushFilesResponse> {
    const transport = transportOf(this)
    const engine = engineOf(transport, options)
    if (!engine) return super.uploadTar(sandbox, archive, options)
    const { dest, contentType = "application/x-tar" } = options
    // the TypeScript code writes null and "" down in the one way or the other, by the archive's size
    if (dest !== undefined && (typeof dest !== "string" || !dest)) return super.uploadTar(sandbox, archive, options)
    return upload(transport, engine, "uploadTar", { sandbox, dest }, contentType, archive, options, (archive, options) => super.uploadTar(sandbox, archive, options))
  }

  override download(sandbox: string, paths: readonly string[], options: CallOptions = {}): Promise<TarEntry[]> {
    const transport = transportOf(this)
    const engine = engineOf(transport, options)
    if (!engine) return super.download(sandbox, paths, options)
    return through(transport, engine, "pullFiles", options, async () => {
      const [, entries] = await engine.call("download", { sandbox, paths, ...bounds(options) }, options)
      return (entries as Entry[]).map(({ name, kind: type, mode, size, mtime, linkname, data }) => ({ name, type, mode, size, mtime, linkname, data }))
    }, (options) => super.download(sandbox, paths, options))
  }
}

export class Objects extends pure.Objects {
  override put(bucket: string, key: string, data: Uint8Array | string | ReadableStream<Uint8Array>, options: pure.PutObjectOptions = {}): Promise<PutObjectResponse> {
    const transport = transportOf(this)
    const engine = engineOf(transport, options)
    if (!engine) return super.put(bucket, key, data, options)
    const { contentType, ...rest } = options
    return upload(transport, engine, "putObject", { bucket, key }, contentType, typeof data === "string" ? new TextEncoder().encode(data) : data, rest, (data, rest) => super.put(bucket, key, data, contentType === undefined ? rest : { ...rest, contentType }))
  }
}

export class Storage extends pure.Storage {
  override readonly objects: Objects

  constructor(kyora: pure.Kyora) {
    super(kyora)
    this.objects = new Objects(kyora.transport)
  }
}

const PARTS: pure.Parts = { Transport, Sandboxes, Exec, Files, Storage }
const Client = pure.Kyora as unknown as new (options: pure.KyoraOptions, parts: pure.Parts) => pure.Kyora

export class Kyora extends Client {
  constructor(options: pure.KyoraOptions = {}) {
    super(options, PARTS)
    if (options.fetch) (this.transport as Transport).detour()
  }
}
