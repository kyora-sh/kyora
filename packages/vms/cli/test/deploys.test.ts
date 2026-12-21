import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import type { DeploymentState } from "../../shared/deploys"
import { KYORA_ENTRY, platformEnv, tempDir } from "./support/fixtures"
import { terminal } from "./support/terminal"
import { calls, cli, deployment, detail, git, project, root, routes, server, useDeploys } from "./support/deploys"

setDefaultTimeout(30_000)
useDeploys()

const FAILED = 125
const notInstalled = { error: "not_installed", message: "install the kyora GitHub App on this repository", installUrl: "https://github.com/apps/kyora/installations/new" }

test("usage failures exit nonzero without making API requests", async () => {
  for (const args of [["deploy", "--env", "staging"], ["deploy", "--ref", "main", "--sha", "a".repeat(40)], ["projects", "create"], ["deployments", "logs", "bad"]]) {
    const result = await cli(args)
    expect(result.code).toBe(FAILED)
    expect(result.stderr).toContain("usage:")
  }
  expect(calls).toHaveLength(0)
  const result = await cli(["--help"])
  expect(result.code).toBe(0)
  for (const command of ["projects", "link", "deploy", "deployments"]) expect(result.stdout).toContain(`kyora ${command}`)
})

test("link matches origin in nested checkout directories and writes only the root link", async () => {
  const nested = join(root, "src")
  await mkdir(nested)
  await git(["remote", "add", "origin", "https://github.com/OWNER/REPO.git"])
  for (const remote of ["https://github.com/OWNER/REPO.git", "git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo.git"]) {
    await git(["remote", "set-url", "origin", remote])
    const result = await cli(["link", "--json"], nested)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(project)
    expect(await Bun.file(join(root, ".kyora", "project.json")).json()).toEqual({ project: project.id, name: project.name })
    expect(await Bun.file(join(nested, ".kyora", "project.json")).exists()).toBe(false)
  }
  await cli(["link", "explicit", "--json"], nested)
  expect(calls.at(-1)?.path).toBe("/v1/projects/explicit")
})

test("link reports no matching or several matching projects and invalid origin", async () => {
  const noOrigin = await cli(["link"])
  expect(noOrigin.code).toBe(FAILED)
  expect(noOrigin.stderr).toContain("origin must be a GitHub")
  await git(["remote", "add", "origin", "git@github.com:owner/repo.git"])
  routes.handler = () => Response.json({ projects: [] })
  const none = await cli(["link"])
  expect(none.code).toBe(FAILED)
  expect(none.stderr).toContain("no project matches origin (owner/repo)")
  routes.handler = () => Response.json({ projects: [project, { ...project, id: "prj_second", name: "second-app" }] })
  const several = await cli(["link"])
  expect(several.code).toBe(FAILED)
  expect(several.stderr).toContain("several projects match origin")
  expect(several.stderr).toContain("test-app, second-app")
  expect(await Bun.file(join(root, ".kyora", "project.json")).exists()).toBe(false)
})

test("projects create sends the shared request and prints project URL and first deployment", async () => {
  routes.handler = (request, url) => url.pathname.endsWith("/deployments") ? Response.json({ deployments: [{ ...deployment, id: "dpl_new" }, deployment] }) : Response.json(project, { status: request.method === "POST" ? 201 : 200 })
  const result = await cli(["projects", "create", "--repo", "owner/repo", "--name", "test-app", "--branch", "release", "--region", "eu"])
  expect(result.code).toBe(0)
  expect(result.stdout).toContain(project.id)
  expect(result.stdout).toContain(project.url)
  expect(result.stdout).toContain("First deployment: dpl_test")
  expect(calls[0]).toEqual({ method: "POST", path: "/v1/projects", auth: "Bearer kyora_test", body: { repo: "owner/repo", name: "test-app", productionBranch: "release", region: "eu" } })
  const asJson = await cli(["projects", "create", "--repo", "owner/repo", "--json"])
  expect(JSON.parse(asJson.stdout)).toEqual(project)
  expect(calls.at(-1)?.body).toEqual({ repo: "owner/repo" })
  expect(calls).toHaveLength(3)
})

test("not_installed prints the install URL and fails, preserving the API error with --json", async () => {
  routes.handler = () => Response.json(notInstalled, { status: 409 })
  const result = await cli(["projects", "create", "--repo", "owner/repo"])
  expect(result.code).toBe(FAILED)
  expect(result.stderr).toContain(notInstalled.installUrl)
  const asJson = await cli(["projects", "create", "--repo", "owner/repo", "--json"])
  expect(asJson.code).toBe(FAILED)
  expect(JSON.parse(asJson.stdout)).toEqual(notInstalled)
})

