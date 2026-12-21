import { expect, test } from "bun:test"
import { DeployUsage, githubRepository, parseDeployArgs } from "./deploys"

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

test("GitHub origin parsing accepts HTTPS and both SSH URL forms", () => {
  for (const remote of ["https://github.com/owner/repo", "https://github.com/owner/repo.git", "https://github.com/owner/repo.git/", "git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo.git", "ssh://git@github.com:22/owner/repo.git"]) expect(githubRepository(remote)).toBe("owner/repo")
  expect(githubRepository("https://GitHub.com/OWNER/REPO.git")).toBe("OWNER/REPO")
  for (const remote of ["https://gitlab.com/owner/repo", "file:///owner/repo", "http://github.com/owner/repo", "https://github.com/owner/repo/tree/main", "https://github.com/owner", "https://github.com/owner/repo?x=1", "git@github.com:owner/repo/extra", "not a URL"]) expect(githubRepository(remote)).toBeNull()
})
