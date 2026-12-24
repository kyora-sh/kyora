import { load } from "./addon.js"
import * as pure from "./client.js"
import { Engine, Failure, Unstarted, type Output } from "./engine.js"
import { Exec as PureExec, type ByteOffsets, type ExecOptions, type ExecRequest, type ExecResult } from "./exec.js"
import { OPERATIONS, type OperationId } from "./generated/operations.js"
import type { CreateSandboxRequest, PushFilesResponse, PutObjectResponse, Sandbox } from "./generated/schemas.js"
import { callerKey, endOf, parseJson, randomKey, Transport as PureTransport, type CallOptions, type RequestParts, type RetryOptions, type TransportConfig, type WaitOptions } from "./http.js"
import { own, plain } from "./plain.js"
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
  if (Object.values(retry).some((value) => value === undefined)) unfit()
  return { maxAttempts: finite(maxAttempts, 0xffffffff), baseDelayMs: finite(baseDelayMs), maxDelayMs: finite(maxDelayMs), maxRetryAfterMs: finite(maxRetryAfterMs) }
}

/** null is no limit for the crate, and nothing is the client's own */
function limits({ timeoutMs, deadline }: WaitOptions): object {
  const left = deadline === undefined ? Infinity : Number(deadline) - Date.now()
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

/** sends through the addon what nothing in front of `fetch` would see */
class Transport extends PureTransport {
  readonly #token: string | undefined
  #engine: Engine | null | undefined
  #made: TransportConfig

  constructor(config: TransportConfig, token: string | undefined) {
    super(config, token)
    this.#token = token
    this.#made = { ...config }
    if (!own(config.fetch) || !VALUE.test(config.userAgent) || !/^https?:\/\/[^@?#\\\s]+$/i.test(config.baseUrl)) this.#engine = null
  }

  /** the caller has a `fetch` of their own */
  detour(): void {
    this.#engine = null
  }

  /** what runs a call now, nothing when it has to go through `fetch` */
  engine({ signal, headers }: CallOptions): Engine | undefined {
    if (this.#engine === null || !plain(this.config.baseUrl)) return undefined
    if (!sendable(headers) || (signal !== undefined && !(signal instanceof AbortSignal))) return undefined
    const { baseUrl, fetch, timeoutMs, retry, userAgent } = this.config
    const made = this.#made
    if (baseUrl !== made.baseUrl || fetch !== made.fetch || timeoutMs !== made.timeoutMs || retry !== made.retry || userAgent !== made.userAgent || Object.keys(this).length !== 1) return undefined
    return (this.#engine ??= this.#open()) ?? undefined
  }

  #open(): Engine | null {
    const addon = load()
    const { baseUrl, timeoutMs, retry, userAgent } = this.config
    try {
      return addon ? new Engine(addon, { baseUrl, token: this.#token, userAgent, timeoutMs: timeoutMs === Infinity ? null : finite(timeoutMs), retry: tries(retry), builtInRoots: true, shared: true }) : null
    } catch {
      return null
    }
  }

  #request<T>(operation: OperationId, parts: RequestParts, options: CallOptions, text: boolean, answer: (status: number, body: any) => T, other: () => Promise<T>): Promise<T> {
    return through(this, operation, options, async (engine) => {
      const { given, ...args } = request(operation, parts)
      const [, status, body] = await engine.call("request", { ...args, ...bounds(options) }, { signal: options.signal, given, text })
      return answer(status as number, body)
    }, other)
  }

  override json<T>(operation: OperationId, parts: RequestParts = {}, options: CallOptions = {}): Promise<T> {
    return this.#request(operation, parts, options, true, (status, body) => parseJson<T>(operation, status, body), () => super.json(operation, parts, options))
  }

  override jsonWithStatus<T>(operation: OperationId, parts: RequestParts, options: CallOptions): Promise<{ status: number; body: T }> {
    return this.#request(operation, parts, options, true, (status, body) => ({ status, body: parseJson<T>(operation, status, body) }), () => super.jsonWithStatus(operation, parts, options))
  }

  override bytes(operation: OperationId, parts: RequestParts, options: CallOptions): Promise<Uint8Array> {
    return this.#request<Uint8Array>(operation, parts, options, false, (_, body) => body, () => super.bytes(operation, parts, options))
  }

  override deleted(operation: OperationId, path: Record<string, string>, options: CallOptions): Promise<boolean> {
    return through(this, operation, options, async (engine) => {
      const [, there] = await engine.call("delete", { ...request(operation, { path }), ...bounds(options) }, options)
      return there === 1
    }, () => super.deleted(operation, path, options))
  }

  override stream(operation: OperationId, parts: RequestParts, options: CallOptions): Promise<ReadableStream<Uint8Array>> {
    const { baseUrl } = this.config
    return through(this, operation, options, (engine) => engine.open({ ...request(operation, parts), ...bounds(options) }, options, (problem) => callError(new Failure(problem), operation, baseUrl)), () => super.stream(operation, parts, options))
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

/**
 * Runs a call through the addon, or through `other` when something is in front of `fetch` or the crate
 * can't read the arguments: the TypeScript code then says what is wrong with them, or sends them.
 */
async function through<T>(
  transport: PureTransport,
  operation: string,
  options: CallOptions,
  run: (engine: Engine) => Promise<T>,
  other: () => Promise<T>,
  told: (error: unknown) => unknown = (error) => callError(error, operation, transport.config.baseUrl),
): Promise<T> {
  const engine = transport instanceof Transport ? transport.engine(options) : undefined
  if (engine) {
    try {
      return await run(engine)
    } catch (error) {
      const unsent = error instanceof Unstarted || (error instanceof Failure && error.problem.code === "caller_error" && error.problem.status === 0)
      if (!unsent) throw told(error)
    }
  }
  return other()
}

/** an archive or an object: bytes at once, or the reader of a stream */
async function upload<T>(transport: PureTransport, operation: string, to: object, contentType: string | undefined, data: Uint8Array | ReadableStream<Uint8Array>, options: CallOptions, other: () => Promise<T>): Promise<T> {
  let source: ReadableStreamDefaultReader<Uint8Array> | undefined
  return through(transport, operation, options, async (engine) => {
    if (contentType !== undefined && !VALUE.test(contentType)) unfit()
    const args = { ...to, contentType, ...bounds(options) }
    if (!(data instanceof Uint8Array)) source = data.getReader()
    const [, body] = await engine.call("upload", args, { signal: options.signal, text: true, ...(source ? { callbacks: { source } } : { given: data as Uint8Array }) })
    return (JSON.parse(body as string) ?? undefined) as T
  }, () => {
    source?.releaseLock()
    return other()
  })
}

export class Sandboxes extends pure.Sandboxes {
  readonly #kyora: pure.Kyora

  constructor(kyora: pure.Kyora) {
    super(kyora)
    this.#kyora = kyora
  }

  override async create(spec: CreateSandboxRequest = {}, options: pure.CreateOptions = {}): Promise<Sandbox> {
    const { transport, region } = this.#kyora
    return through(transport, "createSandbox", options, async (engine) => {
      const { signal, onQueued, onReplayed } = options
      const idempotencyKey = callerKey("createSandbox", options.idempotencyKey, options.headers)
      const body = region !== undefined && spec.region === undefined ? { ...spec, region } : spec
      // what they return is not waited for
      const report = (event: { type: string; body?: string; replayed?: boolean | null }) => {
        if (event.type === "replayed") onReplayed?.(event.replayed ?? null)
        else if (event.type === "queued") onQueued?.(JSON.parse(event.body!))
      }
      const told = onQueued || onReplayed ? { report } : undefined
      const [, made] = await engine.call("create", { body, seconds: spec.wait || undefined, idempotencyKey, report: told !== undefined, ...bounds(options) }, { signal, callbacks: told, text: true })
      return JSON.parse(made as string) as Sandbox
    }, () => super.create(spec, options))
  }
}

export class Exec extends PureExec {
  readonly #transport: PureTransport

  constructor(transport: PureTransport) {
    super(transport)
    this.#transport = transport
  }

  override async run(sandbox: string, request: ExecRequest, options: ExecOptions = {}): Promise<ExecResult> {
    const start = () => {
      const key = request.key === "" ? unfit() : (request.key ?? randomKey("sdk-"))
      return { run: { body: { ...request, resumable: true, key }, key, stdin: request.stdin ? new TextEncoder().encode(request.stdin).length : 0 } }
    }
    return this.#drive(sandbox, start, options, false, () => super.run(sandbox, request, options))
  }

  override async attach(sandbox: string, execId: string, options: ExecOptions & { from?: ByteOffsets } = {}): Promise<ExecResult> {
    return this.#drive(sandbox, () => ({ attach: execId, from: options.from }), options, true, () => super.attach(sandbox, execId, options))
  }

  #drive(sandbox: string, command: () => object, options: ExecOptions, attached: boolean, other: () => Promise<ExecResult>): Promise<ExecResult> {
    const { signal, onOutput, maxOutputBytes, reattachWindowMs, idleMs, cancelOnAbort } = options
    const until = endOf(options)
    const { baseUrl } = this.#transport.config
    return through(this.#transport, "execCommand", { signal }, async (engine) => {
      const args = {
        sandbox, ...command(), ...limits(options),
        maxOutputBytes: finite(maxOutputBytes), reattachWindowMs: finite(reattachWindowMs), idleMs: finite(idleMs),
        cancelOnAbort: cancelOnAbort !== false, output: onOutput ? "handed" : undefined,
      }
      const callbacks = onOutput && { output: (stderr: boolean, chunk: Uint8Array) => onOutput(stderr ? "stderr" : "stdout", chunk) }
      return exited(await engine.call("exec", args, { signal, callbacks }))
    }, other, (error) => execError(error, sandbox, baseUrl, attached, Date.now() >= until))
  }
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
  readonly #transport: PureTransport

  constructor(transport: PureTransport) {
    super(transport)
    this.#transport = transport
  }

  override async uploadTar(sandbox: string, archive: Uint8Array | ReadableStream<Uint8Array>, options: pure.UploadOptions & { contentType?: "application/x-tar" | "application/zstd" } = {}): Promise<PushFilesResponse> {
    const { dest, contentType = "application/x-tar" } = options
    return upload(this.#transport, "uploadTar", { sandbox, dest }, contentType, archive, options, () => super.uploadTar(sandbox, archive, options))
  }

  override async download(sandbox: string, paths: readonly string[], options: CallOptions = {}): Promise<TarEntry[]> {
    return through(this.#transport, "pullFiles", options, async (engine) => {
      const [, entries] = await engine.call("download", { sandbox, paths, ...bounds(options) }, options)
      return (entries as Entry[]).map(({ name, kind: type, mode, size, mtime, linkname, data }) => ({ name, type, mode, size, mtime, linkname, data }))
    }, () => super.download(sandbox, paths, options))
  }
}

export class Objects extends pure.Objects {
  readonly #transport: PureTransport

  constructor(transport: PureTransport) {
    super(transport)
    this.#transport = transport
  }

  override async put(bucket: string, key: string, data: Uint8Array | string | ReadableStream<Uint8Array>, options: pure.PutObjectOptions = {}): Promise<PutObjectResponse> {
    const { contentType, ...rest } = options
    return upload(this.#transport, "putObject", { bucket, key }, contentType, typeof data === "string" ? new TextEncoder().encode(data) : data, rest, () => super.put(bucket, key, data, options))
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
