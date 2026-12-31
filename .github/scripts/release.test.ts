import { expect, test } from "bun:test"
import { join } from "node:path"
import {
  addonVersion,
  cargoLockVersion,
  cargoVersion,
  checkGoModule,
  checkSdkVersion,
  cliTag,
  crateTag,
  goTag,
  lockVersion,
  mavenChecksums,
  mavenFiles,
  mavenMetadata,
  mavenTag,
  mavenVersions,
  metadataProblems,
  needsRelease,
  npmPublished,
  pep440,
  platformsPending,
  pomCommit,
  pomVersion,
  publishOutcome,
  publishedCommit,
  pypiFiles,
  pypiProgress,
  pypiRelease,
  pypiTag,
  pyprojectVersion,
  releasePolicy,
  sourceCommit,
  vcsInfoCommit,
  withAddonVersion,
  withCargoLockVersion,
  withCargoVersion,
  withGitHead,
  withJavaReadmeVersion,
  withLockVersion,
  withPomCommit,
  withPomVersion,
  withPyprojectVersion,
  withSourceCommit,
} from "./release"

const sha = "0123456789abcdef0123456789abcdef01234567"

test("a published version missing its tag or its GitHub release still has release work", () => {
  expect(needsRelease({ published: false, tagged: false, released: false })).toBe(true)
  expect(needsRelease({ published: true, tagged: false, released: false })).toBe(true)
  expect(needsRelease({ published: true, tagged: true, released: false })).toBe(true)
  expect(needsRelease({ published: true, tagged: true, released: true })).toBe(false)
})

test("the packed manifest records the commit as gitHead and keeps every other field", () => {
  const original = `${JSON.stringify({ name: "kyora", version: "1.2.3", bin: { kyora: "./dist/kyora.js" } }, null, 2)}\n`
  const packed = JSON.parse(withGitHead(original, sha))
  expect(packed).toEqual({ name: "kyora", version: "1.2.3", bin: { kyora: "./dist/kyora.js" }, gitHead: sha })
  expect(JSON.parse(withGitHead(withGitHead(original, "f".repeat(40)), sha)).gitHead).toBe(sha)
})

test("the commit comes from cargo's .cargo_vcs_info.json", () => {
  expect(vcsInfoCommit(JSON.stringify({ git: { sha1: sha }, path_in_vcs: "packages/sdk/rust" }))).toBe(sha)
  expect(vcsInfoCommit(JSON.stringify({ path_in_vcs: "packages/sdk/rust" }))).toBeUndefined()
  expect(vcsInfoCommit("not json")).toBeUndefined()
})

test("a version with no recorded commit is never tagged on a guess", () => {
  expect(publishedCommit("kyora@1.2.3", sha, "npm's gitHead")).toBe(sha)
  for (const missing of [undefined, "", "HEAD", sha.slice(0, 12)]) {
    expect(() => publishedCommit("kyora@1.2.3", missing, "npm's gitHead")).toThrow("kyora@1.2.3: npm's gitHead names no commit")
  }
})

test("only a private GitHub repository disables provenance", () => {
  expect(releasePolicy("public")).toEqual({ provenance: "true", flag: "--provenance" })
  expect(releasePolicy("private")).toEqual({ provenance: "false", flag: "--no-provenance" })
  for (const visibility of ["", "internal", "unknown", "null", "PRIVATE", "private\npublic"]) {
    expect(() => releasePolicy(visibility)).toThrow("repository visibility")
  }
})

test("npm publish exiting 0 is a finished publish from this run, whatever the registry shows yet", () => {
  for (const state of [undefined, "published", "free", "new"]) expect(publishOutcome(0, state)).toBe("ours")
  expect(publishOutcome(1, "published")).toBe("theirs")
  for (const state of [undefined, "free", "new"]) expect(publishOutcome(1, state)).toBe("failed")
})

test("a tagged version counts as published while npm does not show it yet", () => {
  expect(npmPublished("published", false)).toBe(true)
  for (const state of ["free", "new"]) {
    expect(npmPublished(state, true)).toBe(true)
    expect(npmPublished(state, false)).toBe(false)
  }
})

