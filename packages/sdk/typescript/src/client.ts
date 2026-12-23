import { KyoraTypeError, finalRefusal, KyoraError } from "./errors.js"
import { Exec } from "./exec.js"
import { OPERATIONS, type OperationId, type Operations } from "./generated/operations.js"
import type {
  Bucket,
  BucketCors,
  BucketList,
  CreateBucketRequest,
  CreateNetworkRequest,
  CreateSandboxRequest,
  CreateSecretBindingRequest,
  CreateSecretDeliveryRequest,
  CreateSecretRequest,
  CreateSnapshotRequest,
  CreateStorageKeyRequest,
  CreateStorageKeyResponse,
  CreateTokenRequest,
  CreateTokenResponse,
  CreateUploadResponse,
  DeleteBucketProgress,
  DeleteBucketResponse,
  Domain,
  DomainList,
  ExposePortRequest,
  Health,
  HeldPortList,
  LoginResponse,
  Me,
  MultipartStartResponse,
  Network,
  NetworkList,
  NetworkUpdateRequest,
  NetworkUpdateResponse,
  ObjectList,
  Page,
  PageList,
  Port,
  PortList,
  PortWithSandbox,
  PresignRequest,
  PresignResponse,
  PublishPageRequest,
  PushFilesResponse,
  PutObjectResponse,
  PutPartResponse,
  QueueTicket,
  RegionList,
  ResolveResponse,
  RotateSecretRequest,
  Sandbox,
  SandboxList,
  SandboxStats,
  Secret,
  SecretBinding,
  SecretDelivery,
  SecretList,
  SetRegionResponse,
  Snapshot,
  SnapshotList,
  StorageAudit,
  StorageKey,
  StorageKeyList,
  RevokeStorageKeyResponse,
  Token,
  TokenList,
  UpdateSandboxRequest,
  UpdateSecretGrantRequest,
  UploadPartResponse,
  Usage,
} from "./generated/schemas.js"
import { callerKey, DEFAULT_BASE_URL, DEFAULT_RETRY, DEFAULT_TIMEOUTS, endOf, pause, readJson, timeoutError, Transport, USER_AGENT, type CallOptions, type RequestParts, type RetryOptions, type WaitOptions } from "./http.js"
import { follow, labelQuery, matching, type ListOptions, type ListPage } from "./paging.js"
import { packFiles, unpack, type FileInput, type TarEntry } from "./tar.js"

export interface KyoraOptions {
  /** a kyora token (kyora_...); defaults to the KYORA_TOKEN environment variable */
  token?: string
  /** defaults to KYORA_VMS_URL when available, then https://api.kyora.sh */
  baseUrl?: string
  /** the region creates and restores go to when they name none; unset, kyora picks */
  region?: string
  /** a fetch of your own (a proxy, a test double); default the global fetch */
  fetch?: typeof fetch
  /** how long a call that does not stream may take, retries included (default 30 s) */
  timeoutMs?: number
  /** how failed calls are repeated; false: never */
  retry?: RetryOptions | false
  userAgent?: string
}

export interface CreateOptions extends CallOptions {
  /**
   * The create's Idempotency-Key; a fresh one by default, the same for every retry of this call. A
   * create cut short by its deadline or an abort may still have made its sandbox: the same create
   * with the same key answers that sandbox instead of making another.
   */
  idempotencyKey?: string
  /** each ticket while a create with `wait` waits in line for room */
  onQueued?: (ticket: QueueTicket) => void
  /**
   * Once the create answers its sandbox or its ticket (never for an error), from the answer's
   * Idempotent-Replayed header: true when it is a create an earlier request under the same key started
   * (with your own key, possibly someone else's), false when this call's request made it, null when
   * kyora doesn't say.
   */
  onReplayed?: (replayed: boolean | null) => void
}

export interface PollOptions<T> extends WaitOptions {
  /** each state while it is waited on */
  onProgress?: (current: T) => void
  /** the first wait between polls, doubled up to 5 s (default 1 s) */
  intervalMs?: number
}

export interface UploadOptions extends CallOptions {
  /** where the archive unpacks, under /work (default /work) */
  dest?: string
}

/** the arguments of a raw call: the operation's path parameters, query, body and headers */
export type CallInput<O extends OperationId> = ((typeof OPERATIONS)[O]["pathParams"] extends readonly [] ? { path?: Record<string, never> } : { path: Operations[O]["path"] }) & {
  query?: Operations[O]["query"]
  body?: Operations[O]["body"]
  headers?: Record<string, string>
  contentType?: string
}

/** JSON operations answer their parsed body; streamed, binary and HEAD ones the Response, headers and all */
export type CallResult<O extends OperationId> = (typeof OPERATIONS)[O]["method"] extends "HEAD" ? Response : (typeof OPERATIONS)[O]["response"] extends "json" | "none" ? Operations[O]["response"] : Response

const CREATE_TIMEOUT_MS = DEFAULT_TIMEOUTS.createMs
const QUEUE_POLL_S = 25
const QUEUE_GRACE_MS = DEFAULT_TIMEOUTS.queueGraceMs
/** failed polls in a row before the wait in line gives up */
const QUEUE_RETRIES = 8
const POLL_TIMEOUT_MS = DEFAULT_TIMEOUTS.pollMs
/** an archive up to this size goes up in one PUT; a larger one in parts */
const SINGLE_UPLOAD_BYTES = 64 * 1024 * 1024

/** one request per part of a large upload may take this long */
const TRANSFER_TIMEOUT_MS = DEFAULT_TIMEOUTS.transferMs
/** the part sizes the SDK accepts from kyora: a part is held in memory whole */
const MIN_PART_BYTES = 64 * 1024
const MAX_PART_BYTES = 256 * 1024 * 1024

/** an archive read in parts of a given size, from bytes or a stream */
interface PartSource {
  /** all of it when it has at most `size` bytes; else null, and `next` starts at its first byte */
  whole(size: number): Promise<Uint8Array | null>
  next(size: number): Promise<Uint8Array>
  cancel(): void
}

function bytesSource(bytes: Uint8Array): PartSource {
  let offset = 0
  return {
    whole: async (size) => (bytes.length <= size ? bytes : null),
    next: async (size) => {
      const part = bytes.subarray(offset, offset + size)
      offset += part.length
      return part
    },
    cancel: () => {},
  }
}

/** what follows the first `size` bytes; a small rest is copied, so that it does not keep the whole chunk in memory */
function restOf(chunk: Uint8Array, size: number): Uint8Array[] {
  if (chunk.length <= size) return []
  const rest = chunk.subarray(size)
  return [rest.length < size ? new Uint8Array(rest) : rest]
}

