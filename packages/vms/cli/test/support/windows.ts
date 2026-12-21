import { afterEach, beforeEach } from "bun:test"
import type { Server } from "bun"
import { rm } from "node:fs/promises"
import { tempDir } from "./fixtures"

export let root: string
export let server: Server<unknown>
export const calls: Array<{ method: string; path: string; body: unknown }> = []

export function useWindows() {
  beforeEach(async () => {
    root = await tempDir("windows")
    calls.length = 0
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const path = new URL(request.url).pathname
      const body = request.method === "POST" ? await request.json() : null
      calls.push({ method: request.method, path, body })
      if (path === "/v1/sandboxes" && request.method === "POST") {
        return Response.json({ id: "sb_win", name: "win", status: "running", os: "windows", network: "open", image: "windows-ci", vcpus: 4, memoryMb: 12288, diskGb: 150, createdAt: "2026-11-28T00:00:00.000Z", expiresAt: null }, { status: 201 })
      }
      return Response.json({ error: "not_found", message: "no such route" }, { status: 404 })
    } })
  })
  afterEach(async () => { server.stop(true); await rm(root, { recursive: true, force: true }) })
}