test("the CLI's packages publish platforms first, a version from before the native CLI is left alone, and one npm shows in part is finished", () => {
  const platforms = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"].map((platform) => `@kyora-sh/cli-${platform}`)
  const cliPending = (published: Record<string, boolean>) => platformsPending(platforms, "kyora", published)
  expect(cliPending({})).toEqual([...platforms, "kyora"])
  expect(cliPending({ [platforms[0]!]: true, [platforms[3]!]: true })).toEqual([...platforms.filter((_, index) => index !== 0 && index !== 3), "kyora"])
  expect(cliPending({ ...Object.fromEntries(platforms.map((name) => [name, true])), kyora: true })).toEqual([])
  expect(cliPending({ kyora: true })).toBeUndefined()
  const all = { ...Object.fromEntries(platforms.map((name) => [name, true])), kyora: true }
  expect(cliPending({ ...all, [platforms[2]!]: false })).toEqual([platforms[2]!])
  expect(cliPending({ [platforms[0]!]: true, kyora: true })).toEqual(platforms.slice(1))
  expect(cliTag("0.9.0")).toBe("cli-v0.9.0")
})

type Jobs = Record<string, { if?: string; needs?: string | string[]; outputs?: Record<string, string>; uses?: string; with?: Record<string, unknown>; steps?: Array<{ id?: string; if?: string; run?: string; with?: Record<string, unknown> }> }>
const workflow = async (name: string) => Bun.YAML.parse(await Bun.file(join(import.meta.dir, "../workflows", name)).text()) as { on: Record<string, unknown> & { workflow_call?: { inputs: Record<string, unknown> } }; jobs: Jobs }

test("the CLI publishes only with KYORA_PUBLISH_CLI, and only from the release pull request's merge", async () => {
  const { on, jobs } = await workflow("release.yml")
  expect(on).toEqual({ push: { branches: ["main"] }, workflow_dispatch: null })
  const gate = "vars.KYORA_PUBLISH_CLI == 'true'"
  const runs = Object.entries(jobs).flatMap(([job, { steps = [] }]) => steps.filter((step) => step.run?.includes("release.ts cli-")).map((step) => [job, step] as const))
  expect(runs.map(([job, step]) => [job, step.run!.split(" ").at(2)])).toEqual([["preflight", "cli-preflight"], ["cli", "cli-publish"]])
  expect(runs[0]![1].if).toBe(`${gate} && github.event_name == 'push' && startsWith(github.event.head_commit.message, 'chore: release (#')`)
  for (const job of ["cli-build", "cli"]) expect(jobs[job]!.if).toEndWith(` && ${gate} && needs.preflight.outputs.cli == '1'`)
  expect(Object.keys((await workflow("cli-build.yml")).on)).toEqual(["workflow_call"])
})

const named = (jobs: Jobs, job: string): string[] => [jobs[job]!.needs ?? []].flat()
const before = (jobs: Jobs, job: string): string[] => named(jobs, job).flatMap((name) => [name, ...before(jobs, name)])

type Push = { outputs: Record<string, Record<string, string>>; off?: string; failed?: string; cancelledAfter?: string }

/**
 * The jobs of a push to main that run, by GitHub's rules: a job whose if has no status function (success, cancelled and so on)
 * also needs every job before it in the chain, not only the ones it names, to have run and succeeded.
 */
function jobsRun(jobs: Jobs, { outputs, off, failed, cancelledAfter }: Push): string[] {
  const ended: Record<string, { result: string; outputs: Record<string, string> }> = {}
  const vars = Object.fromEntries(["NPM", "CRATES", "PYPI", "MAVEN", "GO", "CLI"].map((name) => [`KYORA_PUBLISH_${name}`, String(name !== off)]))
  const github = { repository: "kyora-sh/kyora", ref: "refs/heads/main" }
  let cancelled = false
  for (const [job, { if: condition = "success()" }] of Object.entries(jobs)) {
    const success = () => !cancelled && before(jobs, job).every((name) => ended[name]!.result === "success")
    const expression = condition.replace(/\.([\w-]+)/g, '["$1"]')
    const holds = new Function("needs", "vars", "github", "success", "cancelled", `return ${/\b(success|cancelled|always|failure)\(\)/.test(condition) ? "" : "success() && "}(${expression})`)
    const runs = holds(Object.fromEntries(named(jobs, job).map((name) => [name, ended[name]])), vars, github, success, () => cancelled)
    ended[job] = { result: runs ? (job === failed ? "failure" : "success") : "skipped", outputs: (runs && outputs[job]) || {} }
    if (job === cancelledAfter) cancelled = true
  }
  return Object.keys(ended).filter((job) => ended[job]!.result !== "skipped")
}