/**
 * Chunks are joined once a part is complete, while they may be few. From half a part on, or at once
 * in a stream known to be long, the part's array is made first and filled as they come: joining at
 * the end would hold all of it twice, more than a Worker's memory.
 */
function streamSource(stream: ReadableStream<Uint8Array>): PartSource {
  const reader = stream.getReader()
  /** read, but not handed out yet */
  let held: Uint8Array[] = []
  let long = false

  async function next(size: number): Promise<Uint8Array> {
    const ready = held[0]
    if (ready && ready.length >= size) {
      held.splice(0, 1, ...restOf(ready, size))
      return ready.subarray(0, size)
    }
    let chunks: Uint8Array[] = []
    let part: Uint8Array | undefined
    let filled = 0
    const join = (length: number) => {
      const joined = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) {
        joined.set(chunk, offset)
        offset += chunk.length
      }
      chunks = []
      return joined
    }
    while (filled < size) {
      let chunk = held.shift()
      if (!chunk) {
        const read = await reader.read()
        if (read.done) break
        if (read.value.length === 0) continue
        chunk = read.value
      }
      const taken = chunk.subarray(0, size - filled)
      held.unshift(...restOf(chunk, taken.length))
      if (part) part.set(taken, filled)
      else chunks.push(taken)
      filled += taken.length
      if (!part && (long || filled > size / 2)) part = join(size)
    }
    return (part ?? join(filled)).subarray(0, filled)
  }

  return {
    next,
    async whole(size) {
      const start = await next(size + 1)
      if (start.length <= size) return start
      held.unshift(start)
      long = true
      return null
    },
    cancel() {
      reader.cancel().catch(() => {})
    },
  }
}

/** hands each part to `send`, in a call of its own: a loop would keep a part in memory while the next one is read */
async function sendParts(next: () => Promise<Uint8Array>, send: (part: Uint8Array, n: number) => Promise<void>): Promise<void> {
  const one = async (n: number) => {
    const part = await next()
    if (part.length === 0) return false
    await send(part, n)
    return true
  }
  let n = 1
  while (await one(n)) n++
}

/** how long the cleanup of a failed upload may take */
const ABORT_UPLOAD_TIMEOUT_MS = 5_000

/** `promise`, or a timeout at `until`, or the signal's reason once it aborts */
function bounded<T>(promise: Promise<T>, until: number, signal: AbortSignal | undefined, operation: string): Promise<T> {
  if (!Number.isFinite(until) && !signal) return promise
  // after an abort nobody else waits for it
  promise.catch(() => {})
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = Number.isFinite(until) ? setTimeout(() => {
      signal?.removeEventListener("abort", stop)
      reject(timeoutError(operation))
    }, Math.max(0, until - Date.now())) : undefined
    if (signal?.aborted) return stop()
    signal?.addEventListener("abort", stop, { once: true })
    promise.then(
      (value) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", stop)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", stop)
        reject(error)
      },
    )
  })
}

/** waits for `promise` at most `ms` (no wait at all for 0 or less) */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  if (!(ms > 0)) return
  if (!Number.isFinite(ms)) {
    await promise
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}

/** a DELETE that is false when the thing was already gone, unless an earlier try of this call may have deleted it */
async function deleted(transport: Transport, operation: "deleteSandbox" | "deleteSnapshot" | "deleteDomain" | "deletePage", path: Record<string, string>, options: CallOptions): Promise<boolean> {
  return transport.read(operation, { path, accept: [404] }, options, async (response, attempt) => {
    await response.body?.cancel().catch(() => {})
    return response.status !== 404 || attempt > 1
  })
}

/** a poll that failed on the way, not with the create's outcome: nothing answered, a gateway, or a restart (do_reset) */
const lostOnTheWay = (error: unknown): error is KyoraError =>
  error instanceof KyoraError && !finalRefusal(error) && ((error.status === 0 && error.code === "network_error") || error.status === 502 || error.status === 504 || error.code === "do_reset" || (error.retryable && error.code.startsWith("http_")))

/** a keyed create's Idempotent-Replayed: null when kyora doesn't say */
function replayedOf(response: Response): boolean | null {
  const value = response.headers.get("idempotent-replayed")?.trim().toLowerCase()
  return value === "true" ? true : value === "false" ? false : null
}

const hasSandboxId = (body: unknown): body is Sandbox =>
  typeof body === "object" && body !== null && "id" in body && typeof body.id === "string" && !!body.id &&
  !("status" in body && body.status === "queued")

function isTicket(body: unknown): body is QueueTicket {
  return typeof body === "object" && body !== null && "status" in body && body.status === "queued" &&
    "ticket" in body && typeof body.ticket === "string" && body.ticket.trim().length > 0
}

function environment(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  return env?.[name] || undefined
}

const pageOf = <T>(items: T[] | undefined, next: string | undefined): ListPage<T> => ({ items: items ?? [], nextCursor: next || null })

export class Kyora {
  readonly transport: Transport
  readonly region: string | undefined
  readonly sandboxes: Sandboxes
  readonly exec: Exec
  readonly files: Files
  readonly snapshots: Snapshots
  readonly ports: Ports
  readonly storage: Storage
  readonly domains: Domains
  readonly pages: Pages
  readonly tokens: Tokens
  readonly networks: Networks
  readonly secrets: Secrets

  constructor(options: KyoraOptions = {}) {
    const fetcher = options.fetch ?? globalThis.fetch
    if (typeof fetcher !== "function") throw new KyoraTypeError("no fetch: pass one as options.fetch")
    this.transport = new Transport(
      {
        baseUrl: (options.baseUrl ?? (environment("KYORA_VMS_URL")?.trim() || DEFAULT_BASE_URL)).replace(/\/+$/, ""),
        fetch: fetcher,
        timeoutMs: options.timeoutMs ?? 30_000,
        retry: options.retry === false ? false : { ...DEFAULT_RETRY, ...options.retry },
        userAgent: options.userAgent ?? USER_AGENT,
      },
      options.token ?? environment("KYORA_TOKEN"),
    )
    this.region = options.region
    this.sandboxes = new Sandboxes(this)
    this.exec = new Exec(this.transport)
    this.files = new Files(this.transport)
    this.snapshots = new Snapshots(this)
    this.ports = new Ports(this.transport)
    this.storage = new Storage(this)
    this.domains = new Domains(this.transport)
    this.pages = new Pages(this.transport)
    this.tokens = new Tokens(this.transport)
    this.networks = new Networks(this.transport)
    this.secrets = new Secrets(this.transport)
  }

  toJSON(): Record<string, unknown> {
    return { ...this.transport.toJSON(), region: this.region ?? null }
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `Kyora { baseUrl: ${JSON.stringify(this.transport.config.baseUrl)}, region: ${JSON.stringify(this.region ?? null)} }`
  }

