import { afterEach, beforeEach } from "bun:test"
import type { Server } from "bun"
import { rm } from "node:fs/promises"
import { tempDir } from "./fixtures"

export let root: string
export let server: Server<unknown>
export const calls: Array<{ method: string; path: string; body: unknown }> = []
export const authorizations: Array<string | null> = []
export const record = { id: "tok_deploy", name: "deploy", scopes: ["vms:write"], expiresAt: "2026-11-01T00:00:00Z", revokedAt: null }

export function useTokens() {
  beforeEach(async () => {
    root = await tempDir("tokens")
    calls.length = 0
    authorizations.length = 0
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
      const path = new URL(request.url).pathname
      authorizations.push(request.headers.get("authorization"))
      calls.push({ method: request.method, path, body: request.method === "POST" ? await request.json() : undefined })
      if (request.method === "DELETE") return new Response(null, { status: 204 })
      return Response.json(request.method === "POST" ? { token: "kyora_deploy_once", record } : { tokens: [record] }, { status: request.method === "POST" ? 201 : 200 })
    } })
  })

  afterEach(async () => { server.stop(true); await rm(root, { recursive: true, force: true }) })
}