const due = (names: string[]) => ({ version: { pending: "false", addons: "false" }, "pypi-plan": { commit: "" }, preflight: Object.fromEntries(["npm", "cli", "crates", "go", "pypi", "maven"].map((name) => [name, names.includes(name) ? "1" : "0"])) })
const everything = due(["npm", "cli", "crates", "go", "pypi", "maven"])
const withWheels = { ...everything, "pypi-plan": { commit: sha } }
const withAddons = { ...everything, version: { pending: "false", addons: "true" } }

test("each kind of release runs its own jobs, and builds the Python wheels and the addons only when there are some to build", async () => {
  const { jobs } = await workflow("release.yml")
  const ready = ["version", "pypi-plan", "preflight"]
  const sdks = ["crates", "go", "pypi", "maven"]
  const rest = ["npm", "cli-build", "cli", ...sdks]
  const kinds: Array<[string, Push, string[]]> = [
    ["changesets are pending", { outputs: { version: { pending: "true" } } }, ["version"]],
    ["nothing is due", { outputs: due([]) }, ready],
    ["npm alone", { outputs: due(["npm"]) }, [...ready, "npm"]],
    ["the CLI alone", { outputs: due(["cli"]) }, [...ready, "cli-build", "cli"]],
    ["the SDKs", { outputs: due(["npm", ...sdks]) }, [...ready, "npm", ...sdks]],
    ["everything", { outputs: everything }, [...ready, "npm", "cli-build", "cli", ...sdks]],
    ["everything, with wheels", { outputs: withWheels }, ["version", "pypi-plan", "pypi-wheels", "preflight", ...rest]],
    ["everything, with addons", { outputs: withAddons }, ["version", "pypi-plan", "addons", "preflight", ...rest]],
    ["everything, with both", { outputs: { ...withAddons, "pypi-plan": { commit: sha } } }, ["version", "pypi-plan", "pypi-wheels", "addons", "preflight", ...rest]],
    ["an addon fails", { outputs: withAddons, failed: "addons" }, ["version", "pypi-plan", "addons"]],
    ["cancelled during the addons", { outputs: withAddons, cancelledAfter: "addons" }, ["version", "pypi-plan", "addons"]],
    ["the rest after npm is out", { outputs: due(["crates", "maven"]) }, [...ready, "crates", "maven"]],
    ["PyPI is off", { outputs: everything, off: "PYPI" }, ["version", "preflight", "npm", "cli-build", "cli", "crates", "go", "maven"]],
    ["npm is off", { outputs: everything, off: "NPM" }, [...ready, "cli-build", "cli", ...sdks]],
    ["version fails", { outputs: everything, failed: "version" }, ["version"]],
    ["the plan fails", { outputs: { ...everything, "pypi-plan": {} }, failed: "pypi-plan" }, [...ready, "npm", "cli-build", "cli", ...sdks]],
    ["preflight fails", { outputs: withWheels, failed: "preflight" }, ["version", "pypi-plan", "pypi-wheels", "preflight"]],
    ["npm fails", { outputs: everything, failed: "npm" }, [...ready, "npm", "cli-build", "cli"]],
    ["the CLI's build fails", { outputs: everything, failed: "cli-build" }, [...ready, "npm", "cli-build", ...sdks]],
    ["cancelled during the wheels", { outputs: withWheels, cancelledAfter: "pypi-wheels" }, ["version", "pypi-plan", "pypi-wheels"]],
    ["cancelled during preflight", { outputs: everything, cancelledAfter: "preflight" }, ready],
  ]
  for (const [kind, push, expected] of kinds) expect([kind, ...jobsRun(jobs, push)]).toEqual([kind, ...expected])
})

test("while the TypeScript SDK is left to another commit's run the other SDKs wait, and that run, repeated, brings all of them out", async () => {
  const { jobs } = await workflow("release.yml")
  const begun = due(["cli", "crates", "go", "pypi", "maven"])
  const left = { ...begun, preflight: { ...begun.preflight, "sdk-left-to-another-run": "true" } }
  expect(jobs.preflight!.outputs!["sdk-left-to-another-run"]).toBe("${{ steps.npm.outputs.sdk-left-to-another-run }}")
  expect(jobsRun(jobs, { outputs: left })).toEqual(["version", "pypi-plan", "preflight", "cli-build", "cli"])
  // its plan was made before npm showed what the other run had published
  expect(jobsRun(jobs, { outputs: everything, failed: "npm" })).toEqual(["version", "pypi-plan", "preflight", "npm", "cli-build", "cli"])
  const repeated = due(["npm", "crates", "go", "pypi", "maven"])
  for (const { version } of [everything, withAddons]) expect(jobsRun(jobs, { outputs: { ...repeated, version } })).toEqual(expect.arrayContaining(["npm", "crates", "go", "pypi", "maven"]))
})