  /** kyora's health and free capacity; needs no token */
  health(options: CallOptions = {}): Promise<Health> {
    return this.transport.json("getHealth", {}, options)
  }

  regions(options: CallOptions = {}): Promise<RegionList> {
    return this.transport.json("listRegions", {}, options)
  }

  /** the account the token acts for, with its limits */
  me(options: CallOptions = {}): Promise<Me> {
    return this.transport.json("getMe", {}, options)
  }

  /** usage and its estimated cost, for `month` (YYYY-MM, default this one) */
  usage(month?: string, options: CallOptions = {}): Promise<Usage> {
    return this.transport.json("getUsage", { query: { month } }, options)
  }

  /** where the account's creates go when they name no region; null: kyora picks */
  async setDefaultRegion(region: string | null, options: CallOptions = {}): Promise<string | null> {
    return (await this.transport.json<SetRegionResponse>("setDefaultRegion", { body: { region } }, options)).region
  }

  /**
   * Any operation of the API by its operationId, for what the SDK has no helper for yet. Errors,
   * retries and idempotency keys work as for every other call.
   */
  async call<O extends OperationId>(operation: O, input: CallInput<O>, options: CallOptions = {}): Promise<CallResult<O>> {
    const parts: RequestParts = { body: input.body, ...(input.contentType ? { contentType: input.contentType } : {}) }
    if (input.path) parts.path = input.path as Record<string, string | number>
    if (input.query) parts.query = input.query as RequestParts["query"]
    const overridden = new Set(Object.keys(input.headers ?? {}).map(name => name.toLowerCase()))
    const defaults = Object.entries(options.headers ?? {}).filter(([name]) => !overridden.has(name.toLowerCase()))
    const headers = { ...Object.fromEntries(defaults), ...input.headers }
    if (!Object.hasOwn(OPERATIONS, operation)) throw new KyoraTypeError(`${operation}: unknown operation`)
    const spec = OPERATIONS[operation]
    if (spec.method !== "HEAD" && (spec.response === "json" || spec.response === "none")) return (await this.transport.json(operation, parts, { ...options, headers })) as CallResult<O>
    return (await this.transport.send(operation, parts, { ...options, headers })) as CallResult<O>
  }
}

/** asks `next` again, backing off from 1 s to 5 s, until `done`; a deadline that passes is a timeout */
async function poll<T>(operation: string, current: T, next: (call: CallOptions) => Promise<T>, done: (current: T) => boolean, options: PollOptions<T>): Promise<T> {
  const until = endOf(options, POLL_TIMEOUT_MS)
  const call: CallOptions = { deadline: until, ...(options.signal ? { signal: options.signal } : {}) }
  let delay = options.intervalMs ?? 1_000
  options.onProgress?.(current)
  while (!done(current)) {
    if (Date.now() + delay >= until) throw timeoutError(operation)
    await pause(delay, options.signal)
    delay = Math.min(5_000, delay * 2)
    current = await next(call)
    options.onProgress?.(current)
  }
  return current
}

export class Sandboxes {
  constructor(private readonly kyora: Kyora) {}

  private get transport(): Transport {
    return this.kyora.transport
  }

  /**
   * Creates a sandbox, under an Idempotency-Key, so a retry never creates a second one. With
   * `wait` (seconds) a create kyora has no room for waits in line: this long-polls its ticket until
   * the sandbox is placed. On failure it cancels only tickets known to belong to this call.
   */
  async create(spec: CreateSandboxRequest = {}, options: CreateOptions = {}): Promise<Sandbox> {
    const body: CreateSandboxRequest = this.kyora.region !== undefined && spec.region === undefined ? { ...spec, region: this.kyora.region } : spec
    const until = endOf(options, spec.wait ? spec.wait * 1000 + QUEUE_GRACE_MS : CREATE_TIMEOUT_MS)
    const parts: RequestParts = { body }
    const key = callerKey("createSandbox", options.idempotencyKey, options.headers)
    if (key) parts.idempotencyKey = key
    // read inside the call: a body that breaks off is asked again, under the same Idempotency-Key
    const { status, answer, replayed } = await this.transport.read("createSandbox", parts, { ...options, timeoutMs: Infinity, deadline: until }, async (response) => ({ status: response.status, answer: await readJson<unknown>("createSandbox", response), replayed: replayedOf(response) }))
    if (status === 202 && isTicket(answer)) return this.waitInLine(answer, until, options, replayed, !key || replayed === false)
    if (!hasSandboxId(answer)) {
      throw new KyoraError({ code: "bad_response", status, message: "createSandbox: expected a sandbox or queue ticket", operation: "createSandbox" })
    }
    try {
      options.onReplayed?.(replayed)
    } catch (error) {
      if (!key || replayed === false) await this.delete(answer.id).catch(() => false)
      else if (error instanceof KyoraError) error.sandboxId = answer.id
      throw error
    }
    return answer
  }

  private async waitInLine(ticket: QueueTicket, until: number, options: CreateOptions, replayed: boolean | null, owned: boolean): Promise<Sandbox> {
    let failures = 0
    try {
      options.onReplayed?.(replayed)
      options.onQueued?.(ticket)
      for (;;) {
        const left = until - Date.now()
        if (left <= 1_000) throw timeoutError("createSandbox")
        const wait = Math.max(1, Math.min(QUEUE_POLL_S, Math.floor(left / 1000) - 1))
        let status: number
        let answer: unknown
        try {
          // never repeated as is: an error the ticket answers is the create's own outcome; a body that breaks off is a poll lost on the way
          ;({ status, answer } = await this.transport.read("getQueueTicket", { path: { ticket: ticket.ticket }, query: { wait } }, { signal: options.signal, timeoutMs: (wait + 30) * 1000, deadline: until, retry: false }, async (response) => ({ status: response.status, answer: await readJson<unknown>("getQueueTicket", response) })))
        } catch (error) {
          if (options.signal?.aborted || !lostOnTheWay(error) || ++failures > QUEUE_RETRIES) throw error
          const retry = { ...(this.transport.config.retry || DEFAULT_RETRY), ...options.retry }
          const cap = retry.maxRetryAfterMs
          const after = error.retryAfterMs
          if (after !== undefined && (after > cap || Date.now() + after >= until)) throw error
          await pause(after ?? Math.min(5_000, 250 * 2 ** failures, Math.max(0, until - Date.now())), options.signal)
          continue
        }
        failures = 0
        if (status === 202 && isTicket(answer)) options.onQueued?.(answer)
        else if (status !== 202 && hasSandboxId(answer)) return answer
        else throw new KyoraError({ code: "bad_response", status, message: "getQueueTicket: expected a sandbox or queue ticket", operation: "getQueueTicket" })
      }
    } catch (error) {
      // out of line, so kyora never places a sandbox nobody waits for
      if (owned) await this.cancelTicket(ticket.ticket).catch(() => undefined)
      throw error
    }
  }

