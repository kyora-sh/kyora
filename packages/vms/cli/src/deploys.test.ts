import { expect, setDefaultTimeout, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { VmsClient } from "./api"
import { deployCommand, DeployUsage, githubRepository, parseDeployArgs, resolveProject } from "./deploys"
import { FAILED } from "./output"
import { calls, cli, project, root, routes, server, useDeploys } from "../test/support/deploys"

setDefaultTimeout(30_000)
useDeploys()

const api = () => new VmsClient({ url: server.url.origin, key: "kyora_test" })

test("deploy commands parse flags and positionals with strict command-specific usage", () => {
  expect(parseDeployArgs("projects", ["create", "--repo", "owner/repo", "--name", "test-app", "--branch", "release", "--region", "eu", "--json"]).values).toMatchObject({ repo: "owner/repo", name: "test-app", branch: "release", region: "eu", json: true })
  for (const [group, args] of [
    ["projects", ["ls", "--json"]], ["projects", ["show"]], ["projects", ["show", "test-app", "--project", "prj_test"]], ["projects", ["rm", "test-app", "--yes"]],
    ["link", []], ["link", ["test-app", "--json"]], ["deploy", ["--prod", "--ref", "release", "--project", "test-app", "--follow", "--json"]],
    ["deploy", ["--env", "production", "--sha", "a".repeat(40)]], ["deployments", ["ls", "--project", "prj_test"]], ["deployments", ["logs", "dpl_test", "--follow"]],
  ] as const) expect(() => parseDeployArgs(group, [...args])).not.toThrow()
  for (const group of ["projects", "link", "deploy", "deployments"]) expect(parseDeployArgs(group, ["--help"]).values.help).toBe(true)
  for (const [group, args] of [
    ["projects", []], ["projects", ["create"]], ["projects", ["create", "--repo", "bad"]], ["projects", ["create", "--repo", "o/r", "extra"]],
    ["projects", ["ls", "extra"]], ["projects", ["ls", "--repo", "o/r"]], ["projects", ["show", "a", "b"]], ["projects", ["show", "../bad"]],
    ["projects", ["rm"]], ["projects", ["rm", "a", "--follow"]], ["link", ["a", "b"]], ["link", ["--yes"]], ["deploy", ["extra"]],
    ["deploy", ["--ref", "main", "--sha", "a".repeat(40)]], ["deploy", ["--sha", "short"]], ["deploy", ["--ref", ""]],
    ["deploy", ["--unknown"]], ["deploy", ["--project", "../bad"]], ["deployments", []], ["deployments", ["ls", "--follow"]],
    ["deployments", ["logs", "bad"]], ["deployments", ["logs", "dpl_a", "dpl_b"]], ["deployments", ["logs", "--region", "eu"]],
  ] as const) expect(() => parseDeployArgs(group, [...args])).toThrow(DeployUsage)
  expect(() => parseDeployArgs("deploy", ["--env", "preview"])).toThrow("not yet available")
})

test("project resolution uses flag before root project.json, including from subdirectories", async () => {
  const nested = join(root, "src", "nested")
  await mkdir(nested, { recursive: true })
  await mkdir(join(root, ".kyora"))
  await Bun.write(join(root, ".kyora", "project.json"), JSON.stringify({ project: project.id, name: project.name }))
  expect(await resolveProject(undefined, nested)).toBe(project.id)
  expect(await resolveProject("override", nested)).toBe("override")
  expect(await resolveProject("override", tmpdir())).toBe("override")
  expect((await cli(["deployments", "ls", "--json"], nested)).code).toBe(0)
  expect(calls.at(-1)?.path).toBe("/v1/projects/prj_test/deployments")
  expect((await cli(["projects", "show", "ignored", "--project", "override", "--json"], nested)).code).toBe(0)
  expect(calls.at(-1)?.path).toBe("/v1/projects/override")
  await cli(["deploy", "--project", "override"], nested)
  expect(calls.at(-1)?.path).toBe("/v1/projects/override/deployments")
})

test("missing and invalid project links give a clear usage error", async () => {
  await expect(resolveProject(undefined, root)).rejects.toThrow("run kyora link")
  await expect(resolveProject(undefined, tmpdir())).rejects.toThrow("run kyora link")
  const missing = await cli(["deploy"])
  expect(missing.code).toBe(FAILED)
  expect(missing.stderr).toContain("run kyora link")
  await mkdir(join(root, ".kyora"))
  for (const text of ["bad json", "null", "{}", '{"project":"../bad"}', '{"project":4}']) {
    await Bun.write(join(root, ".kyora", "project.json"), text)
    await expect(resolveProject(undefined, root)).rejects.toThrow("run kyora link again")
  }
  expect(calls).toHaveLength(0)
})

test("GitHub origin parsing accepts HTTPS and both SSH URL forms", () => {
  for (const remote of ["https://github.com/owner/repo", "https://github.com/owner/repo.git", "https://github.com/owner/repo.git/", "git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo.git", "ssh://git@github.com:22/owner/repo.git"]) expect(githubRepository(remote)).toBe("owner/repo")
  expect(githubRepository("https://GitHub.com/OWNER/REPO.git")).toBe("OWNER/REPO")
  for (const remote of ["https://gitlab.com/owner/repo", "file:///owner/repo", "http://github.com/owner/repo", "https://github.com/owner/repo/tree/main", "https://github.com/owner", "https://github.com/owner/repo?x=1", "git@github.com:owner/repo/extra", "not a URL"]) expect(githubRepository(remote)).toBeNull()
})

test("project removal requires --yes off a TTY and honors TTY confirmation", async () => {
  const deleted = { id: project.id, state: "deleting" }
  routes.handler = () => Response.json(deleted, { status: 202 })
  const refused = await cli(["projects", "rm", project.name])
  expect(refused.code).toBe(FAILED)
  expect(refused.stderr).toContain("requires --yes when stdin is not a TTY")
  expect(calls).toHaveLength(0)
  let prompt = ""
  expect(await deployCommand(api(), "projects", ["rm", project.name], { stdinIsTTY: true, confirm: async (message) => { prompt = message; return false } })).toBe(1)
  expect(prompt).toContain("VMs and snapshots")
  expect(calls).toHaveLength(0)
  console.log = () => {}
  expect(await deployCommand(api(), "projects", ["rm", project.name], { stdinIsTTY: true, confirm: async () => true })).toBe(0)
  expect(calls.at(-1)?.method).toBe("DELETE")
  const removed = await cli(["projects", "rm", project.name, "--yes", "--json"])
  expect(removed.code).toBe(0)
  expect(JSON.parse(removed.stdout)).toEqual(deleted)
  expect(calls.at(-1)?.path).toBe("/v1/projects/test-app")
})