test("every job behind the wheels and the addons runs when they are skipped, and only when preflight succeeded", async () => {
  const { jobs } = await workflow("release.yml")
  const behind = Object.keys(jobs).filter((job) => ["pypi-wheels", "addons"].some((name) => before(jobs, job).includes(name)) && job !== "preflight")
  expect(behind).toContain("npm")
  const wheelsSkipped = jobsRun(jobs, { outputs: everything })
  const preflightFailed = jobsRun(jobs, { outputs: withWheels, failed: "preflight" })
  for (const job of behind) {
    expect(wheelsSkipped).toContain(job)
    expect(preflightFailed).not.toContain(job)
    expect(jobs[job]!.if).toStartWith("!cancelled() && needs.preflight.result == 'success' && ")
  }
})

test("a job names every job it reads from, a called workflow has the inputs it is given, and the wheels and the addons reach the jobs that check and publish them", async () => {
  const { jobs } = await workflow("release.yml")
  for (const [name, job] of Object.entries(jobs)) {
    const reads = [...JSON.stringify(job).matchAll(/\bneeds\.([\w-]+)/g)].map((match) => match[1]!)
    expect(named(jobs, name)).toEqual(expect.arrayContaining(reads))
    if (job.uses) expect(Object.keys((await workflow(job.uses.split("/").at(-1)!)).on.workflow_call!.inputs)).toEqual(expect.arrayContaining(Object.keys(job.with!)))
  }
  const download = expect.objectContaining({ if: "needs.pypi-plan.outputs.commit != ''", with: { pattern: "python-wheels-*", "merge-multiple": true, path: "dist/python-wheels" } })
  for (const job of ["preflight", "pypi"]) expect(jobs[job]!.steps).toContainEqual(download)
  const addons = expect.objectContaining({ if: "needs.version.outputs.addons == 'true'", with: { name: "node-packages", path: "dist/node-packages" } })
  for (const job of ["preflight", "npm"]) expect(jobs[job]!.steps).toContainEqual(addons)
  const { outputs, steps } = jobs.version!
  expect(outputs).toEqual({ pending: "${{ steps.changesets.outputs.has-changesets }}", addons: "${{ steps.addons.outputs.build }}" })
  expect(steps!.at(-1)).toEqual({ id: "addons", if: "steps.changesets.outputs.has-changesets == 'false'", run: "bun .github/scripts/release.ts addons-plan" })
  expect(jobs.addons!.with).toEqual({ release: true })
  const packed = (await workflow("node-addons.yml")).jobs.pack!.steps!.map((step) => step.with)
  expect(packed).toContainEqual({ name: "node-packages", path: "dist/node-packages/*.tgz", "if-no-files-found": "error" })
})

const root = join(import.meta.dir, "../..")

test("the Rust SDK's version is @kyora-sh/sdk's, in Cargo.toml and Cargo.lock", async () => {
  const ts = await Bun.file(join(root, "packages/sdk/typescript/package.json")).json()
  expect(cargoVersion(await Bun.file(join(root, "packages/sdk/rust/Cargo.toml")).text())).toBe(ts.version)
  expect(cargoLockVersion(await Bun.file(join(root, "Cargo.lock")).text(), "kyora")).toBe(ts.version)
})

test("the native CLI's version is npm kyora's, in Cargo.toml and Cargo.lock", async () => {
  const cli = await Bun.file(join(root, "packages/vms/cli/package.json")).json()
  expect(cargoVersion(await Bun.file(join(root, "packages/vms/native/Cargo.toml")).text())).toBe(cli.version)
  expect(cargoLockVersion(await Bun.file(join(root, "Cargo.lock")).text(), "kyora-cli")).toBe(cli.version)
})

test("@kyora-sh/sdk loads an addon of its own version only", async () => {
  const ts = await Bun.file(join(root, "packages/sdk/typescript/package.json")).json()
  const loader = await Bun.file(join(root, "packages/sdk/typescript/src/addon.ts")).text()
  expect(addonVersion(loader)).toBe(ts.version)
  const synced = withAddonVersion(loader, "1.2.3-rc.1")
  expect(addonVersion(synced)).toBe("1.2.3-rc.1")
  expect(synced).toBe(loader.replace(`"${ts.version}"`, '"1.2.3-rc.1"'))
  expect(() => withAddonVersion("export {}", "1.2.3")).toThrow("no VERSION")
})

