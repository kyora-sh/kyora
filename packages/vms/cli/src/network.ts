import { ApiError, errorCode, finalRefusal, UploadReplyError, type VmsClient } from "./api"
import type { ReattachPolicy } from "./exec"
import { pause } from "./multipart"
import { note } from "./output"
import { anySignal } from "./signals"
import { formatMs } from "./units"

const dns = new Set(["ENOTFOUND", "EAI_AGAIN", "DNS_ENOTFOUND", "DNS_EAI_AGAIN", "DNS_EAI_NONAME", "DNS_ENODATA", "DNS_ESERVFAIL", "DNSLookupFailed", "FailedToResolveHost"])
const NEVER_SENT = new Set([...dns, "ECONNREFUSED", "ConnectionRefused"])
const WAIT = new Set([...NEVER_SENT, "FailedToOpenSocket", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"])

export class NetworkUnavailable extends Error {}

// one clock per invocation, shared by parallel requests and successive phases
export class NetworkWait {
  limit = Infinity
  private outage?: { host: string; since: number; until: number; next: number }

  constructor(private readonly api: VmsClient, private readonly policy: ReattachPolicy) {}

  get offline() {
    return !!this.outage
  }

  // an answer to a request sent before the outage says nothing about it
  private answered(sent: number) {
    if (!this.outage || sent < this.outage.since) return
    note(`${this.outage.host} is reachable again`)
    this.outage = undefined
  }

  // only the probe is cut short by the outage window, never the transfer
  private async probe(end: number, signal?: AbortSignal) {
    const left = end - Date.now()
    if (left <= 0) return
    const stop = AbortSignal.timeout(Math.min(5_000, left))
    try {
      await this.api.health(signal ? anySignal([signal, stop]) : stop, { fresh: true })
    } catch (error) {
      if (signal?.aborted || (error instanceof ApiError && !error.status && WAIT.has(errorCode(error) ?? ""))) throw error
    }
  }

  async retry<T>(send: (last: boolean) => Promise<T>, signal?: AbortSignal, options: {
    until?: number
    neverSentOnly?: boolean
    transfer?: boolean
    budget?: { deadline: number } | null
  } = {}): Promise<T> {
    const { budget } = options
    const until = Math.min(options.until ?? Infinity, this.limit)
    const codes = options.neverSentOnly ? NEVER_SENT : WAIT
    const window = this.policy.localWindowMs ?? this.policy.windowMs
    const separate = window !== this.policy.windowMs
    let delay = this.policy.baseDelayMs
    const end = Math.min(until, !separate && budget ? budget.deadline : Infinity)
    let waitingSince: number | undefined
    let sent = 0
    for (;;) {
      try {
        if (waitingSince !== undefined && options.transfer && this.outage) {
          await this.probe(Math.min(end, this.outage.until), signal)
          if (Date.now() >= until) throw new NetworkUnavailable("the sandbox expired while waiting for the network")
        }
        if (waitingSince !== undefined && budget && separate) {
          const now = Date.now()
          budget.deadline += now - waitingSince
          waitingSince = now
        }
        sent = Date.now()
        const answer = await send(waitingSince !== undefined && Date.now() >= end)
        this.answered(sent)
        return answer
      } catch (error) {
        if (error instanceof ApiError && (error.status > 0 || error instanceof UploadReplyError)) {
          this.answered(sent)
          throw error
        }
        const code = errorCode(error) ?? ""
        if (finalRefusal(error) || !this.api.hasAnswered || signal?.aborted || !codes.has(code)) throw error
        const now = Date.now()
        waitingSince ??= now
        if (!this.outage) {
          const host = new URL(this.api.url).hostname
          const deadline = Math.min(now + window, this.limit)
          this.outage = { host, since: now, until: deadline, next: now + 60_000 }
          const left = Math.min(deadline, end) - now
          if (left > 0) note(`this computer can't ${dns.has(code) ? "resolve" : "reach"} ${host}. Waiting up to ${formatMs(left)} for the network`)
        }
        const outage = this.outage
        const left = Math.min(end, outage.until) - now
        const unavailable = () => new NetworkUnavailable(`${error instanceof Error ? error.message : error}, still unreachable after ${formatMs(Date.now() - outage.since)}`)
        if (left <= 0) throw unavailable()
        if (now >= outage.next) {
          note(`still waiting for the network to reach ${outage.host} (${formatMs(now - outage.since)} so far)`)
          outage.next += 60_000
        }
        await pause(Math.min(delay * (0.5 + Math.random() / 2), left), signal ?? new AbortController().signal)
        if (Date.now() >= until) throw unavailable()
        delay = Math.min(this.policy.maxDelayMs, delay * 2)
      }
    }
  }
}
