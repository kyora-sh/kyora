import { afterEach, beforeEach } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Deployment, DeploymentState, DeploymentView, ProjectView } from "../../../shared/deploys"
import { cliCommand, KYORA_ENTRY } from "./fixtures"

export const project: ProjectView = { id: "prj_test", accountId: "usr_test", name: "test-app", installationId: 1, repoId: 2, repoFullName: "owner/repo", productionBranch: "main", region: "eu", createdAt: 1, deletedAt: null, url: "https://test-app.kyora.run", liveDeployment: null }
export const deployment: Deployment = { id: "dpl_test", environment: "production", sha: "a".repeat(40), ref: "refs/heads/main", trigger: "cli", state: "queued", sequence: 1, releaseId: null, buildSandbox: null, runtimeSandbox: null, error: null, createdAt: 1, updatedAt: 1, finishedAt: null, expiresAt: null }
export const detail = (state: DeploymentState): DeploymentView => ({ ...deployment, state, events: [{ at: 1, kind: "deploy.started", detail: null }], url: project.url, logsReady: true, logTail: "", error: state === "failed" ? { code: "build_failed", message: "build exited 1" } : null })
export let root: string
export let server: ReturnType<typeof Bun.serve>
export let calls: Array<{ method: string; path: string; auth: string | null; body: unknown }>
const realLog = console.log

export let routes: { handler: (request: Request, url: URL) => Response | Promise<Response> }

export async function git(args: string[], cwd = root) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new Error(stderr)
  return stdout.trim()
}

export function useDeploys() {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kyora-deploys-"))
    await git(["init", "--quiet"])
    calls = []
    routes = { handler: (_, url) => {
      if (url.pathname === "/v1/projects") return Response.json({ projects: [project] })
      if (url.pathname.endsWith("/deployments/dpl_test/logs")) return new Response("build output\n")
      if (url.pathname.endsWith("/deployments/dpl_test")) return Response.json(detail("live"))
      if (url.pathname.endsWith("/deployments")) return Response.json({ deployments: [deployment] })
      return Response.json(project)
    } }
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      const url = new URL(request.url)
      calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.get("authorization"), body: request.method === "POST" ? await request.clone().json() : null })
      return routes.handler(request, url)
    } })
  })

  afterEach(async () => {
    console.log = realLog
    server.stop(true)
    await rm(root, { recursive: true, force: true })
  })
}

export async function cli(args: string[], cwd = root) {
  const child = Bun.spawn([...cliCommand(KYORA_ENTRY), ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, KYORA_VMS_URL: server.url.origin, KYORA_TOKEN: "kyora_test", KYORA_VMS_KEY: "kyora_test" } })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { stdout, stderr, code }
}