test("list, show, deploy and logs preserve API shapes as one JSON document", async () => {
  const unknownFields = { ...project, futureField: { enabled: true } }
  routes.handler = (request, url) => {
    if (url.pathname === "/v1/projects") return Response.json({ projects: [unknownFields] })
    if (url.pathname.endsWith("/logs")) return new Response("build output\n")
    if (url.pathname.endsWith("/deployments")) return Response.json(request.method === "POST" ? deployment : { deployments: [deployment] })
    return Response.json(unknownFields)
  }
  for (const [args, expected] of [
    [["projects", "ls", "--json"], { projects: [unknownFields] }],
    [["projects", "show", project.name, "--json"], unknownFields],
    [["deployments", "ls", "--project", project.id, "--json"], { deployments: [deployment] }],
    [["deploy", "--project", project.id, "--json"], deployment],
    [["deployments", "logs", "--project", project.id, "--json"], "build output\n"],
  ] as const) {
    const result = await cli([...args])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(expected)
  }
  expect(calls.at(-1)?.path).toBe("/v1/projects/prj_test/deployments/dpl_test/logs")
  await cli(["deploy", "--project", project.name, "--prod", "--ref", "release"])
  expect(calls.at(-1)?.body).toEqual({ environment: "production", ref: "release" })
  await cli(["deploy", "--project", project.id, "--sha", deployment.sha])
  expect(calls.at(-1)?.body).toEqual({ environment: "production", sha: deployment.sha })
})

test("plain deployment logs select an explicit id and empty lists are clear", async () => {
  const result = await cli(["deployments", "logs", deployment.id, "--project", project.id])
  expect(result.code).toBe(0)
  expect(result.stdout).toBe("build output\n")
  expect(calls).toHaveLength(1)
  routes.handler = () => Response.json({ deployments: [] })
  const missing = await cli(["deployments", "logs", "--project", project.id])
  expect(missing.code).toBe(FAILED)
  expect(missing.stderr).toContain("no deployments")
  expect((await cli(["deployments", "ls", "--project", project.id])).stdout).toBe("No deployments.\n")
  routes.handler = () => Response.json({ projects: [] })
  expect((await cli(["projects", "ls"])).stdout).toBe("No projects.\n")
})

function followServer(terminal: DeploymentState, delayed = false) {
  let state: DeploymentState = "building"
  let afterPoll: (() => void) | undefined
  const output = { type: "stdout", data: "build café\n" }
  const exit = { type: "exit", code: terminal === "failed" ? 1 : terminal === "canceled" ? 130 : 0, signal: null, timedOut: false }
  routes.handler = (request, url) => {
    if (url.pathname.endsWith("/logs")) {
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        const bytes = new TextEncoder().encode(JSON.stringify(output) + "\n")
        const split = bytes.indexOf(0xc3) + 1
        controller.enqueue(bytes.slice(0, split))
        controller.enqueue(bytes.slice(split))
        const finish = () => { state = terminal; controller.enqueue(new TextEncoder().encode(JSON.stringify(exit))); controller.close() }
        if (delayed) { state = "starting"; afterPoll = finish }
        else finish()
      } }), { headers: { "content-type": "application/x-ndjson" } })
    }
    if (url.pathname.endsWith("/deployments")) return Response.json(request.method === "POST" ? deployment : { deployments: [deployment] })
    const response = Response.json(detail(state))
    afterPoll?.()
    afterPoll = undefined
    return response
  }
  return { output, exit }
}

test("deploy --follow streams output and status through quiet periods, exits zero when live and prints URL", async () => {
  followServer("live", true)
  const result = await cli(["deploy", "--project", project.id, "--follow"])
  expect(result.code).toBe(0)
  expect(result.stdout).toBe(`${deployment.id}\nbuild café\n${project.url}\n`)
  for (const state of ["building", "starting", "live"]) expect(result.stderr).toContain(`${deployment.id}: ${state}`)
  expect(calls.some((call) => call.path.endsWith("/logs?follow=1"))).toBe(true)
})

test("deploy --follow fails for failed, canceled and retired deployments", async () => {
  for (const [state, code] of [["failed", 1], ["canceled", 130], ["retired", FAILED]] as const) {
    followServer(state)
    const result = await cli(["deploy", "--project", project.id, "--follow"])
    expect(result.code).toBe(code)
    expect(result.stdout).not.toContain(project.url)
    expect(result.stderr).toContain(state)
    if (state === "failed") expect(result.stderr).toContain("build exited 1")
  }
})

