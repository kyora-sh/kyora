import { DEFAULT_TIMEOUTS, Kyora, KyoraError, KyoraTypeError, KyoraRangeError, ExecDetachedError, type KyoraOptions } from "@kyora-sh/sdk"

const parameters: Record<string, string[]> = {
  health: [], regions: [], me: [], usage: ["month"], setDefaultRegion: ["region"], call: ["operation", "input"],
  "sandboxes.create": ["spec"],
  "sandboxes.ticket": ["ticket", "wait"],
  "sandboxes.cancelTicket": ["ticket"],
  "sandboxes.get": ["id"],
  "sandboxes.list": [],
  "sandboxes.iterate": [],
  "sandboxes.stats": [],
  "sandboxes.update": ["id", "change"],
  "sandboxes.resolve": ["id"],
  "sandboxes.setNetwork": ["id", "change"],
  "sandboxes.delete": ["id"],
  "sandboxes.waitUntilRunning": ["sandbox"],
  "snapshots.create": ["sandbox", "request"],
  "snapshots.get": ["id"],
  "snapshots.list": [],
  "snapshots.iterate": [],
  "snapshots.delete": ["id"],
  "snapshots.restore": ["snapshot", "spec"],
  "exec.run": ["sandbox", "request"],
  "exec.attach": ["sandbox", "execId"],
  "exec.cancel": ["sandbox", "execId"],
  "files.upload": ["sandbox", "files"],
  "files.uploadTar": ["sandbox", "archive"],
  "files.downloadTar": ["sandbox", "paths"],
  "files.download": ["sandbox", "paths"],
  "files.read": ["sandbox", "path"],
  "ports.expose": ["sandbox", "port"],
  "ports.list": ["sandbox"],
  "ports.held": [],
  "ports.unexpose": ["sandbox", "label"],
  "ports.release": ["label"],
  "ports.login": ["sandbox", "label"],
  "storage.audit": [],
  "storage.buckets.list": [],
  "storage.buckets.create": ["name"],
  "storage.buckets.get": ["name"],
  "storage.buckets.delete": ["name"],
  "storage.buckets.cors": ["name"],
  "storage.buckets.setCors": ["name", "origins"],
  "storage.buckets.clearCors": ["name"],
  "storage.objects.list": ["bucket"],
  "storage.objects.iterate": ["bucket"],
  "storage.objects.get": ["bucket", "key"],
  "storage.objects.getStream": ["bucket", "key"],
  "storage.objects.head": ["bucket", "key"],
  "storage.objects.put": ["bucket", "key", "data"],
  "storage.objects.delete": ["bucket", "key"],
  "storage.objects.presign": ["bucket", "request"],
  "storage.keys.list": [],
  "storage.keys.create": ["request"],
  "storage.keys.revoke": ["id"],
  "domains.create": ["hostname", "target"],
  "domains.list": [],
  "domains.get": ["hostname"],
  "domains.delete": ["hostname"],
  "pages.publish": ["request"],
  "pages.list": [],
  "pages.get": ["name"],
  "pages.delete": ["name"],
  "pages.login": ["name"],
  "tokens.list": [],
  "tokens.create": ["request"],
  "tokens.delete": ["id"],
  "networks.list": [],
  "networks.create": ["request"],
  "networks.get": ["id"],
  "networks.delete": ["id"],
  "secrets.list": [],
  "secrets.get": ["id"],
  "secrets.create": ["request"],
  "secrets.rotate": ["id", "request"],
  "secrets.delete": ["id"],
  "secrets.createBinding": ["id", "request"],
  "secrets.updateBinding": ["id", "binding", "change"],
  "secrets.deleteBinding": ["id", "binding"],
  "secrets.createDelivery": ["id", "request"],
  "secrets.updateDelivery": ["id", "delivery", "change"],
  "secrets.deleteDelivery": ["id", "delivery"],
}

function lookup(client: Kyora, method: string) {
  const path = method.split(".")
  const name = path.pop()!
  const owner = path.reduce<object>((obj, part) => Reflect.get(obj, part), client)
  const fn = Reflect.get(owner, name)
  return typeof fn === "function" ? fn.bind(owner) : undefined
}

function describe() {
  const client = new Kyora({ token: "describe" })
  const { baseUrl, timeoutMs, retry } = client.transport.config
  return { methods: Object.keys(parameters).filter((name) => lookup(client, name)), defaults: { baseUrl, timeoutMs, retry, timeouts: DEFAULT_TIMEOUTS } }
}

