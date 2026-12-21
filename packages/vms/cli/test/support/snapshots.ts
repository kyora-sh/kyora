import { afterEach, beforeEach } from "bun:test"
import type { Server } from "bun"
import { rm } from "node:fs/promises"
import { tempDir } from "./fixtures"

export let root: string
export let server: Server<unknown>
interface Call { method: string; path: string; query: URLSearchParams; body: unknown; headers: Record<string, string> }
export const calls: Call[] = []

export const SANDBOX_ID = "sb_0123456789abcdef"
const now = new Date().toISOString()
export const makeSnapshot = (over: Record<string, unknown> = {}) => ({ id: "snap_1", kind: "fs", status: "ready", name: null, sandbox: SANDBOX_ID, bytes: 2048, logicalBytes: 4096, dataBytes: 2048, image: "base", resumable: false, createdAt: now, readyAt: now, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), ...over })
export const makeSandbox = (over: Record<string, unknown> = {}) => ({ id: "sb_restored1", status: "running", network: "registries", vcpus: 4, memoryMb: 8192, diskGb: 30, expiresAt: null, createdAt: now, name: "restored", image: "base", ...over })

interface SnapshotState {
  snapshotPolls: number
  restorePolls: number
  snapshotOutcome: "ready" | "failed"
  creatingPolls: number
  restoreOutcome: "running" | "failed"
  snapshotError: { status: number; body: unknown } | null
  snapshotList: Array<Record<string, unknown>>
  sandboxesList: Array<Record<string, unknown>>
  missingSnapshots: Set<string>
  listPaging: boolean
  snapshotPaging: boolean
  endlessPaging: boolean
  busyPolls: number
  sandboxExtra: Record<string, unknown>
  busySnapshots: Set<string>
}

export let state: SnapshotState

export function useSnapshots() {
  beforeEach(async () => {
    root = await tempDir("snapshots")
    calls.length = 0
    state = {
      snapshotPolls: 0,
      restorePolls: 0,
      snapshotOutcome: "ready",
      creatingPolls: 1,
      restoreOutcome: "running",
      snapshotError: null,
      snapshotList: [makeSnapshot()],
      sandboxesList: [],
      missingSnapshots: new Set(),
      listPaging: false,
      snapshotPaging: false,
      endlessPaging: false,
      busyPolls: 0,
      sandboxExtra: {},
      busySnapshots: new Set(),
    }
    process.env.KYORA_VMS_POLL_MS = "1"
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname
      const body = request.method === "POST" ? await request.json().catch(() => null) : null
      calls.push({ method: request.method, path, query: url.searchParams, body, headers: Object.fromEntries(request.headers.entries()) })
      if (request.method === "POST" && /^\/v1\/sandboxes\/[^/]+\/snapshots$/.test(path)) {
        if (state.snapshotError) return Response.json(state.snapshotError.body, { status: state.snapshotError.status, headers: { "retry-after": "5" } })
        return Response.json(makeSnapshot({ status: "creating", bytes: null, name: (body as { name?: string } | null)?.name ?? null, kind: (body as { kind?: string } | null)?.kind ?? "fs" }), { status: 202 })
      }
      if (request.method === "GET" && path === "/v1/snapshots") {
        if (state.endlessPaging) return Response.json({ snapshots: [makeSnapshot({ id: `snap_${url.searchParams.get("cursor") ?? "0"}` })], next_cursor: String(Number(url.searchParams.get("cursor") ?? 0) + 1) })
        if (state.snapshotPaging && !url.searchParams.get("cursor")) return Response.json({ snapshots: [makeSnapshot({ id: "snap_p1" })], next_cursor: "page2" })
        if (state.snapshotPaging) return Response.json({ snapshots: [makeSnapshot({ id: "snap_p2" })] })
        return Response.json({ snapshots: state.snapshotList })
      }
      if (request.method === "GET" && /^\/v1\/snapshots\/[^/]+$/.test(path)) {
        if (state.busyPolls > 0) {
          state.busyPolls--
          return Response.json({ error: "rate_limited", message: "slow down", retryable: true, retryAfterMs: 5 }, { status: 429 })
        }
        state.snapshotPolls++
        if (state.snapshotOutcome === "failed") return Response.json(makeSnapshot({ status: "failed", error: "the disk exploded" }))
        return Response.json(makeSnapshot(state.snapshotPolls <= state.creatingPolls ? { status: "creating", bytes: null } : {}))
      }
      if (request.method === "DELETE" && /^\/v1\/snapshots\/[^/]+$/.test(path)) {
        if (state.busySnapshots.has(path.split("/").at(-1)!)) return Response.json({ error: "snapshot_busy", message: "it is being taken" }, { status: 409 })
        if (state.missingSnapshots.has(path.split("/").at(-1)!)) return Response.json({ error: "not_found", message: "no such snapshot" }, { status: 404 })
        return new Response(null, { status: 204 })
      }
      if (request.method === "POST" && path === "/v1/sandboxes") return Response.json(makeSandbox({ status: "starting", ...state.sandboxExtra }), { status: 202 })
      if (request.method === "GET" && path === "/v1/sandboxes") {
        if (state.listPaging && !url.searchParams.get("cursor")) return Response.json({ sandboxes: [makeSandbox({ id: "sb_page1", labels: { team: "a", env: "prod" } })], next_cursor: "page2" })
        if (state.listPaging) return Response.json({ sandboxes: [makeSandbox({ id: "sb_page2", labels: { team: "a", env: "prod" } })] })
        return Response.json({ sandboxes: state.sandboxesList })
      }
      if (request.method === "GET" && /^\/v1\/sandboxes\/[^/]+\/tty\/sessions$/.test(path)) return Response.json({ sessions: [] })
      if (request.method === "POST" && /^\/v1\/sandboxes\/[^/]+\/ports$/.test(path)) return Response.json({ label: "my-app", port: (body as { port: number }).port, private: !(body as { public?: boolean }).public, url: "https://my-app.kyora.run" }, { status: 201 })
      if (request.method === "GET" && (/^\/v1\/sandboxes\/[^/]+\/ports$/.test(path) || path === "/v1/ports")) return Response.json({ ports: [{ label: "my-app", port: 3000, private: true, url: "https://my-app.kyora.run" }] })
      if (request.method === "DELETE" && (/^\/v1\/sandboxes\/[^/]+\/ports\/[^/]+$/.test(path) || /^\/v1\/ports\/[^/]+$/.test(path))) return new Response(null, { status: 204 })
      if (request.method === "GET" && /^\/v1\/sandboxes\/[^/]+$/.test(path)) {
        state.restorePolls++
        if (state.restoreOutcome === "failed") return Response.json(makeSandbox({ status: "failed" }))
        return Response.json(makeSandbox({ ...(state.restorePolls <= 1 ? { status: "starting" } : {}), ...state.sandboxExtra }))
      }
      if (request.method === "DELETE" && /^\/v1\/sandboxes\/[^/]+$/.test(path)) return new Response(null, { status: 204 })
      return Response.json({ error: "not_found", message: `no route ${request.method} ${path}` }, { status: 404 })
    } })
  })
  afterEach(async () => { server.stop(true); delete process.env.KYORA_VMS_POLL_MS; await rm(root, { recursive: true, force: true }) })
}