test("the version sync rewrites only the crate's own [package] version", () => {
  const manifest = '[package]\nname = "kyora"\nversion = "0.0.0"\n\n[dependencies.tokio]\nversion = "1"\n'
  const synced = withCargoVersion(manifest, "1.2.3-rc.1")
  expect(cargoVersion(synced)).toBe("1.2.3-rc.1")
  expect(synced).toBe(manifest.replace("0.0.0", "1.2.3-rc.1"))
  expect(() => withCargoVersion(manifest.replace('version = "0.0.0"', "version.workspace = true"), "1.2.3")).toThrow("no [package] version")
})

test("the version sync requires one Cargo.lock entry without a source and preserves registry versions", () => {
  const registry = `version = 4

[[package]]
name = "kyora"
version = "0.1.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "other"
version = "0.0.0"

`
  const member = '[[package]]\nname = "kyora"\nversion = "0.0.0"\ndependencies = [\n "other",\n]\n'
  const synced = withCargoLockVersion(registry + member, "kyora", "1.2.3-rc.1")
  expect(cargoLockVersion(synced, "kyora")).toBe("1.2.3-rc.1")
  expect(synced).toBe(registry + member.replace("0.0.0", "1.2.3-rc.1"))
  expect(() => withCargoLockVersion(registry, "kyora", "1.2.3")).toThrow("0 workspace entries")
  expect(() => cargoLockVersion(member + member, "kyora")).toThrow("2 workspace entries")
})

test("preflight requires the exact SDK version in Rust and Java and its PEP 440 form in Python", () => {
  const ts = "1.2.3-rc.1"
  checkSdkVersion("rust", ts, ts)
  checkSdkVersion("java", ts, ts)
  checkSdkVersion("python", "1.2.3rc1", ts)
  expect(() => checkSdkVersion("rust", "1.2.3", ts)).toThrow("sdk-version-sync")
  expect(() => checkSdkVersion("java", "1.2.3", ts)).toThrow("sdk-version-sync")
  expect(() => checkSdkVersion("python", ts, ts)).toThrow("sdk-version-sync")
})

test("a crate's tag is not the npm package's", () => {
  expect(crateTag({ name: "kyora", version: "0.4.1" })).toBe("crates/kyora@0.4.1")
})

test("the Go tag names the module directory and preserves the SDK version", () => {
  expect(goTag("0.4.0")).toBe("packages/sdk/go/v0.4.0")
  expect(goTag("1.2.3-beta.1")).toBe("packages/sdk/go/v1.2.3-beta.1")
})

test("Go preflight requires the SDK module path and a major version below 2", async () => {
  const mod = await Bun.file(join(root, "packages/sdk/go/go.mod")).text()
  checkGoModule(mod, "0.4.0")
  checkGoModule(mod, "1.2.3-rc.1")
  expect(() => checkGoModule(mod.replace("sdk/go", "sdk/gone"), "1.0.0")).toThrow("module github.com/kyora-sh/kyora/packages/sdk/go")
  expect(() => checkGoModule("go 1.24.0", "1.0.0")).toThrow("module")
  expect(() => checkGoModule(mod, "2.0.0-rc.1")).toThrow("/v2")
  expect(() => checkGoModule(mod, "10.0.0")).toThrow("/v10")
})

test("the Python SDK's version is @kyora-sh/sdk's, in pyproject.toml and uv.lock", async () => {
  const ts = await Bun.file(join(root, "packages/sdk/typescript/package.json")).json()
  expect(pyprojectVersion(await Bun.file(join(root, "packages/sdk/python/pyproject.toml")).text())).toBe(pep440(ts.version))
  expect(lockVersion(await Bun.file(join(root, "packages/sdk/python/uv.lock")).text(), "kyora")).toBe(pep440(ts.version))
})

test("semver versions map to PEP 440, and a prerelease with no PEP 440 form is refused", () => {
  expect(pep440("1.2.3")).toBe("1.2.3")
  expect(pep440("1.2.3-alpha.0")).toBe("1.2.3a0")
  expect(pep440("1.2.3-beta.2")).toBe("1.2.3b2")
  expect(pep440("1.2.3-rc.10")).toBe("1.2.3rc10")
  for (const version of ["1.2.3-next.0", "1.2.3-rc", "1.2.3+build", "1.2"]) expect(() => pep440(version)).toThrow(`${version} has no PEP 440 form`)
})