test("JSON follow emits unchanged deployment, status and log events as NDJSON", async () => {
  const { output, exit } = followServer("live")
  const result = await cli(["deploy", "--project", project.id, "--follow", "--json"])
  expect(result.code).toBe(0)
  expect(result.stderr).toBe("")
  expect(result.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([deployment, detail("building"), output, exit, detail("live")])
  followServer("failed")
  const failed = await cli(["deploy", "--project", project.id, "--follow", "--json"])
  expect(failed.code).toBe(1)
  expect(JSON.parse(failed.stdout.trim().split("\n").at(-1)!)).toEqual(detail("failed"))
  followServer("live")
  const logs = await cli(["deployments", "logs", "--project", project.id, "--follow", "--json"])
  expect(logs.code).toBe(0)
  expect(logs.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([detail("building"), output, exit, detail("live")])
})

test("follow rejects a truncated stream and preserves status API errors as NDJSON", async () => {
  routes.handler = (request, url) => {
    if (url.pathname.endsWith("/logs")) return new Response('{"type":"stdout","data":"partial"}\n')
    return Response.json(request.method === "POST" ? deployment : detail("building"))
  }
  const truncated = await cli(["deploy", "--project", project.id, "--follow"])
  expect(truncated.code).toBe(FAILED)
  expect(truncated.stderr).toContain("ended before its exit event")
  routes.handler = (request) => request.method === "POST" ? Response.json(deployment) : Response.json({ error: "not_found", message: "no such deployment" }, { status: 404 })
  const missing = await cli(["deploy", "--project", project.id, "--follow", "--json"])
  expect(missing.code).toBe(FAILED)
  expect(missing.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([deployment, { error: "not_found", message: "no such deployment" }])
})

test("project resolution uses flag before root project.json, including from subdirectories", async () => {
  const nested = join(root, "src", "nested")
  await mkdir(nested, { recursive: true })
  await mkdir(join(root, ".kyora"))
  await Bun.write(join(root, ".kyora", "project.json"), JSON.stringify({ project: project.id, name: project.name }))
  const outside = await tempDir("unlinked")
  try {
    expect((await cli(["projects", "show", "--project", "override"], outside)).code).toBe(0)
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
  expect(calls.at(-1)?.path).toBe("/v1/projects/override")
  expect((await cli(["deployments", "ls", "--json"], nested)).code).toBe(0)
  expect(calls.at(-1)?.path).toBe("/v1/projects/prj_test/deployments")
  expect((await cli(["projects", "show", "ignored", "--project", "override", "--json"], nested)).code).toBe(0)
  expect(calls.at(-1)?.path).toBe("/v1/projects/override")
  await cli(["deploy", "--project", "override"], nested)
  expect(calls.at(-1)?.path).toBe("/v1/projects/override/deployments")
})

test("missing and invalid project links give a clear usage error", async () => {
  const outside = await tempDir("unlinked")
  try {
    const result = await cli(["deploy"], outside)
    expect(result.code).toBe(FAILED)
    expect(result.stderr).toContain("run kyora link")
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
  const missing = await cli(["deploy"])
  expect(missing.code).toBe(FAILED)
  expect(missing.stderr).toContain("run kyora link")
  await mkdir(join(root, ".kyora"))
  for (const text of ["bad json", "null", "{}", '{"project":"../bad"}', '{"project":4}']) {
    await Bun.write(join(root, ".kyora", "project.json"), text)
    const invalid = await cli(["deploy"])
    expect(invalid.code).toBe(FAILED)
    expect(invalid.stderr).toContain("run kyora link again")
  }
  expect(calls).toHaveLength(0)
})

test("project removal requires --yes off a TTY and honors TTY confirmation", async () => {
  const deleted = { id: project.id, state: "deleting" }
  routes.handler = () => Response.json(deleted, { status: 202 })
  const refused = await cli(["projects", "rm", project.name])
  expect(refused.code).toBe(FAILED)
  expect(refused.stderr).toContain("requires --yes when stdin is not a TTY")
  expect(calls).toHaveLength(0)
  const answer = async (choice: string) => {
    const term = terminal(["projects", "rm", project.name], platformEnv(server.url.origin), root, KYORA_ENTRY)
    await term.see("VMs and snapshots")
    term.type(choice + "\r")
    return term.done
  }
  expect(await answer("n")).toBe(1)
  expect(calls).toHaveLength(0)
  expect(await answer("yes")).toBe(0)
  expect(calls.at(-1)?.method).toBe("DELETE")
  const removed = await cli(["projects", "rm", project.name, "--yes", "--json"])
  expect(removed.code).toBe(0)
  expect(JSON.parse(removed.stdout)).toEqual(deleted)
  expect(calls.at(-1)?.path).toBe("/v1/projects/test-app")
})