  /** a queued create's ticket; `wait` long-polls up to that many seconds (at most 30) */
  async ticket(ticket: string, wait?: number, options: CallOptions = {}): Promise<QueueTicket | Sandbox> {
    const { status, body } = await this.transport.jsonWithStatus<unknown>("getQueueTicket", { path: { ticket }, query: { wait } }, options)
    if (status === 202 && isTicket(body)) return body
    if (status !== 202 && hasSandboxId(body)) return body
    throw new KyoraError({ code: "bad_response", status, message: "getQueueTicket: expected a sandbox or queue ticket", operation: "getQueueTicket" })
  }

  async cancelTicket(ticket: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("cancelQueueTicket", { path: { ticket } }, options)
  }

  /** a sandbox by its id, its name, or a unique prefix of its id */
  get(id: string, options: CallOptions = {}): Promise<Sandbox> {
    return this.transport.json("getSandbox", { path: { id } }, options)
  }

  /** one page, newest first */
  async list(options: ListOptions = {}): Promise<ListPage<Sandbox>> {
    const answer = await this.transport.json<SandboxList>("listSandboxes", { query: { label: labelQuery(options.labels), limit: options.limit, cursor: options.cursor } }, options)
    return pageOf(matching(answer.sandboxes, options.labels), answer.next_cursor)
  }

  /** every sandbox matching `labels`, following next_cursor from `cursor` on */
  iterate(options: ListOptions = {}): AsyncGenerator<Sandbox> {
    return follow("listSandboxes", (cursor) => this.list({ ...options, ...(cursor === undefined ? {} : { cursor }) }), options.cursor)
  }

  /** live resource samples of every running sandbox */
  stats(options: CallOptions = {}): Promise<SandboxStats> {
    return this.transport.json("listSandboxes", { query: { stats: "1" } }, options)
  }

  /** rename, change the TTL, grow the disk, or resize */
  update(id: string, change: UpdateSandboxRequest, options: CallOptions = {}): Promise<Sandbox> {
    return this.transport.json("updateSandbox", { path: { id }, body: change }, options)
  }

  /** the id a name or prefix stands for */
  resolve(id: string, options: CallOptions = {}): Promise<ResolveResponse> {
    return this.transport.json("resolveSandbox", { path: { id } }, options)
  }

  setNetwork(id: string, change: NetworkUpdateRequest, options: CallOptions = {}): Promise<NetworkUpdateResponse> {
    return this.transport.json("setSandboxNetwork", { path: { id }, body: change }, options)
  }

  /** destroys a sandbox; false when it was already gone (a retry that finds it gone counts as this call's) */
  delete(id: string, options: CallOptions = {}): Promise<boolean> {
    return deleted(this.transport, "deleteSandbox", { id }, options)
  }

  /** polls until the sandbox runs (default for up to an hour); one that failed, was lost or destroyed is an error */
  async waitUntilRunning(sandbox: string | Sandbox, options: PollOptions<Sandbox> = {}): Promise<Sandbox> {
    const deadline = endOf(options, POLL_TIMEOUT_MS)
    const first = typeof sandbox === "string" ? await this.get(sandbox, { deadline, ...(options.signal ? { signal: options.signal } : {}) }) : sandbox
    return poll("getSandbox", first, (call) => this.get(first.id, call), (current) => {
      if (current.status === "failed" || current.status === "lost" || current.status === "destroyed") {
        throw new KyoraError({ code: "sandbox_ended", status: 0, message: `sandbox ${first.id} is ${current.status}`, operation: "getSandbox", class: "conflict", retryable: false })
      }
      return current.status === "running"
    }, { ...options, deadline })
  }
}

export class Snapshots {
  constructor(private readonly kyora: Kyora) {}

  private get transport(): Transport {
    return this.kyora.transport
  }

  /** Takes a snapshot of a sandbox and, unless `wait: false`, polls until it is ready. */
  async create(sandbox: string, request: CreateSnapshotRequest = {}, options: PollOptions<Snapshot> & CallOptions & { wait?: boolean } = {}): Promise<Snapshot> {
    const deadline = endOf(options, POLL_TIMEOUT_MS)
    const snapshot = await this.transport.json<Snapshot>("createSnapshot", { path: { id: sandbox }, body: request }, { ...options, timeoutMs: CREATE_TIMEOUT_MS, deadline })
    if (options.wait === false) return snapshot
    return poll("getSnapshot", snapshot, (call) => this.get(snapshot.id, call), (current) => {
      if (current.status === "failed") throw new KyoraError({ code: "snapshot_failed", status: 0, message: `snapshot ${current.id} failed: ${current.error ?? "no reason given"}`, operation: "getSnapshot" })
      if (current.status === "deleted") throw new KyoraError({ code: "not_found", status: 404, message: `snapshot ${current.id} was deleted`, operation: "getSnapshot" })
      return current.status === "ready"
    }, { ...options, deadline })
  }

  get(id: string, options: CallOptions = {}): Promise<Snapshot> {
    return this.transport.json("getSnapshot", { path: { id } }, options)
  }

  async list(options: ListOptions = {}): Promise<ListPage<Snapshot>> {
    const answer = await this.transport.json<SnapshotList>("listSnapshots", { query: { label: labelQuery(options.labels), limit: options.limit, cursor: options.cursor } }, options)
    return pageOf(answer.snapshots, answer.next_cursor)
  }

  iterate(options: ListOptions = {}): AsyncGenerator<Snapshot> {
    return follow("listSnapshots", (cursor) => this.list({ ...options, ...(cursor === undefined ? {} : { cursor }) }), options.cursor)
  }

  /** false when it was already gone (a retry that finds it gone counts as this call's) */
  delete(id: string, options: CallOptions = {}): Promise<boolean> {
    return deleted(this.transport, "deleteSnapshot", { id }, options)
  }

