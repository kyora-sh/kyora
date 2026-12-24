/** the calls the tests make, through the public classes */
export function pure({ Kyora }, baseUrl, config = {}) {
  const kyora = new Kyora({ baseUrl, token: "a-token-for-tests", ...config })
  return {
    request: (options = {}) => kyora.transport.jsonWithStatus("getHealth", {}, options),
    create: (spec, options) => kyora.sandboxes.create(spec, options),
    exec: (request, options) => kyora.exec.run("sb", request, options),
    attach: (id, options) => kyora.exec.attach("sb", id, options),
    open: (options) => kyora.files.downloadTar("sb", ["a"], options),
    upload: (archive, options) => kyora.files.uploadTar("sb", archive, options),
    head: (options) => kyora.storage.objects.head("b", "k", options),
  }
}

const json = (value) => (value === undefined || value === "" ? undefined : JSON.parse(value))

/** the same calls through the addon */
export function native({ Engine, addon }, baseUrl, config = {}) {
  const engine = new Engine(addon, { baseUrl, token: "a-token-for-tests", userAgent: "tests", timeoutMs: 30_000, builtInRoots: true, shared: true, ...config })
  const bounds = ({ timeoutMs, deadline, retry, headers }) => ({ timeoutMs, endsInMs: deadline === undefined ? undefined : deadline - Date.now(), retry, headers })
  return {
    async request(options = {}) {
      const [, status, body] = await engine.call("request", { operation: "getHealth", path: {}, query: {}, ...bounds(options) }, { signal: options.signal, text: true })
      return { status, body: json(body) }
    },
    async head(options = {}) {
      const [, , , heads] = await engine.call("request", { operation: "headObject", path: { name: "b", objectKey: "k" }, query: {}, ...bounds(options) }, { signal: options.signal, heads: true })
      const headers = new Headers(JSON.parse(heads))
      return { size: Number(headers.get("content-length")), etag: headers.get("etag"), contentType: headers.get("content-type"), lastModified: headers.get("last-modified") }
    },
    async create(spec, options = {}) {
      const report = ({ type, replayed, body }) => (type === "replayed" ? options.onReplayed?.(replayed ?? null) : type === "queued" ? options.onQueued?.(JSON.parse(body)) : undefined)
      const args = { body: spec, seconds: spec.wait, idempotencyKey: options.idempotencyKey, report: true, ...bounds(options) }
      const [, body] = await engine.call("create", args, { signal: options.signal, callbacks: { report }, text: true })
      return json(body)
    },
    exec(request, options) {
      const key = request.key ?? `sdk-${crypto.randomUUID()}`
      return this.drive({ run: { body: { ...request, resumable: true, key }, key, stdin: 0 } }, options)
    },
    attach(id, options) {
      return this.drive({ attach: id }, options)
    },
    async drive(command, options = {}) {
      const { signal, onOutput, maxOutputBytes, reattachWindowMs, idleMs, cancelOnAbort } = options
      const callbacks = onOutput && { output: (stderr, chunk) => onOutput(stderr ? "stderr" : "stdout", chunk) }
      // as in the public class: only the client's own retries, and no headers
      const { timeoutMs, endsInMs } = bounds(options)
      const args = { sandbox: "sb", ...command, output: onOutput && "handed", maxOutputBytes, reattachWindowMs, idleMs, cancelOnAbort, timeoutMs, endsInMs }
      const [, exit, stdout, stderr] = await engine.call("exec", args, { signal, callbacks })
      const { exit: { code, signal: ended, timedOut, durationMs }, truncated, execId, key: ran } = JSON.parse(exit)
      return { exitCode: code, signal: ended, timedOut: timedOut === true, durationMs, stdout, stderr, truncated, execId, key: ran }
    },
    open: (options = {}) => engine.open({ operation: "pullFiles", path: { id: "sb" }, query: { path: ["a"] }, ...bounds(options) }, { signal: options.signal }, (problem) => ({ problem })),
    async upload(archive, options = {}) {
      const given = archive instanceof Uint8Array ? { given: archive } : { callbacks: { source: archive.getReader() } }
      const answer = engine.call("upload", { sandbox: "sb", ...bounds(options) }, { signal: options.signal, text: true, ...given })
      const [, body] = await answer.catch((error) => {
        if (error.problem?.code === "timeout" && error.problem.reason?.kind === "source") error.problem.operation = "uploadTar"
        throw error
      })
      return json(body)
    },
  }
}
