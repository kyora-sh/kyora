import { afterEach } from "bun:test"
import { rm } from "node:fs/promises"
import { startFakePlatform, startFakeVmd, type FakeOptions } from "./fake-vmd"
import { baseEnv, KYORA_ENTRY, platformEnv, spawnCli, tempDir } from "./fixtures"

export const ID = "sb_0123456789abcdef"
export const execRoute = `POST /v1/sandboxes/${ID}/exec`
export const getRoute = `GET /v1/sandboxes/${ID}`
export const notes = (stderr: string) => stderr.trimEnd().split("\n").filter(Boolean).map(line => line.replace(/^\[kyora(?:-vms)?\] /, ""))
export const events = (stdout: string) => stdout.split("\n").filter(Boolean).map(line => JSON.parse(line))
export const failure = (status: number, error: string, message = error, extra = {}) => Response.json({ error, message, ...extra }, { status })
export const stream = (lines: unknown[], headers: Record<string, string> = {}) => new Response(lines.map(line => JSON.stringify(line) + "\n").join(""), { headers: { "content-type": "application/x-ndjson", ...headers } })

export function useScenarios() {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  return async (options: FakeOptions = {}, direct = false) => {
    const server = await (direct ? startFakeVmd : startFakePlatform)(options)
    cleanups.push(server.stop)
    const cwd = await tempDir("scenario")
    cleanups.push(() => rm(cwd, { force: true, recursive: true }))
    const env = (direct ? baseEnv : platformEnv)(server.url, { HOME: cwd, KYORA_VMS_REATTACH_BASE_MS: "5", KYORA_VMS_POLL_MS: "10" })
    const start = (args: string[], entry?: string) => {
      const child = spawnCli(args, { env, cwd, entry })
      cleanups.push(async () => {
        if (child.proc.exitCode === null) child.proc.kill("SIGKILL")
        await child.done
      })
      return child
    }
    const spawn = (...args: string[]) => start(args)
    const vms = (...args: string[]) => spawn(...args).done
    const kyora = (...args: string[]) => start(args, KYORA_ENTRY).done
    return { server, cwd, env, vms, kyora, spawn }
  }
}