  /**
   * A new sandbox from a snapshot, polled until it runs (unless `wait: false`). One that fails or
   * runs out of time is destroyed, so nothing half restored is left behind. Under your own
   * `idempotencyKey` (or Idempotency-Key header) the same key answers the sandbox an earlier restore
   * made, which may be someone else's: it is destroyed only when kyora says this call's request made
   * it (`onReplayed` false), never when it is replayed or kyora doesn't say. The wait's KyoraError then
   * carries its `sandboxId` (an abort throws the signal's reason as it is; `onProgress` has seen the
   * sandbox by then).
   */
  async restore(snapshot: string, spec: Omit<CreateSandboxRequest, "fromSnapshot" | "image"> = {}, options: CreateOptions & PollOptions<Sandbox> & { wait?: boolean } = {}): Promise<Sandbox> {
    const deadline = endOf(options, POLL_TIMEOUT_MS)
    const { timeoutMs: _whole, ...create } = options
    const key = callerKey("createSandbox", options.idempotencyKey, options.headers)
    let replayed = null as boolean | null
    const onReplayed = (value: boolean | null) => {
      replayed = value
      options.onReplayed?.(value)
    }
    const sandbox = await this.kyora.sandboxes.create({ ...spec, fromSnapshot: snapshot }, { ...create, ...(key ? { idempotencyKey: key } : {}), deadline, onReplayed })
    if (options.wait === false) return sandbox
    try {
      return await this.kyora.sandboxes.waitUntilRunning(sandbox, { ...options, deadline })
    } catch (error) {
      if (key && replayed !== false) {
        if (error instanceof KyoraError) error.sandboxId = sandbox.id
        throw error
      }
      await this.kyora.sandboxes.delete(sandbox.id).catch(() => false)
      throw error
    }
  }
}

export class Files {
  constructor(private readonly transport: Transport) {}

  /** writes files into the sandbox, as one archive unpacked at `dest` */
  async upload(sandbox: string, files: readonly FileInput[] | Record<string, string | Uint8Array>, options: UploadOptions = {}): Promise<PushFilesResponse> {
    const list: FileInput[] = Array.isArray(files) ? [...files] : Object.entries(files).map(([path, data]) => ({ path, data }))
    return this.uploadTar(sandbox, packFiles(list), options)
  }

  /**
   * Unpacks a tar (or, with contentType application/zstd, a tar.zst) at `dest`. Up to 64 MiB it
   * goes up in one PUT, past that in parts; a stream is read part by part, never held whole.
   * `timeoutMs` and `deadline` bound the whole upload.
   */
  async uploadTar(sandbox: string, archive: Uint8Array | ReadableStream<Uint8Array>, options: UploadOptions & { contentType?: "application/x-tar" | "application/zstd" } = {}): Promise<PushFilesResponse> {
    const contentType = options.contentType ?? "application/x-tar"
    const deadline = endOf(options)
    const call: CallOptions = { deadline, timeoutMs: TRANSFER_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}), ...(options.retry !== undefined ? { retry: options.retry } : {}), ...(options.headers ? { headers: options.headers } : {}) }
    const source = archive instanceof Uint8Array ? bytesSource(archive) : streamSource(archive)
    // a stalled stream ends at the deadline or the abort, like a request does
    const within = <T>(work: Promise<T>) => bounded(work, deadline, options.signal, "uploadTar")
    let upload: CreateUploadResponse | null = null
    try {
      // a first part that is the whole archive goes up as it is
      const whole = await within(source.whole(SINGLE_UPLOAD_BYTES))
      if (whole) {
        return await this.transport.json<PushFilesResponse>("pushFiles", { path: { id: sandbox }, query: { dest: options.dest }, body: whole, contentType }, call)
      }
      const { status, body: opened } = await this.transport.jsonWithStatus<CreateUploadResponse>("createUpload", { path: { id: sandbox }, body: { ...(options.dest ? { dest: options.dest } : {}), contentType } }, call)
      if (typeof opened?.uploadId !== "string" || !opened.uploadId.trim()) {
        throw new KyoraError({ code: "bad_response", status, message: "createUpload: missing upload id", operation: "createUpload" })
      }
      upload = opened
      const size = Math.min(upload.partSize, upload.maxPartBytes)
      if (!Number.isInteger(size) || size < MIN_PART_BYTES || size > MAX_PART_BYTES) {
        throw new KyoraError({ code: "bad_response", status, message: `createUpload: kyora asked for ${size}-byte parts`, operation: "createUpload" })
      }
      const path = { id: sandbox, upload: upload.uploadId }
      const parts: Array<{ n: number; etag: string }> = []
      await sendParts(() => within(source.next(size)), async (part, n) => {
        const { status, body: answer } = await this.transport.jsonWithStatus<UploadPartResponse>("uploadPart", { path: { ...path, n }, body: part }, call)
        if (answer?.n !== n || typeof answer.etag !== "string" || !answer.etag.trim()) {
          throw new KyoraError({ code: "bad_response", status, message: "uploadPart: invalid part receipt", operation: "uploadPart" })
        }
        parts.push({ n, etag: answer.etag })
      })
      return await this.transport.json<PushFilesResponse>("completeUpload", { path, body: { parts } }, call)
    } catch (error) {
      source.cancel()
      if (upload) {
        // best effort, bounded on its own; the caller hears back by its deadline, at once after an abort
        const abort = this.transport.json("abortUpload", { path: { id: sandbox, upload: upload.uploadId } }, { retry: false, timeoutMs: ABORT_UPLOAD_TIMEOUT_MS }).catch(() => undefined)
        await settleWithin(abort, options.signal?.aborted ? 0 : deadline - Date.now())
      }
      throw error
    }
  }

  /** the tar of `paths` as it streams in */
  async downloadTar(sandbox: string, paths: readonly string[], options: CallOptions = {}): Promise<ReadableStream<Uint8Array>> {
    return this.transport.stream("pullFiles", { path: { id: sandbox }, query: { path: paths } }, options)
  }

  /** the entries of `paths`, read whole into memory; for large trees, use downloadTar */
  async download(sandbox: string, paths: readonly string[], options: CallOptions = {}): Promise<TarEntry[]> {
    // read inside the call, so a download that breaks off is fetched again
    return this.transport.read("pullFiles", { path: { id: sandbox }, query: { path: paths } }, options, async (response) => {
      const archive = new Uint8Array(await response.arrayBuffer())
      try {
        return unpack(archive)
      } catch (error) {
        throw new KyoraError({ code: "bad_response", status: response.status, message: `pullFiles: ${error instanceof Error ? error.message : String(error)}`, operation: "pullFiles", retryable: true, cause: error })
      }
    })
  }

  /** one file's bytes */
  async read(sandbox: string, path: string, options: CallOptions = {}): Promise<Uint8Array> {
    const file = (await this.download(sandbox, [path], options)).find((entry) => entry.type === "file")
    if (!file) throw new KyoraError({ code: "not_found", status: 404, message: `pullFiles: ${path} is not a file`, operation: "pullFiles" })
    return file.data
  }
}

export class Ports {
  constructor(private readonly transport: Transport) {}