test("the Python SDK's tag never collides with the npm package kyora's", () => {
  expect(pypiTag("0.2.0")).toBe("pypi/kyora@0.2.0")
  expect(pypiTag("0.2.0")).not.toBe("kyora@0.2.0")
})

const pyproject = `[project]
name = "kyora"
version = "0.0.0"
dependencies = ["httpx>=0.27"]

[project.urls]
Homepage = "https://kyora.sh"
Repository = "https://github.com/kyora-sh/kyora"

[tool.hatch.version]
version = "ignored"
`

test("the version sync rewrites only the [project] version", () => {
  expect(pyprojectVersion(pyproject)).toBe("0.0.0")
  const synced = withPyprojectVersion(pyproject, "1.2.3rc1")
  expect(pyprojectVersion(synced)).toBe("1.2.3rc1")
  expect(synced).toBe(pyproject.replace('version = "0.0.0"', 'version = "1.2.3rc1"'))
  expect(() => withPyprojectVersion('[tool.x]\nversion = "1"\n', "1.2.3")).toThrow("no [project] version")
})

test("the version sync rewrites only the project's own uv.lock entry", () => {
  const lock = `version = 1

[[package]]
name = "httpx"
version = "0.28.1"
source = { registry = "https://pypi.org/simple" }

[[package]]
name = "kyora"
version = "0.0.0"
source = { editable = "." }
dependencies = [
    { name = "httpx" },
]
`
  const synced = withLockVersion(lock, "kyora", "1.2.3")
  expect(lockVersion(synced, "kyora")).toBe("1.2.3")
  expect(synced).toBe(lock.replace('version = "0.0.0"', 'version = "1.2.3"'))
  expect(() => lockVersion(lock, "httpx")).toThrow("uv.lock has 0 editable entries for httpx")
})

test("the build records its commit as the Source project URL, which PyPI keeps", () => {
  const stamped = withSourceCommit(pyproject, sha)
  expect(stamped).toContain(`[project.urls]\nSource = "https://github.com/kyora-sh/kyora/tree/${sha}"\nHomepage = "https://kyora.sh"`)
  expect(withSourceCommit(withSourceCommit(pyproject, "f".repeat(40)), sha)).toBe(stamped)
  expect(withSourceCommit('[project]\nname = "kyora"\n', sha)).toBe(`[project]\nname = "kyora"\n\n[project.urls]\nSource = "https://github.com/kyora-sh/kyora/tree/${sha}"\n`)
  expect(sourceCommit({ Source: `https://github.com/kyora-sh/kyora/tree/${sha}` })).toBe(sha)
  for (const urls of [null, undefined, {}, { Source: "https://github.com/kyora-sh/kyora" }, { Source: `https://github.com/someone/kyora/tree/${sha}` }]) {
    expect(sourceCommit(urls)).toBeUndefined()
  }
})

test("a wheel is checked for its name, version, commit and repository", () => {
  const metadata = (fields: string[]) => `Metadata-Version: 2.4\n${fields.join("\n")}\n\n# kyora\n\nName: kyora\n`
  const good = ["Name: kyora", "Version: 1.2.3", `Project-URL: Source, https://github.com/kyora-sh/kyora/tree/${sha}`, "Project-URL: Repository, https://github.com/kyora-sh/kyora"]
  expect(metadataProblems(metadata(good), "1.2.3", sha)).toEqual([])
  expect(metadataProblems(metadata(good.slice(1)), "1.2.3", sha)).toEqual(["not named kyora"])
  expect(metadataProblems(metadata(good), "1.2.4", sha)).toEqual(["not version 1.2.4"])
  expect(metadataProblems(metadata(good), "1.2.3", "f".repeat(40))).toEqual([`no Source project URL for ${"f".repeat(40)}`])
  expect(metadataProblems(metadata([...good.slice(0, 3), "Project-URL: Repository, https://github.com/kyora-sh/kyora-platform"]), "1.2.3", sha)).toEqual([
    "Repository project URL is not github.com/kyora-sh/kyora",
  ])
})

const pypiJson = (files: string[]) => ({
  info: { project_urls: { Source: `https://github.com/kyora-sh/kyora/tree/${sha}` } },
  urls: files.map(filename => ({ filename, packagetype: filename.endsWith(".whl") ? "bdist_wheel" : "sdist" })),
})