function bytes(value: unknown) {
  if (typeof value !== "object" || !value) return value
  if ("fill" in value && "size" in value) return new Uint8Array(Number(value.size)).fill(Number(value.fill))
  if ("base64" in value) return Uint8Array.fromBase64(String(value.base64))
  if ("chunks" in value && Array.isArray(value.chunks)) {
    const chunks = value.chunks
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(Uint8Array.fromBase64(chunk))
        controller.close()
      },
    })
  }
  return value
}

function decode(method: string, args: Record<string, unknown>) {
  if (method === "files.uploadTar") args.archive = bytes(args.archive)
  if (method === "storage.objects.put") args.data = bytes(args.data)
  if (method === "call") {
    const input = args.input as Record<string, unknown>
    if ("body" in input) input.body = bytes(input.body)
  }
  if (method === "files.upload") {
    if (Array.isArray(args.files)) {
      for (const file of args.files) file.data = bytes(file.data)
    } else {
      const files = args.files as Record<string, unknown>
      for (const name of Object.keys(files)) files[name] = bytes(files[name])
    }
  }
}

async function collect(value: unknown) {
  if (value instanceof Response) return { status: value.status, body: await value.bytes() }
  if (value instanceof ReadableStream) return new Response(value).bytes()
  if (value && typeof value === "object" && Symbol.asyncIterator in value) {
    const items = []
    for await (const item of value as AsyncIterable<unknown>) items.push(item)
    return items
  }
  return value ?? null
}

function failure(error: unknown, signal: AbortSignal) {
  if (error instanceof KyoraError) {
    const { code, status, retryable, retryAfterMs, operation, message, sandboxId } = error
    const detached = error instanceof ExecDetachedError ? { execId: error.execId, key: error.key, offsets: error.offsets } : {}
    return { code, class: error.class, status, retryable, retryAfterMs: retryAfterMs ?? null, operation: operation ?? null, message, sandboxId, ...detached }
  }
  const cancelled = signal.aborted && error === signal.reason
  if (!cancelled && !(error instanceof KyoraTypeError || error instanceof KyoraRangeError)) throw error
  return {
    code: cancelled ? "cancelled" : "caller_error", class: "invalid", status: 0,
    retryable: false, retryAfterMs: null, operation: null, message: String(error),
  }
}

/** how the runtime prints a value */
type Inspect = (value: unknown) => string

interface Call {
  client: KyoraOptions
  method: string
  args: Record<string, unknown>
  options: { deadlineMs?: number; cancelAfterMs?: number }
  inspect?: boolean
  failOutput?: boolean
  outputDelayMs?: number
}

async function call(input: Call, inspect: Inspect) {
  const { method, args } = input
  const { cancelAfterMs, deadlineMs, ...rest } = input.options
  const events: unknown[] = []
  const controller = new AbortController()
  const callbackError = new Error("output callback failed")
  const options = {
    ...rest,
    signal: controller.signal,
    ...(deadlineMs === undefined ? {} : { deadline: Date.now() + deadlineMs }),
    onQueued: (value: unknown) => { events.push({ type: "queued", value }) },
    onProgress: (value: unknown) => { events.push({ type: "progress", value }) },
    onReplayed: (value: unknown) => { events.push({ type: "replayed", value }) },
    onOutput: (type: string, data: Uint8Array) => {
      events.push({ type, data })
      if (input.failOutput) throw callbackError
      if (input.outputDelayMs) return new Promise<void>((resolve) => setTimeout(resolve, input.outputDelayMs))
    },
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let inspection: string | undefined
  try {
    const client = new Kyora(input.client)
    if (input.inspect) inspection = inspect(client) + JSON.stringify(client)
    const invoke = lookup(client, method)
    if (!invoke || !parameters[method]) throw new Error(`unknown method ${method}`)
    decode(method, args)
    if (cancelAfterMs === 0) controller.abort()
    else if (cancelAfterMs !== undefined) timer = setTimeout(() => controller.abort(), cancelAfterMs)
    const result = await collect(await invoke(...parameters[method].map((name) => args[name]), options))
    return { result, events, inspection }
  } catch (error) {
    if (error === callbackError) {
      return { error: { code: "callback_error", class: "invalid", status: 0, retryable: false, retryAfterMs: null, operation: null, message: callbackError.message }, events }
    }
    return { error: failure(error, controller.signal), events, inspection }
  } finally {
    clearTimeout(timer)
  }
}

/** the reply to one line of the protocol, except shutdown */
export async function answer(line: string, inspect: Inspect): Promise<string> {
  const input = JSON.parse(line)
  const reply = input.op === "describe" ? describe() : await call(input, inspect)
  return JSON.stringify(reply, (_, value) => value instanceof Uint8Array ? { base64: value.toBase64() } : value)
}