  /** a URL for a port of the sandbox; `public` needs no login */
  expose(sandbox: string, port: number, options: Omit<ExposePortRequest, "port"> & CallOptions = {}): Promise<Port> {
    const { name, public: open, trusted, ...call } = options
    const body: ExposePortRequest = { port, ...(name !== undefined ? { name } : {}), ...(open !== undefined ? { public: open } : {}), ...(trusted !== undefined ? { trusted } : {}) }
    return this.transport.json("exposePort", { path: { id: sandbox }, body }, call)
  }

  async list(sandbox: string, options: CallOptions = {}): Promise<Port[]> {
    return (await this.transport.json<PortList>("listSandboxPorts", { path: { id: sandbox } }, options)).ports
  }

  /** every name the account holds, with the sandbox it points at */
  async held(options: CallOptions = {}): Promise<PortWithSandbox[]> {
    return (await this.transport.json<HeldPortList>("listPorts", {}, options)).ports
  }

  async unexpose(sandbox: string, label: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("unexposePort", { path: { id: sandbox, label } }, options)
  }

  /** gives a held name up */
  async release(label: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("deletePort", { path: { label } }, options)
  }

  /** a one-time login URL for a private port */
  login(sandbox: string, label: string, options: CallOptions = {}): Promise<LoginResponse> {
    return this.transport.json("createPortLogin", { path: { id: sandbox, label } }, options)
  }
}

export interface ObjectListOptions extends CallOptions {
  /** only keys that start with it */
  prefix?: string
  /** the most objects a page holds */
  limit?: number
  /** the nextCursor of the previous page */
  cursor?: string
}

/** an object's headers, as a HEAD answers them */
export interface ObjectInfo {
  size: number
  etag: string | null
  contentType: string | null
  lastModified: string | null
}

export interface PutObjectOptions extends CallOptions {
  /** stored with the object and answered on reads */
  contentType?: string
}

/** an object storage bucket's objects, CORS, keys and audit trail */
export class Storage {
  readonly buckets: Buckets
  readonly objects: Objects
  readonly keys: StorageKeys

  constructor(private readonly kyora: Kyora) {
    this.buckets = new Buckets(kyora)
    this.objects = new Objects(kyora.transport)
    this.keys = new StorageKeys(kyora.transport)
  }

  private get transport(): Transport {
    return this.kyora.transport
  }

  /** the account's storage events, newest first */
  async audit(options: { limit?: number } & CallOptions = {}): Promise<StorageAudit["events"]> {
    const { limit, ...call } = options
    return (await this.transport.json<StorageAudit>("getStorageAudit", { query: { limit } }, call)).events
  }
}

export class Buckets {
  constructor(private readonly kyora: Kyora) {}

  private get transport(): Transport {
    return this.kyora.transport
  }

  async list(options: CallOptions = {}): Promise<Bucket[]> {
    return (await this.transport.json<BucketList>("listBuckets", {}, options)).buckets
  }

  /** a bucket in `region`, else the client's region, else where kyora picks */
  create(name: string, options: Omit<CreateBucketRequest, "name"> & CallOptions = {}): Promise<Bucket> {
    const { region = this.kyora.region, ...call } = options
    return this.transport.json("createBucket", { body: { name, ...(region !== undefined ? { region } : {}) } }, call)
  }

  get(name: string, options: CallOptions = {}): Promise<Bucket> {
    return this.transport.json("getBucket", { path: { name } }, options)
  }

  /**
   * Deletes a bucket. Without `force` one that holds objects is a `bucket_not_empty` error; with it
   * its objects go first, a call at a time until kyora answers it deleted. `objectsDeleted` sums what each
   * answer reports, so a call retried after its answer was lost leaves that batch uncounted: take it as a
   * lower bound. `timeoutMs` and `deadline` bound the whole delete.
   */
  async delete(name: string, options: { force?: boolean } & CallOptions = {}): Promise<DeleteBucketResponse> {
    const { force = false, ...rest } = options
    if (typeof force !== "boolean") throw new KyoraTypeError("deleteBucket: force must be a boolean")
    const call = { ...rest, deadline: endOf(rest, this.transport.config.timeoutMs) }
    let objectsDeleted = 0
    for (;;) {
      const { status, body: answer } = await this.transport.jsonWithStatus<DeleteBucketResponse | DeleteBucketProgress>("deleteBucket", { path: { name }, query: { force: force ? "true" : undefined } }, call)
      if (!answer || typeof answer.done !== "boolean" || answer.deleted !== answer.done || status !== (answer.done ? 200 : 202) || !Number.isSafeInteger(answer.objectsDeleted) || answer.objectsDeleted < 0 || (!force && !answer.done)) {
        throw new KyoraError({ code: "bad_response", status, message: "deleteBucket: invalid deletion progress", operation: "deleteBucket" })
      }
      objectsDeleted += answer.objectsDeleted
      if (answer.done) return { ...answer, objectsDeleted }
    }
  }

  cors(name: string, options: CallOptions = {}): Promise<BucketCors> {
    return this.transport.json("getBucketCors", { path: { name } }, options)
  }

  /** the origins browsers may reach the bucket's objects from */
  setCors(name: string, origins: string[], options: CallOptions = {}): Promise<BucketCors> {
    return this.transport.json("setBucketCors", { path: { name }, body: { origins } }, options)
  }

  clearCors(name: string, options: CallOptions = {}): Promise<BucketCors> {
    return this.transport.json("deleteBucketCors", { path: { name } }, options)
  }
}

export class Objects {
  constructor(private readonly transport: Transport) {}

  /** one page of the bucket's objects; `prefixes` as kyora answers them */
  async list(bucket: string, options: ObjectListOptions = {}): Promise<ListPage<ObjectList["objects"][number]> & { prefixes: string[] }> {
    const { prefix, cursor, limit, ...call } = options
    const answer = await this.transport.json<ObjectList>("listObjects", { path: { name: bucket }, query: { prefix, cursor, limit } }, call)
    return { ...pageOf(answer.objects, answer.cursor ?? undefined), prefixes: answer.prefixes ?? [] }
  }

  /** every object under `prefix`, page after page */
  iterate(bucket: string, options: Omit<ObjectListOptions, "cursor"> = {}): AsyncGenerator<ObjectList["objects"][number]> {
    return follow("listObjects", (cursor) => this.list(bucket, { ...options, ...(cursor ? { cursor } : {}) }), undefined)
  }

  /** the object's bytes, read whole into memory; for large objects, use getStream */
  get(bucket: string, key: string, options: CallOptions = {}): Promise<Uint8Array> {
    return this.transport.read("getObject", { path: { name: bucket, objectKey: key } }, options, async (response) => new Uint8Array(await response.arrayBuffer()))
  }

  /** the object as it streams in */
  async getStream(bucket: string, key: string, options: CallOptions = {}): Promise<ReadableStream<Uint8Array>> {
    return this.transport.stream("getObject", { path: { name: bucket, objectKey: key } }, options)
  }

