import { afterEach, beforeEach } from "bun:test"
import type { Server } from "bun"
import { rm } from "node:fs/promises"
import { tempDir } from "./fixtures"

export let root: string
export let server: Server<unknown>
export const calls: Array<{ method: string; path: string; body: unknown }> = []
export const control = { id: "share_abcdefghijklmnop", url: "https://pc.kyora.run/#kctl_test-key", control: true, expiresAt: "2026-12-16T04:00:00.000Z" }
export const id = "sb_abcdef_abcdefghijklmnop"
export const created = { id, name: "desk", status: "running", network: "none", image: "desktop", vcpus: 4, memoryMb: 8192, diskGb: 30, createdAt: "2026-12-13T00:00:00.000Z", expiresAt: null }
export const link = { url: "https://quiet-river-1a2b.kyora.run", loginUrl: "https://quiet-river-1a2b.kyora.run/_kyora/login#ticket-t1" }

export const desktopCalls = () => calls.filter((call) => call.path === `/v1/sandboxes/${id}/desktop`)

interface DesktopState {
  refusal: { status: number; error: string; message: string; retryable?: boolean } | null
  refusals: number | null
  signIn: boolean
  hold: boolean
  queued: (() => void) | null
  durable: "on" | "off" | "older"
  answer: unknown
  ended: string | null
}

export let state: DesktopState

export function useDesktop() {
  beforeEach(async () => {
    root = await tempDir("desktop")
    calls.length = 0
    state = { refusal: null, refusals: null, signIn: true, hold: false, queued: null, ended: null, durable: "on", answer: undefined }
    created.name = "desk"
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const path = new URL(request.url).pathname
      const body = request.method === "POST" ? await request.json() : null
      calls.push({ method: request.method, path, body })
      if (path.endsWith("/resolve")) return Response.json({ id })
      if (path === "/v1/sandboxes" && request.method === "POST" && state.queued) {
        state.queued()
        return Response.json({ status: "queued", ticket: "desktop", ahead: 0 }, { status: 202 })
      }
      if (path === "/v1/queue/desktop") return request.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(created)
      if (path === "/v1/sandboxes" && request.method === "POST") return Response.json(created, { status: 201 })
      if (path === "/v1/sandboxes") return Response.json({ sandboxes: [{ id, name: "desk" }] })
      if (path.endsWith("/shares")) return Response.json({ shares: new URL(request.url).searchParams.get("control") === "1" ? [{ id: control.id, stream: "screen", session: null, control: true, expiresAt: control.expiresAt }] : [] })
      if (path.includes("/shares/")) return new Response(null, { status: 204 })
      if (path !== `/v1/sandboxes/${id}/desktop`) return state.ended ? Response.json({ error: "not_found", message: `sandbox ${id} has ended`, ended: state.ended }, { status: 404 }) : Response.json({ id, name: "desk" })
      if (state.hold) await new Promise(() => {})
      if (state.refusal && (state.refusals === null || state.refusals-- > 0)) return Response.json({ error: state.refusal.error, message: state.refusal.message, ...(state.refusal.retryable === undefined ? {} : { retryable: state.refusal.retryable }) }, { status: state.refusal.status })
      if (request.method === "DELETE") return new Response(null, { status: 204 })
      if (state.answer !== undefined) return Response.json(state.answer, { status: 201 })
      if (body && "ttlSeconds" in body) {
        if (state.durable === "on") return Response.json({ url: link.url, share: control }, { status: 201 })
        if (state.durable === "off") return Response.json({ error: "control_links_not_enabled", message: "Durable control links aren't enabled for this account." }, { status: 403 })
        return Response.json({ error: "invalid_request", message: "use {} for your desktop or {share: true} to share control" }, { status: 400 })
      }
      return Response.json(state.signIn ? link : { url: link.url }, { status: 201 })
    } })
  })

  afterEach(async () => {
    server.stop(true)
    await rm(root, { recursive: true, force: true })
  })
}