test("an upload interrupted after the wheel is not published: the sdist is rebuilt from the wheel's commit, and nothing is tagged yet", () => {
  const release = pypiRelease(pypiJson(["kyora-1.2.3-py3-none-any.whl"]))
  expect(pypiProgress("1.2.3", false, release)).toEqual({ uploaded: ["kyora-1.2.3-py3-none-any.whl"], missing: ["kyora-1.2.3.tar.gz"], published: false, partial: true })
  expect(sourceCommit(release.projectUrls)).toBe(sha)
  expect(pypiProgress("1.2.3", false, pypiRelease(pypiJson(["kyora-1.2.3.tar.gz"])))).toMatchObject({ missing: ["kyora-1.2.3-py3-none-any.whl"], published: false, partial: true })
})

test("with a list of wheels a version publishes one for each Python on each platform, and the sdist", () => {
  const wheels = { pythons: [{ tag: "cp315-abi3.abi3t" }, { tag: "cp310-abi3" }], platforms: [{ tag: "win_arm64" }, { tag: "musllinux_1_2_x86_64" }] }
  const files = ["cp310-abi3-musllinux_1_2_x86_64", "cp310-abi3-win_arm64", "cp315-abi3.abi3t-musllinux_1_2_x86_64", "cp315-abi3.abi3t-win_arm64"].map(tags => `kyora-1.2.3-${tags}.whl`)
  expect(pypiFiles("1.2.3", wheels)).toEqual([...files, "kyora-1.2.3.tar.gz"])
  expect(pypiFiles("1.2.3")).toEqual(["kyora-1.2.3-py3-none-any.whl", "kyora-1.2.3.tar.gz"])
  expect(pypiProgress("1.2.3", false, pypiRelease(pypiJson(files)), wheels)).toEqual({ uploaded: files, missing: ["kyora-1.2.3.tar.gz"], published: false, partial: true })
  expect(pypiProgress("1.2.3", false, pypiRelease(pypiJson([...files, "kyora-1.2.3.tar.gz"])), wheels)).toMatchObject({ missing: [], published: true })
})

test("a version is published only with both files on PyPI, or once tagged", () => {
  const both = pypiRelease(pypiJson(["kyora-1.2.3-py3-none-any.whl", "kyora-1.2.3.tar.gz"]))
  expect(pypiProgress("1.2.3", false, both)).toEqual({ uploaded: ["kyora-1.2.3-py3-none-any.whl", "kyora-1.2.3.tar.gz"], missing: [], published: true, partial: false })
  expect(pypiProgress("1.2.3", false, undefined)).toEqual({ uploaded: [], missing: ["kyora-1.2.3-py3-none-any.whl", "kyora-1.2.3.tar.gz"], published: false, partial: false })
  expect(pypiProgress("1.2.3", false, pypiRelease(pypiJson(["kyora-1.2.2.tar.gz"])))).toMatchObject({ published: false, partial: false })
  expect(pypiProgress("1.2.3", true, undefined)).toMatchObject({ missing: [], published: true, partial: false })
})

test("after npm succeeds and PyPI fails, only missing release work remains", () => {
  const published = npmPublished("published", false)
  expect(published).toBe(true)
  expect(needsRelease({ published, tagged: true, released: true })).toBe(false)
  expect(needsRelease({ published, tagged: false, released: false })).toBe(true)

  const wheel = "kyora-0.3.0-py3-none-any.whl"
  const sdist = "kyora-0.3.0.tar.gz"
  expect(pypiProgress("0.3.0", false).missing).toEqual([wheel, sdist])
  for (const [first, remaining] of [[wheel, sdist], [sdist, wheel]] as const) {
    const partial = pypiRelease(pypiJson([first]))
    expect(pypiProgress("0.3.0", false, partial).missing).toEqual([remaining])
    expect(sourceCommit(partial.projectUrls)).toBe(sha)
  }
  expect(pypiProgress("0.3.0", false, pypiRelease(pypiJson([wheel, sdist]))).missing).toEqual([])
})

test("the Java pom and both install snippets follow @kyora-sh/sdk", async () => {
  const { version } = await Bun.file(join(root, "packages/sdk/typescript/package.json")).json()
  const pom = await Bun.file(join(root, "packages/sdk/java/pom.xml")).text()
  const readme = await Bun.file(join(root, "packages/sdk/java/README.md")).text()
  expect(pomVersion(pom)).toBe(version)
  expect(pomCommit(pom)).toBe("HEAD")
  expect(pomVersion(readme)).toBe(version)
  expect(readme).toContain(`implementation("sh.kyora:kyora-sdk:${version}")`)
  const synced = withJavaReadmeVersion(readme, "1.2.3-rc.1")
  expect(pomVersion(synced)).toBe("1.2.3-rc.1")
  expect(synced).toContain('implementation("sh.kyora:kyora-sdk:1.2.3-rc.1")')
})