  /** the object's size, etag, type and last change; a missing object is a not_found error */
  head(bucket: string, key: string, options: CallOptions = {}): Promise<ObjectInfo> {
    return this.transport.read("headObject", { path: { name: bucket, objectKey: key }, accept: [404] }, options, async ({ status, headers }) => {
      if (status === 404) throw new KyoraError({ code: "not_found", status, message: `headObject: ${bucket}/${key} does not exist`, operation: "headObject" })
      const length = headers.get("content-length") ?? "0"
      if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) {
        throw new KyoraError({ code: "bad_response", status, message: "headObject: invalid content length", operation: "headObject" })
      }
      return { size: Number(length), etag: headers.get("etag"), contentType: headers.get("content-type"), lastModified: headers.get("last-modified") }
    })
  }

  /**
   * Stores `data` at `key`. Up to 64 MiB it goes up in one PUT, past that in parts (a failed one
   * aborts the upload); a stream is read part by part, never held whole. `timeoutMs` and
   * `deadline` bound the whole upload.
   */
  async put(bucket: string, key: string, data: Uint8Array | string | ReadableStream<Uint8Array>, options: PutObjectOptions = {}): Promise<PutObjectResponse> {
    const { contentType, ...rest } = options
    const deadline = endOf(rest)
    const call: CallOptions = { deadline, timeoutMs: TRANSFER_TIMEOUT_MS, ...(rest.signal ? { signal: rest.signal } : {}), ...(rest.retry !== undefined ? { retry: rest.retry } : {}), ...(rest.headers ? { headers: rest.headers } : {}) }
    const path = { name: bucket, objectKey: key }
    const source = typeof data === "string" ? bytesSource(new TextEncoder().encode(data)) : data instanceof Uint8Array ? bytesSource(data) : streamSource(data)
    const within = <T>(work: Promise<T>) => bounded(work, deadline, rest.signal, "putObject")
    let upload: MultipartStartResponse | null = null
    try {
      const whole = await within(source.whole(SINGLE_UPLOAD_BYTES))
      if (whole) {
        return await this.transport.json<PutObjectResponse>("putObject", { path, body: whole, contentType: contentType ?? "application/octet-stream" }, call)
      }
      const { status, body: opened } = await this.transport.jsonWithStatus<MultipartStartResponse>("multipartObject", { path, query: { uploads: "" } }, { ...call, headers: { ...call.headers, ...(contentType ? { "content-type": contentType } : {}) } })
      if (!opened || typeof opened.uploadId !== "string" || !opened.uploadId.trim()) {
        throw new KyoraError({ code: "bad_response", status, message: "multipartObject: missing upload id", operation: "multipartObject" })
      }
      upload = opened
      if (!Number.isSafeInteger(upload.maxParts) || upload.maxParts < 1 || !Number.isSafeInteger(upload.maxPartBytes)) {
        throw new KyoraError({ code: "bad_response", status, message: "multipartObject: invalid upload limits", operation: "multipartObject" })
      }
      const size = Math.min(SINGLE_UPLOAD_BYTES, upload.maxPartBytes)
      if (!Number.isInteger(size) || size < MIN_PART_BYTES || size > MAX_PART_BYTES) {
        throw new KyoraError({ code: "bad_response", status, message: `multipartObject: kyora allows ${size}-byte parts`, operation: "multipartObject" })
      }
      const { uploadId, maxParts } = upload
      const parts: Array<{ partNumber: number; etag: string }> = []
      await sendParts(() => within(source.next(size)), async (part, partNumber) => {
        if (partNumber > maxParts) throw new KyoraError({ code: "invalid_request", status: 0, message: `putObject: more than ${maxParts} parts of ${size} bytes`, operation: "putObject", class: "invalid", retryable: false })
        const { status, body: answer } = await this.transport.jsonWithStatus<PutPartResponse>("putObject", { path, query: { uploadId, partNumber }, body: part, contentType: "application/octet-stream" }, call)
        if (answer?.partNumber !== partNumber || typeof answer.etag !== "string" || !answer.etag.trim()) {
          throw new KyoraError({ code: "bad_response", status, message: "putObject: invalid part receipt", operation: "putObject" })
        }
        parts.push({ partNumber, etag: answer.etag })
      })
      return await this.transport.json<PutObjectResponse>("multipartObject", { path, query: { uploadId }, body: { parts } }, call)
    } catch (error) {
      source.cancel()
      if (upload) {
        const abort = this.transport.json("deleteObject", { path, query: { uploadId: upload.uploadId } }, { ...(call.headers ? { headers: call.headers } : {}), retry: false, timeoutMs: ABORT_UPLOAD_TIMEOUT_MS }).catch(() => undefined)
        await settleWithin(abort, rest.signal?.aborted ? 0 : deadline - Date.now())
      }
      throw error
    }
  }

  /** deletes an object; one that is not there is no error */
  async delete(bucket: string, key: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("deleteObject", { path: { name: bucket, objectKey: key } }, options)
  }

  /** a URL that GETs or PUTs one object without a token, until it expires */
  presign(bucket: string, request: PresignRequest, options: CallOptions = {}): Promise<PresignResponse> {
    return this.transport.json("presignObject", { path: { name: bucket }, body: request }, options)
  }
}

export class StorageKeys {
  constructor(private readonly transport: Transport) {}

  async list(options: CallOptions = {}): Promise<StorageKey[]> {
    return (await this.transport.json<StorageKeyList>("listStorageKeys", {}, options)).keys
  }

  /** an S3 key for a bucket (or a prefix of it); its secret is in the answer only */
  create(request: CreateStorageKeyRequest, options: CallOptions = {}): Promise<CreateStorageKeyResponse> {
    return this.transport.json("createStorageKey", { body: request }, options)
  }

  revoke(id: string, options: CallOptions = {}): Promise<RevokeStorageKeyResponse> {
    return this.transport.json("deleteStorageKey", { path: { id } }, options)
  }
}

/** what a custom domain serves: one of your public URL names, or one of your public pages */
export type DomainTarget = { label: string; page?: never } | { page: string; label?: never }

export interface DomainOptions extends CallOptions {
  /** how the certificate is validated: over HTTP once the CNAME is in place (kyora's default), or by a TXT record */
  dcv?: "http" | "txt"
}

export class Domains {
  constructor(private readonly transport: Transport) {}

