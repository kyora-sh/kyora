import { Failure, type Problem } from "./engine.js"
import { KyoraError, refusal, type KyoraErrorInit } from "./errors.js"
import { ExecDetachedError, type ByteOffsets } from "./exec.js"
import { ErrorBodyTimeout, timeoutError } from "./http.js"

interface Reason {
  kind: string
  detail?: string
  name?: string
  message?: string | null
  cut?: boolean
  size?: number
  max?: number
  windowMs?: number
  break?: Break
  reason?: Reason | null
}

interface Break {
  kind: string
  idleMs?: number
  why?: string | null
  detail?: string
  operation?: string | null
  message?: string
  reason?: Reason | null
}

const decoder = new TextDecoder()

/** why there was no whole answer, as an error of its own */
const cause = (detail: string | undefined) => new Error(detail)

/** the copy that a timeout keeps of what ended its request */
function expiry(operation: string): Error {
  const { message, name } = timeoutError(operation)
  return Object.assign(new Error(message), { name })
}

/** a reason in the words of this package, and what caused it; nothing where the crate's own words stay */
function words(reason: Reason, operation: string, baseUrl: string): [string, unknown?] | undefined {
  switch (reason.kind) {
    case "unreachable":
      return [`can't reach ${baseUrl} (${reason.detail})`, cause(reason.detail)]
    case "brokeOff":
      return [`the answer broke off (${reason.detail})`, cause(reason.detail)]
    case "refusalTimeout":
      return ["error body timed out", expiry(operation)]
    case "redirect":
      return ["unexpected redirect, check baseUrl"]
    case "missing":
      return [`${reason.name} is required`]
    case "dots":
      return [`${reason.name} may not have "." or ".." segments`]
    case "unreadable":
      return ["the answer is not JSON", new SyntaxError("the answer is not JSON")]
    case "encoded":
      return [`the answer has the encoding "${reason.name}", which can't be read here`]
    case "unexpected":
      return ["expected a sandbox or queue ticket"]
    case "archive": {
      const why = reason.cut ? "the archive is truncated" : "not a tar archive (bad header checksum)"
      return [why, cause(why)]
    }
    case "noUploadId":
      return ["missing upload id"]
    case "partCount":
      return ["invalid upload limits"]
    case "partSize":
      return [`kyora ${operation === "createUpload" ? "asked for" : "allows"} ${reason.size}-byte parts`]
    case "tooManyParts":
      return [`more than ${reason.max} parts of ${reason.size} bytes`]
    case "receipt":
      return ["invalid part receipt"]
    default:
      return undefined
  }
}

function translate(problem: Problem, reason: Reason, asked: string, baseUrl: string): KyoraError {
  const { code, status, retryable, sandboxId } = problem
  const operation = problem.operation ?? asked
  const retryAfterMs = problem.retryAfterMs ?? undefined
  let made: KyoraError
  if (reason.kind === "refused") made = new KyoraError({ ...refusal(operation, status, decoder.decode(problem.body), () => undefined), retryAfterMs })
  else if (code === "timeout" && status === 0 && reason.kind !== "refusalTimeout") {
    // between two requests it is the call's own
    const own = reason.kind === "inLine" ? "createSandbox" : reason.kind === "source" ? asked : undefined
    made = own ? timeoutError(own) : timeoutError(operation, expiry(operation))
  } else {
    const [message, cause] = words(reason, operation, baseUrl) ?? []
    const init: KyoraErrorInit = { code, status, message: message ? `${operation}: ${message}` : problem.message, class: problem.class as KyoraErrorInit["class"], retryable: reason.kind === "archive" || retryable, retryAfterMs, operation, cause }
    made = reason.kind === "refusalTimeout" ? new ErrorBodyTimeout(init) : new KyoraError(init)
  }
  if (typeof sandboxId === "string") made.sandboxId = sandboxId
  return made
}

/** the error a call ends with. `asked` is the operation it was for, which a problem need not name */
export function callError(error: unknown, asked: string, baseUrl: string): unknown {
  return error instanceof Failure ? translate(error.problem, (error.problem.reason ?? { kind: "" }) as Reason, asked, baseUrl) : error
}

/** why a stream broke */
function broken(why: Break, body: Uint8Array | undefined, baseUrl: string): string {
  switch (why.kind) {
    case "silent":
      return `nothing from the sandbox for ${why.idleMs} ms`
    case "ended":
      return "the stream ended without an exit status"
    case "garbled":
      return "invalid base64 output"
    case "letGo":
      return why.why ?? "the server let go of the stream"
    case "lost":
      return why.detail ?? ""
    default: {
      const operation = why.operation ?? "execCommand"
      // the window was over before there was an answer: the only one without a reason
      if (!why.reason && why.message?.endsWith("request or response interrupted")) return `${operation}: the deadline passed`
      const [message] = (why.reason?.kind === "refused" && body ? undefined : words(why.reason ?? { kind: "" }, operation, baseUrl)) ?? []
      return message ? `${operation}: ${message}` : (why.message ?? "")
    }
  }
}

/** the error an exec ends with: it names the command and where its output stopped once the command may run. `expired`: the call's own deadline has passed */
export function execError(error: unknown, sandbox: string, baseUrl: string, attached: boolean, expired: boolean): unknown {
  if (!(error instanceof Failure)) return error
  const { problem } = error
  const { offsets, execId = null, key = null } = problem as { offsets?: ByteOffsets; execId?: string | null; key?: string | null }
  const reason = (problem.reason ?? { kind: "" }) as Reason
  const detached = (init: KyoraErrorInit) => new ExecDetachedError({ ...init, message: `${init.message}; the command may still be running` }, execId, key, offsets ?? { stdout: 0, stderr: 0 })
  const lost = (message: string) => detached({ code: "stream_lost", status: 0, message: `exec in ${sandbox}: ${message}`, operation: "execCommand" })
  if (reason.kind === "neverNamed") return lost(`the stream broke (${broken(reason.break!, problem.body, baseUrl)}) and kyora never named the command, so it can't be reattached`)
  if (reason.kind === "notAttached") return lost(`lost the stream (${broken(reason.break!, problem.body, baseUrl)}) and could not reattach within ${reason.windowMs} ms`)
  const late = reason.kind === "refusalTimeout" && !expired
  if (problem.code === "timeout" && problem.status === 0 && !late) return detached({ code: "timeout", status: 0, message: `exec in ${sandbox}: the deadline passed`, operation: "execCommand", cause: timeoutError("exec") })
  let made: KyoraError
  if (reason.kind === "exec") made = new KyoraError({ code: "exec_error", status: 0, message: `exec in ${sandbox}: ${reason.message ?? "unknown"}`, operation: "execCommand" })
  else made = translate(late ? { ...problem, operation: attached ? "attachExec" : "execCommand" } : problem, reason.kind === "tooLong" ? (reason.reason ?? { kind: "" }) : reason, "execCommand", baseUrl)
  // a run that got no whole refusal has not started anything
  if (!offsets || (late && !attached)) return made
  const { code, status, message, operation, retryable, retryAfterMs, body } = made
  return detached({ code, status, message, operation: operation ?? "execCommand", class: made.class, retryable, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), body, cause: made })
}