test("version sync preserves parent, dependency and plugin versions in the pom", () => {
  const coordinate = "<groupId>sh.kyora</groupId><artifactId>kyora-sdk</artifactId><version>0.0.0</version>"
  const pom = `<project><parent><version>1</version></parent>${coordinate}
    <dependencies><dependency><version>2</version></dependency></dependencies>
    <build><plugins><plugin><version>3</version></plugin></plugins></build></project>`
  expect(withPomVersion(pom, "1.2.3-rc.1")).toBe(pom.replace("0.0.0", "1.2.3-rc.1"))
  expect(() => withPomVersion(pom.replace(coordinate, ""), "1.2.3")).toThrow("no sh.kyora:kyora-sdk version")
})

test("a missing Maven tag goes on the commit in the published pom's scm tag", () => {
  const name = mavenTag("1.2.3-rc.1")
  expect(name).toBe("maven/kyora-sdk@1.2.3-rc.1")
  const pom = "<project><configuration><tag>other</tag></configuration><scm><tag>HEAD</tag></scm></project>"
  const stamped = withPomCommit(pom, sha)
  expect(stamped).toBe(pom.replace("HEAD", sha))
  expect(publishedCommit(name, pomCommit(stamped), "scm")).toBe(sha)
  expect(() => publishedCommit(name, pomCommit(pom), "scm")).toThrow("names no commit")
  expect(() => withPomCommit("<project><tag>HEAD</tag></project>", sha)).toThrow("no scm tag")
})

test("Maven uploads the jars and all checksums before the pom", () => {
  const base = "sh/kyora/kyora-sdk/1.2.3/kyora-sdk-1.2.3"
  const files = mavenFiles("1.2.3")
  expect(files.at(-1)).toBe(`${base}.pom`)
  const artifacts = [".pom", ".jar", "-sources.jar", "-javadoc.jar"]
  expect(files.sort()).toEqual(artifacts.flatMap(file => ["", ".md5", ".sha1", ".sha256", ".sha512"].map(ext => base + file + ext)).sort())
})

test("Maven checksums contain only the lowercase hex digest of the bytes", () => {
  expect(mavenChecksums(new Uint8Array([97, 98, 99]))).toEqual({
    md5: "900150983cd24fb0d6963f7d28e17f72",
    sha1: "a9993e364706816aba3e25717850c26c9cd0d89d",
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    sha512: "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
  })
})

const now = new Date("2026-01-02T03:04:05.678+01:00")

test("the first Maven version sets latest, release and a UTC timestamp", () => {
  const xml = mavenMetadata(undefined, "0.9.0", now)!
  expect(mavenVersions(xml)).toEqual(["0.9.0"])
  expect(xml).toContain("<groupId>sh.kyora</groupId>")
  expect(xml).toContain("<artifactId>kyora-sdk</artifactId>")
  expect(xml).toContain("<latest>0.9.0</latest>")
  expect(xml).toContain("<release>0.9.0</release>")
  expect(xml).toContain("<lastUpdated>20260102020405</lastUpdated>")
})

test("Maven lists 0.10.0 after 0.9.0 and leaves an already listed version untouched", () => {
  const first = mavenMetadata(undefined, "0.9.0", now)
  const second = mavenMetadata(first, "0.10.0", now)!
  expect(mavenVersions(second)).toEqual(["0.9.0", "0.10.0"])
  expect(second).toContain("<latest>0.10.0</latest>")
  expect(second).toContain("<release>0.10.0</release>")
  expect(mavenMetadata(second, "0.9.0", new Date(0))).toBeUndefined()
})

test("a Maven prerelease can be latest but never release, even when published first", () => {
  const first = mavenMetadata(undefined, "1.0.0-rc.10", now)!
  expect(first).not.toContain("<release>")
  const stable = mavenMetadata(first, "0.9.0", now)
  const xml = mavenMetadata(stable, "1.0.0-rc.2", now)!
  expect(mavenVersions(xml)).toEqual(["0.9.0", "1.0.0-rc.2", "1.0.0-rc.10"])
  expect(xml).toContain("<latest>1.0.0-rc.10</latest>")
  expect(xml).toContain("<release>0.9.0</release>")
})