  /** serves `target` on a hostname of yours; the answer lists the DNS records to add. The same hostname again answers it, pointed at `target` */
  async create(hostname: string, target: DomainTarget, options: DomainOptions = {}): Promise<Domain> {
    const { dcv, ...call } = options
    const { label, page } = target
    if ((label === undefined) === (page === undefined)) throw new KyoraTypeError("createDomain: give exactly one of label and page")
    const body = { hostname, ...(label !== undefined ? { label } : {}), ...(page !== undefined ? { page } : {}), ...(dcv !== undefined ? { dcv } : {}) }
    return this.transport.json("createDomain", { body }, call)
  }

  async list(options: CallOptions = {}): Promise<Domain[]> {
    return (await this.transport.json<DomainList>("listDomains", {}, options)).domains
  }

  /** its status, and the DNS records still missing */
  get(hostname: string, options: CallOptions = {}): Promise<Domain> {
    return this.transport.json("getDomain", { path: { hostname } }, options)
  }

  /** removes a domain and its certificate; false when it was already gone (a retry that finds it gone counts as this call's) */
  delete(hostname: string, options: CallOptions = {}): Promise<boolean> {
    return deleted(this.transport, "deleteDomain", { hostname }, options)
  }
}

export class Pages {
  constructor(private readonly transport: Transport) {}

  /**
   * Serves a bucket prefix as a static site. Publishing a name you hold repoints it to the new prefix at
   * once; without a name, kyora picks one (from `hint`, if given).
   */
  publish(request: PublishPageRequest, options: CallOptions = {}): Promise<Page> {
    return this.transport.json("publishPage", { body: request }, options)
  }

  async list(options: CallOptions = {}): Promise<Page[]> {
    return (await this.transport.json<PageList>("listPages", {}, options)).pages
  }

  get(name: string, options: CallOptions = {}): Promise<Page> {
    return this.transport.json("getPage", { path: { name } }, options)
  }

  /** gives the name up; false when it was already gone (a retry that finds it gone counts as this call's) */
  delete(name: string, options: CallOptions = {}): Promise<boolean> {
    return deleted(this.transport, "deletePage", { name }, options)
  }

  /** a one-time login URL for a private page */
  login(name: string, options: CallOptions = {}): Promise<LoginResponse> {
    return this.transport.json("createPageLogin", { path: { name } }, options)
  }
}

export interface TokenScope {
  /** an organization's tokens instead of your own */
  org?: string
}

function organization(scope: TokenScope): string | undefined {
  if (scope.org === "") throw new KyoraTypeError("tokens: org must not be empty")
  return scope.org
}

export class Tokens {
  constructor(private readonly transport: Transport) {}

  async list(options: TokenScope & CallOptions = {}): Promise<Token[]> {
    const org = organization(options)
    const answer = org ? await this.transport.json<TokenList>("listOrgTokens", { path: { org } }, options) : await this.transport.json<TokenList>("listTokens", {}, options)
    return answer.tokens
  }

  /** a new token; its secret is in the answer only */
  async create(request: CreateTokenRequest, options: TokenScope & CallOptions = {}): Promise<CreateTokenResponse> {
    const org = organization(options)
    return org ? this.transport.json("createOrgToken", { path: { org }, body: request }, options) : this.transport.json("createToken", { body: request }, options)
  }

  /** revokes a token */
  async delete(id: string, options: TokenScope & CallOptions = {}): Promise<void> {
    const org = organization(options)
    if (org) await this.transport.json("deleteOrgToken", { path: { org, id } }, options)
    else await this.transport.json("deleteToken", { path: { id } }, options)
  }
}

/** The account's secrets, by id (sec_...) or name; never their values */
export class Secrets {
  constructor(private readonly transport: Transport) {}

  async list(options: CallOptions = {}): Promise<Secret[]> {
    return (await this.transport.json<SecretList>("listSecrets", {}, options)).secrets
  }

  get(id: string, options: CallOptions = {}): Promise<Secret> {
    return this.transport.json("getSecret", { path: { id } }, options)
  }

  create(request: CreateSecretRequest, options: CallOptions = {}): Promise<Secret> {
    return this.transport.json("createSecret", { body: request }, options)
  }

  /** a new value, and optionally new hosts or sandbox */
  rotate(id: string, request: RotateSecretRequest, options: CallOptions = {}): Promise<Secret> {
    return this.transport.json("rotateSecret", { path: { id }, body: request }, options)
  }

  /** deletes a secret with its bindings and deliveries */
  async delete(id: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("deleteSecret", { path: { id } }, options)
  }

  /** code in a sandbox created with proxySecrets sends its request to the egress broker at $KYORA_EGRESS_URL/<binding id>/<path>, which adds the secret and passes it on to the binding's host; a request straight to the host gets nothing added */
  createBinding(id: string, request: CreateSecretBindingRequest, options: CallOptions = {}): Promise<SecretBinding> {
    return this.transport.json("createSecretBinding", { path: { id }, body: request }, options)
  }

  updateBinding(id: string, binding: string, change: UpdateSecretGrantRequest, options: CallOptions = {}): Promise<SecretBinding> {
    return this.transport.json("updateSecretBinding", { path: { id, binding }, body: change }, options)
  }

  async deleteBinding(id: string, binding: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("deleteSecretBinding", { path: { id, binding } }, options)
  }

  /** sandboxes in the delivery's scope receive the value as an env variable or a file */
  createDelivery(id: string, request: CreateSecretDeliveryRequest, options: CallOptions = {}): Promise<SecretDelivery> {
    return this.transport.json("createSecretDelivery", { path: { id }, body: request }, options)
  }

  updateDelivery(id: string, delivery: string, change: UpdateSecretGrantRequest, options: CallOptions = {}): Promise<SecretDelivery> {
    return this.transport.json("updateSecretDelivery", { path: { id, delivery }, body: change }, options)
  }

  async deleteDelivery(id: string, delivery: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("deleteSecretDelivery", { path: { id, delivery } }, options)
  }
}

/**
 * The account's private networks: a sandbox joins one at create (`privateNetwork`, or `privateNetworks` for several)
 * and reaches its other members on their private addresses. Private networks are enabled per account; until then
 * these calls fail with `privnet_not_enabled`.
 */
export class Networks {
  constructor(private readonly transport: Transport) {}

  async list(options: CallOptions = {}): Promise<Network[]> {
    return (await this.transport.json<NetworkList>("listNetworks", {}, options)).networks
  }

  create(request: CreateNetworkRequest, options: CallOptions = {}): Promise<Network> {
    return this.transport.json("createNetwork", { body: request }, options)
  }

  get(id: string, options: CallOptions = {}): Promise<Network> {
    return this.transport.json("getNetwork", { path: { id } }, options)
  }

  /** a network with members is refused (`network_has_members`): delete them first */
  async delete(id: string, options: CallOptions = {}): Promise<void> {
    await this.transport.json("deleteNetwork", { path: { id } }, options)
  }
}
