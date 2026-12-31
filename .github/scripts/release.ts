// Release steps for .github/workflows/release.yml.
//   npm-preflight    public workspace packages whose version is not on npm: build, pack, check, npm publish --dry-run
//   npm-publish      the same packages: pack, publish with provenance for public sources, tag and create a GitHub release
//   addons-plan      whether to build the addons of @kyora-sh/sdk: when it is released with a package for each platform
//                    (packages/sdk/typescript/native/platforms.json) and npm lacks one of them or the SDK.
//                    npm-preflight and npm-publish then take all of them from dist/node-packages, the platforms first
//                    and the SDK only once npm shows all of them. A version that another commit began is left to that
//                    commit's run
//   cli-preflight    npm's kyora and its platform packages, when one of them, the tag or the GitHub release is missing
//   cli-publish      the same: npm publish the packed tarballs, the platforms first and kyora only once npm shows all of
//                    them, then, once npm shows kyora, tag cli-v<version> and create the GitHub release with the
//                    archives, SHA256SUMS and the install scripts
//   crates-preflight publishable crates whose version is not on crates.io: cargo publish --dry-run
//   crates-publish   the same crates: cargo publish, then tag
//   go-preflight     the Go SDK when its module tag is missing: check the module path and major version, build and vet
//   go-publish       tag HEAD and request the version from the Go module proxy
//   sdk-version-sync sets the Python, Rust and Java SDK versions and the addon's from @kyora-sh/sdk and the native CLI's from kyora, run by version-packages
//   pypi-plan        the commit to build the Python SDK's wheels from, when PyPI lacks files of a version with a wheel
//                    per platform (packages/sdk/python/wheels/platforms.json)
//   pypi-stamp       records HEAD in pyproject.toml, for the jobs that build those wheels
//   pypi-preflight   the Python SDK, when PyPI lacks one of its version's files: uv build, twine check; wheels per
//                    platform come from dist/python-wheels, and all of them have to be there
//   pypi-build       the same: the missing files into packages/sdk/python/dist for the publish action, built from the
//                    commit an interrupted upload came from
//   pypi-finish      once PyPI shows every file: tag and create a GitHub release
//   maven-preflight  the Java SDK when its pom is missing: package the jars, pom and checksums for upload
//   maven-publish    upload the staged files, update maven-metadata.xml and tag
// Preflights write the pending count to $GITHUB_OUTPUT. Publish steps check every package before publishing any.
// A version published by an earlier run but left without its tag or GitHub release is finished on the next run:
// its tag goes on the commit the registry says it was built from (npm's gitHead, crates' .cargo_vcs_info.json,
// the Python SDK's Source project URL, the Java SDK's pom scm tag).
import { $ } from "bun"
import { appendFile, copyFile, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { SDK, addonPackages, listed } from "../../packages/sdk/typescript/native/scripts/pack"
import { platformPackages, tarballName } from "../../packages/vms/native/scripts/pack"

const root = join(import.meta.dir, "../..")
$.cwd(root)

type Pkg = { dir: string; name: string; version: string; isNew: boolean; published: boolean }

/** a version still has release work: unpublished, or published without its tag or (npm only) its GitHub release */
export const needsRelease = (state: { published: boolean; tagged: boolean; released: boolean }) => !state.published || !state.tagged || !state.released

/** a tag goes on only after a publish, so a tagged version npm does not show yet is registry lag, not a version to publish again */
export const npmPublished = (state: string, tagged: boolean) => state === "published" || tagged

/** npm publish exiting 0 means npm took the version from this run; after a failure only a registry that already shows it counts */
export function publishOutcome(exitCode: number, state?: string): "ours" | "theirs" | "failed" {
  if (exitCode === 0) return "ours"
  return state === "published" ? "theirs" : "failed"
}

/** package.json text with the commit it is packed from as gitHead, which npm keeps in the registry's metadata */
export function withGitHead(packageJson: string, commit: string): string {
  return `${JSON.stringify({ ...JSON.parse(packageJson), gitHead: commit }, null, 2)}\n`
}

/** the commit cargo recorded in a .crate's .cargo_vcs_info.json */
export function vcsInfoCommit(text: string): string | undefined {
  try {
    const sha = JSON.parse(text)?.git?.sha1
    return typeof sha === "string" ? sha : undefined
  } catch {
    return undefined
  }
}

/** a full commit sha, or an error saying how to tag by hand: never a guess */
export function publishedCommit(name: string, commit: string | undefined, source: string): string {
  if (commit && /^[0-9a-f]{40}$/.test(commit)) return commit
  throw new Error(`${name}: ${source} names no commit, so its tag cannot be placed; tag the commit it was published from by hand: git tag ${name} <sha> && git push origin refs/tags/${name}`)
}

const head = async () => (await $`git rev-parse HEAD`.quiet().text()).trim()

async function output(key: string, value: string) {
  if (Bun.env.GITHUB_OUTPUT) await appendFile(Bun.env.GITHUB_OUTPUT, `${key}=${value}\n`)
  console.log(`${key}=${value}`)
}

async function summary(line: string) {
  if (Bun.env.GITHUB_STEP_SUMMARY) await appendFile(Bun.env.GITHUB_STEP_SUMMARY, `${line}\n`)
  console.log(line)
}

async function retry<T>(what: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= attempts) throw error
      console.warn(`${what} failed (attempt ${attempt}), retrying: ${error instanceof Error ? error.message : error}`)
      await Bun.sleep(5_000 * attempt)
    }
  }
}

/** "published", "free" (the package exists, this version doesn't) or "new" (no such package); env changes what npm is run with */
async function npmState(name: string, version: string, env: Record<string, string> = {}) {
  return retry(`npm view ${name}`, async () => {
    const view = await $`npm view ${`${name}@${version}`} version --prefer-online`.env({ ...Bun.env, ...env }).quiet().nothrow()
    if (view.exitCode === 0 && view.stdout.toString().trim()) return "published"
    if (view.exitCode !== 0 && !/E404/.test(view.stderr.toString())) throw new Error(view.stderr.toString().trim() || `npm view exited ${view.exitCode}`)
    // the version is missing (npm answers that with an empty result or E404): does the package exist?
    const pkg = await $`npm view ${name} name --prefer-online`.env({ ...Bun.env, ...env }).quiet().nothrow()
    if (pkg.exitCode === 0 && pkg.stdout.toString().trim()) return "free"
    if (pkg.exitCode !== 0 && /E404/.test(pkg.stderr.toString())) return "new"
    throw new Error(pkg.stderr.toString().trim() || `npm view exited ${pkg.exitCode}`)
  })
}

const CLI_NAME = "kyora"
const CLI_DIR = join(root, "packages/vms/cli")

/** public packages other than the CLI whose version is not on npm, or is but has no tag or GitHub release yet (a run that stopped after publishing) */
async function pendingPackages(): Promise<Pkg[]> {
  const pending: Pkg[] = []
  for await (const file of new Bun.Glob("packages/*/*/package.json").scan({ cwd: root })) {
    const pkg = await Bun.file(join(root, file)).json()
    if (pkg.private || pkg.name === CLI_NAME) continue
    const state = await npmState(pkg.name, pkg.version)
    const name = `${pkg.name}@${pkg.version}`
    const isTagged = await tagged(name)
    const published = npmPublished(state, isTagged)
    const entry = { dir: join(root, dirname(file)), name: pkg.name, version: pkg.version, isNew: state === "new" && !published, published }
    const isReleased = isTagged && (await released(name))
    if (needsRelease({ published: entry.published, tagged: isTagged, released: isReleased })) pending.push(entry)
  }
  return pending.sort((a, b) => a.name.localeCompare(b.name))
}

export function releasePolicy(visibility: string) {
  if (visibility === "public") return { provenance: "true", flag: "--provenance" }
  if (visibility === "private") return { provenance: "false", flag: "--no-provenance" }
  throw new Error("Cannot determine repository visibility for publication")
}

const repositoryPolicy = async () => releasePolicy((await $`gh api repos/kyora-sh/kyora --jq .visibility`.quiet().text()).trim())

/** builds the package with turbo and packs it with bun, which rewrites workspace: ranges; the manifest records this commit as gitHead */
async function pack(pkg: Pkg, commit: string, policy: ReturnType<typeof releasePolicy>) {
  await $`bunx turbo run build --filter=${pkg.name}`
  const out = await mkdtemp(join(tmpdir(), "kyora-pack-"))
  const manifestFile = join(pkg.dir, "package.json")
  const original = await Bun.file(manifestFile).text()
  await Bun.write(manifestFile, withGitHead(original, commit))
  try {
    await $`bun pm pack --destination ${out}`.cwd(pkg.dir)
  } finally {
    await Bun.write(manifestFile, original)
  }
  const tarballs = (await readdir(out)).filter(file => file.endsWith(".tgz"))
  if (tarballs.length !== 1) throw new Error(`${pkg.name}: expected one tarball, found ${tarballs.length}`)
  const tarball = join(out, tarballs[0]!)
  await packedManifest(tarball, pkg, commit, policy)
  return tarball
}

/** a tarball's package.json, once it is that of this version and commit, and one npm takes under this policy */
async function packedManifest(tarball: string, pkg: Pick<Pkg, "name" | "version">, commit: string, policy: ReturnType<typeof releasePolicy>) {
  const manifest = JSON.parse(await $`tar -xOzf ${tarball} package/package.json`.text())
  if (manifest.name !== pkg.name || manifest.version !== pkg.version) throw new Error(`${pkg.name}: packed ${manifest.name}@${manifest.version}`)
  if (manifest.gitHead !== commit) throw new Error(`${pkg.name}: the packed package.json does not record gitHead ${commit}`)
  if (JSON.stringify(manifest).includes("workspace:")) throw new Error(`${pkg.name}: the packed package.json still has workspace: ranges`)
  // npm lets a package's own publishConfig override the flag and the environment
  if (policy.provenance === "false" && manifest.publishConfig?.provenance) throw new Error(`${pkg.name}: publishConfig asks for provenance, which a private repository cannot give`)
  if (policy.provenance === "true") {
    const repository = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url
    if (!/github\.com[/:]kyora-sh\/kyora(\.git)?$/.test(repository ?? "")) throw new Error(`${pkg.name}: repository must point at github.com/kyora-sh/kyora for provenance`)
  }
  return manifest
}

const SDK_PACKAGES = join(root, "dist/node-packages")

/**
 * What of @kyora-sh/sdk is still to publish when it comes with an addon for each platform: their packages first, the SDK
 * last. Nothing while they are not released, and nothing for a version that was published without them. One version is one
 * build: what another commit began, only that commit's run finishes, and npm's provenance then names the right one.
 */
async function sdkWithAddons() {
  const version = await sdkVersion()
  if (!listed.released || (await tagged(`${SDK}@${version}`))) return undefined
  const platforms = addonPackages(listed).map(({ name }) => name)
  const { missing, isNew, begun } = await packageStates(platforms, SDK, version)
  if (!missing?.length) return undefined
  const commit = await head()
  const from = begun ? await npmCommit({ name: begun, version }) : commit
  return { version, platforms, missing, isNew, commit, elsewhere: from === commit ? undefined : from }
}

/** what node-addons.yml packed and tried, by name, once it is all there and nothing else */
async function sdkTarballs({ version, platforms, commit }: NonNullable<Awaited<ReturnType<typeof sdkWithAddons>>>, policy: ReturnType<typeof releasePolicy>) {
  const tarballs = new Map([...platforms, SDK].map((name) => [name, join(SDK_PACKAGES, tarballName(name, version))]))
  const files = (await readdir(SDK_PACKAGES).catch(() => [])).sort()
  const expected = [...tarballs.values()].map((file) => basename(file)).sort()
  if (!Bun.deepEquals(files, expected)) throw new Error(`${SDK}: packed ${files.join(", ") || "nothing"}, expected ${expected.join(", ")}. Re-run all jobs of the workflow to build them again`)
  for (const [name, tarball] of tarballs) {
    const { optionalDependencies } = await packedManifest(tarball, { name, version }, commit, policy)
    const own = name === SDK ? Object.fromEntries(platforms.map((platform) => [platform, version])) : undefined
    if (!Bun.deepEquals(optionalDependencies, own)) throw new Error(`${name}: the packed package.json has other optionalDependencies: ${JSON.stringify(optionalDependencies)}`)
  }
  return tarballs
}

async function addonsPlan() {
  const sdk = await sdkWithAddons()
  await output("build", String(!!sdk && !sdk.elsewhere))
}

/** the npm packages with work for this run, and what of the SDK's when it comes with addons */
async function npmWork() {
  const pending = await pendingPackages()
  const sdk = await sdkWithAddons()
  if (!sdk?.elsewhere) return { pending, sdk }
  await summary(`- npm: ${SDK}@${sdk.version} is half published from ${sdk.elsewhere}: re-run the release workflow of that commit to finish it. The Rust, Go, Python and Java SDKs wait for that run too`)
  return { pending: pending.filter(({ name }) => name !== SDK), elsewhere: sdk.elsewhere }
}

const prerelease = (version: string) => version.includes("-")

/**
 * npm's tag for a version that git tags as `prefix` and its number. A release that stopped can be finished after the next one is
 * out, and leaves `latest` to that. The git tags say whether it is, as npm can still show the old state.
 */
async function distTag(prefix: string, version: string) {
  const listed = await $`git ls-remote --tags --refs origin ${`refs/tags/${prefix}*`}`.quiet().text()
  const others = listed.split("\n").flatMap((line) => line.split(`refs/tags/${prefix}`).slice(1))
  if (others.some((other) => prerelease(other) === prerelease(version) && Bun.semver.order(version, other) < 0)) return "older"
  return prerelease(version) ? "next" : "latest"
}

async function npmPreflight() {
  const policy = await repositoryPolicy()
  await output("attestations", policy.provenance)
  const { pending, sdk, elsewhere } = await npmWork()
  if (elsewhere) await output("sdk-left-to-another-run", "true")
  const packed = sdk && (await sdkTarballs(sdk, policy))
  const commit = await head()
  for (const pkg of pending) {
    if (sdk && pkg.name === SDK) {
      const channel = await distTag(`${SDK}@`, sdk.version)
      for (const name of sdk.missing) await $`npm publish ${packed!.get(name)!} --dry-run --access public --tag ${channel}`
      await summary(`- npm: ${sdk.version} ready: ${sdk.missing.join(", ")}${sdk.isNew.length ? ` (new packages need NPM_TOKEN for their first publish: ${sdk.isNew.join(", ")})` : ""}`)
      continue
    }
    if (pkg.published) {
      if (!(await tagged(`${pkg.name}@${pkg.version}`))) await npmCommit(pkg)
      await summary(`- npm: ${pkg.name}@${pkg.version} is published but its tag or GitHub release is missing`)
      continue
    }
    const tarball = await pack(pkg, commit, policy)
    await $`npm publish ${tarball} --dry-run --access public --tag ${await distTag(`${pkg.name}@`, pkg.version)}`
    await summary(`- npm: ${pkg.name}@${pkg.version} ready${pkg.isNew ? " (new package: the first publish needs NPM_TOKEN)" : ""}`)
  }
  if (!pending.length) await summary("- npm: nothing to publish")
  await output("npm", String(pending.length))
}

/** the CHANGELOG.md section for one version, for the GitHub release */
async function changelogSection(pkg: Pick<Pkg, "dir" | "name" | "version">) {
  const file = Bun.file(join(pkg.dir, "CHANGELOG.md"))
  if (!(await file.exists())) return `${pkg.name}@${pkg.version}`
  const lines = (await file.text()).split("\n")
  const start = lines.findIndex(line => line.trim() === `## ${pkg.version}`)
  if (start < 0) return `${pkg.name}@${pkg.version}`
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "))
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim() || `${pkg.name}@${pkg.version}`
}

async function tagged(name: string) {
  return (await $`git ls-remote --tags origin ${`refs/tags/${name}`}`.quiet().text()).trim() !== ""
}

/** gh finds a draft too, which is what a run that stopped between two uploads leaves behind */
async function releaseState(name: string) {
  return retry(`gh release view ${name}`, async () => {
    const view = await $`gh release view ${name} --json isDraft`.quiet().nothrow()
    if (view.exitCode === 0) return (JSON.parse(view.stdout.toString()) as { isDraft: boolean }).isDraft ? ("draft" as const) : ("published" as const)
    if (/release not found/i.test(view.stderr.toString())) return "none" as const
    throw new Error(view.stderr.toString().trim() || `gh release view exited ${view.exitCode}`)
  })
}

async function released(name: string) {
  return (await releaseState(name)) !== "none"
}

/** the commit npm recorded for a version this script published */
async function npmCommit(pkg: Pick<Pkg, "name" | "version">) {
  const name = `${pkg.name}@${pkg.version}`
  const gitHead = await retry(`npm view ${name} gitHead`, () => $`npm view ${name} gitHead --prefer-online`.quiet().text())
  return publishedCommit(name, gitHead.trim(), "npm's gitHead")
}

/** the commit cargo recorded in the published .crate */
async function crateCommit(crate: Crate) {
  const name = crateTag(crate)
  const file = join(await mkdtemp(join(tmpdir(), "kyora-crate-")), `${crate.name}-${crate.version}.crate`)
  await retry(`download ${name}`, async () => {
    const response = await fetch(`https://static.crates.io/crates/${crate.name}/${crate.name}-${crate.version}.crate`, { headers: { "user-agent": USER_AGENT } })
    if (!response.ok) throw new Error(`static.crates.io answered ${response.status}`)
    await Bun.write(file, response)
  })
  const info = await $`tar -xOzf ${file} ${`${crate.name}-${crate.version}/.cargo_vcs_info.json`}`.quiet().nothrow()
  return publishedCommit(name, info.exitCode === 0 ? vcsInfoCommit(info.stdout.toString()) : undefined, "the crate's .cargo_vcs_info.json")
}

/** tags the commit the version was published from (looked up only when the tag is missing), with a GitHub release when given notes */
async function tag(name: string, commit: () => Promise<string>, version: string, notes?: string, assets: string[] = []) {
  if (!(await tagged(name))) {
    await $`git tag ${name} ${await commit()}`
    await $`git push origin ${`refs/tags/${name}`}`
  }
  if (notes === undefined || (await released(name))) return
  const flags = prerelease(version) ? ["--prerelease", "--latest=false"] : []
  // with files to upload, gh keeps the release a draft until all of them are there
  await $`gh release create ${name} ${assets} --title ${name} --notes ${notes} --verify-tag ${flags}`
}

/** publishes one tarball; "ours" when npm took it from this run */
async function publishTarball(name: string, version: string, tarball: string, channel: string, policy: ReturnType<typeof releasePolicy>) {
  return retry(`publish ${name}`, async () => {
    const publish = await $`NPM_CONFIG_PROVENANCE=${policy.provenance} npm publish ${tarball} --access public ${policy.flag} --tag ${channel}`.nothrow()
    const outcome = publishOutcome(publish.exitCode, publish.exitCode === 0 ? undefined : await npmState(name, version))
    if (outcome === "failed") throw new Error(`npm publish exited ${publish.exitCode}`)
    return outcome
  })
}

async function npmPublish() {
  const policy = await repositoryPolicy()
  const { pending, sdk, elsewhere } = await npmWork()
  const needToken = new Set([...pending.filter(pkg => pkg.isNew).map(pkg => pkg.name), ...(sdk?.isNew ?? [])])
  const toPublish = pending.filter(pkg => !pkg.published)
  if (needToken.size && !Bun.env.NODE_AUTH_TOKEN) throw new Error(`new packages need NPM_TOKEN for their first publish: ${[...needToken].join(", ")}`)
  const commit = await head()
  const tarballs = sdk ? await sdkTarballs(sdk, policy) : new Map<string, string>()
  for (const pkg of toPublish) if (!tarballs.has(pkg.name)) tarballs.set(pkg.name, await pack(pkg, commit, policy))
  const channels = new Map<string, string>()
  for (const { name, version } of sdk ? [{ name: SDK, version: sdk.version }, ...toPublish] : toPublish) if (!channels.has(name)) channels.set(name, await distTag(`${name}@`, version))
  if (sdk) {
    for (const name of sdk.missing.filter(name => name !== SDK)) {
      await publishOrSay("npm", name, sdk.version, tarballs.get(name)!, channels.get(SDK)!, policy)
      await summary(`- npm: published ${name}@${sdk.version}`)
    }
    // an install that finds the SDK and not its addon would write that into a lockfile
    await shown("npm", sdk.platforms, sdk.version)
    for (const name of sdk.platforms) {
      const from = await npmCommit({ name, version: sdk.version })
      if (from !== sdk.commit) throw new Error(`${name}@${sdk.version} on npm is from ${from}, the SDK from ${sdk.commit}: one version is one build, so release a new one`)
    }
  }
  // published by this run's npm publish, so from this commit; anything else is looked up on npm
  const ours = new Set<string>()
  for (const pkg of toPublish) {
    if ((await publishTarball(pkg.name, pkg.version, tarballs.get(pkg.name)!, channels.get(pkg.name)!, policy)) === "ours") ours.add(pkg.name)
    await summary(`- npm: published ${pkg.name}@${pkg.version}`)
  }
  for (const pkg of pending) await tag(`${pkg.name}@${pkg.version}`, async () => (ours.has(pkg.name) ? commit : npmCommit(pkg)), pkg.version, await changelogSection(pkg))
  // nothing later in the release installs these packages, so registry lag (minutes at times) only warns
  for (const pkg of toPublish) {
    const visible = await retry(`npm view ${pkg.name}@${pkg.version}`, async () => {
      if ((await npmState(pkg.name, pkg.version)) !== "published") throw new Error("not visible yet")
    }, 3).then(() => true, () => false)
    if (!visible) console.log(`::warning::${pkg.name}@${pkg.version} is published and tagged but not visible on npm yet; npm can take several minutes`)
  }
  // the jobs of the other SDKs go on when this one succeeds
  if (elsewhere) throw new Error(`${SDK} is left to the run of ${elsewhere}`)
  if (!pending.length) await summary("- npm: nothing to publish")
}

/** the CLI's tag, which `kyora update` and the install scripts look for */
export const cliTag = (version: string) => `cli-v${version}`

/**
 * What is still to publish of a package that comes with one for each platform, in order: itself last, so whoever gets it
 * finds its platform's. On npm with none of them it is a version from before there were any, with nothing left to do.
 * With some of them it is a release npm took and does not show in full: the rest is still to publish.
 */
export function platformsPending(platforms: string[], main: string, published: Record<string, boolean>): string[] | undefined {
  const missing = [...platforms, main].filter((name) => !published[name])
  return published[main] && missing.length && !platforms.some((name) => published[name]) ? undefined : missing
}

/** that, as npm shows it, with the names npm doesn't know at all, and one it has: that names the commit this version is built from */
async function packageStates(platforms: string[], main: string, version: string) {
  const states: Record<string, string> = {}
  for (const name of [...platforms, main]) states[name] = await npmState(name, version)
  const missing = platformsPending(platforms, main, Object.fromEntries(Object.entries(states).map(([name, state]) => [name, state === "published"])))
  return { missing, isNew: (missing ?? []).filter((name) => states[name] === "new"), begun: Object.keys(states).find((name) => states[name] === "published") }
}

async function cliState() {
  const { version } = await Bun.file(join(CLI_DIR, "package.json")).json()
  const { missing, isNew, begun } = await packageStates(platformPackages, CLI_NAME, version)
  const name = cliTag(version)
  const release = missing && (await releaseState(name))
  const unfinished = missing !== undefined && (missing.length > 0 || release !== "published")
  // one version is one build: what another commit began, only that commit's run finishes
  const from = unfinished && begun ? await npmCommit({ name: begun, version }) : undefined
  const elsewhere = from && from !== (await head()) ? from : undefined
  const pending = unfinished && !elsewhere
  return { version, name, missing: missing ?? [], isNew, pending, elsewhere, draft: release === "draft" }
}

async function cliPreflight() {
  const { version, name, missing, isNew, pending, elsewhere } = await cliState()
  if (elsewhere) await summary(`- cli: ${version} is half published from ${elsewhere}: re-run the release workflow of that commit to finish it`)
  else if (!pending) await summary("- cli: nothing to publish")
  else await summary(`- cli: ${version} ready: ${[...missing, name].join(", ")}${isNew.length ? " (new packages: the first publish needs NPM_TOKEN)" : ""}`)
  await output("cli", pending ? "1" : "0")
}

const SHOWN_WAIT = (Number(Bun.env.KYORA_RELEASE_SHOWN_WAIT) || 600) * 1000

/**
 * npm can take a publish and hold the version back, staged for an approval. So whatever needs a version waits until npm
 * shows it, asked without this run's credentials, as anyone would ask: kyora and @kyora-sh/sdk for their platform
 * packages, whichever run published them, and the tag for kyora.
 */
async function shown(step: "cli" | "npm", names: string[], version: string) {
  const until = Date.now() + SHOWN_WAIT
  for (let hidden = names; ; ) {
    const last = Date.now() >= until
    const states = await Promise.all(hidden.map((name) => npmState(name, version, { NODE_AUTH_TOKEN: "" }).catch(() => "unknown")))
    for (const [at, name] of hidden.entries()) if (states[at] === "published") await summary(`- ${step}: ${name}@${version} is on npm`)
    hidden = hidden.filter((_, at) => states[at] !== "published")
    if (!hidden.length) return
    if (last) {
      const line = `npm took ${hidden.map((name) => `${name}@${version}`).join(", ")} and does not show ${hidden.length > 1 ? "them" : "it"} after ${SHOWN_WAIT / 1000} s: the release is not finished. If a version is staged on npmjs.com, approve it; then re-run this job`
      await summary(`- ${step}: ${line}`)
      throw new Error(line)
    }
    await Bun.sleep(Math.min(10_000, SHOWN_WAIT / 4))
  }
}

/** publishes a tarball that `shown` waits for; npm refuses a version it already holds back, so a failure gets a line that says so */
async function publishOrSay(step: "cli" | "npm", pkg: string, version: string, file: string, channel: string, policy: ReturnType<typeof releasePolicy>) {
  await publishTarball(pkg, version, file, channel, policy).catch(async (error) => {
    await summary(`- ${step}: the publish of ${pkg}@${version} failed and npm does not show it. If the version is staged on npmjs.com, approve it; then re-run this job`)
    throw error
  })
}

async function cliPublish(archives: string, tarballs: string) {
  const policy = await repositoryPolicy()
  const { version, name, missing, isNew, pending, draft } = await cliState()
  if (!pending) return summary("- cli: nothing to publish")
  if (isNew.length && !Bun.env.NODE_AUTH_TOKEN) throw new Error(`new packages need NPM_TOKEN for their first publish: ${isNew.join(", ")}`)
  const files = missing.map((pkg) => [pkg, join(tarballs, tarballName(pkg, version))] as const)
  const channel = await distTag(cliTag(""), version)
  for (const [, file] of files) await $`npm publish ${file} --dry-run --access public --tag ${channel}`
  for (const [pkg, file] of files.filter(([pkg]) => pkg !== CLI_NAME)) await publishOrSay("cli", pkg, version, file, channel, policy)
  await shown("cli", platformPackages, version)
  for (const [pkg, file] of files.filter(([pkg]) => pkg === CLI_NAME)) await publishOrSay("cli", pkg, version, file, channel, policy)
  await shown("cli", [CLI_NAME], version)
  const install = ["install.sh", "install.ps1"].map((script) => join(root, "packages/vms/native", script))
  const assets = (await readdir(archives)).filter((file) => file.startsWith("kyora-") || file === "SHA256SUMS").map((file) => join(archives, file))
  if (draft) await $`gh release delete ${name} --yes`
  await tag(name, head, version, await changelogSection({ dir: CLI_DIR, name: CLI_NAME, version }), [...assets, ...install])
  await summary(`- cli: released ${name}`)
}

type Crate = { name: string; version: string; published: boolean }

/** a crate's tag: the npm package kyora already tags kyora@<version> */
export const crateTag = (crate: { name: string; version: string }) => `crates/${crate.name}@${crate.version}`

const USER_AGENT = "kyora-release (github.com/kyora-sh/kyora)"

/** crates.io answers 200 for a published version and 404 otherwise */
async function crateVersionPublished(crate: Crate) {
  return retry(`crates.io ${crate.name}`, async () => {
    const response = await fetch(`https://crates.io/api/v1/crates/${crate.name}/${crate.version}`, { headers: { "user-agent": USER_AGENT } })
    if (response.status === 200) return true
    if (response.status === 404) return false
    throw new Error(`crates.io answered ${response.status}`)
  })
}

async function pendingCrates() {
  const metadata = JSON.parse(await $`cargo metadata --no-deps --format-version 1 --locked`.quiet().text())
  // publish = false shows as an empty list; null means any registry
  const publishable: Crate[] = metadata.packages.filter((pkg: { publish: string[] | null }) => pkg.publish === null || pkg.publish.includes("crates-io"))
  if (!publishable.length) throw new Error("no crate is publishable: set publish and versions in Cargo.toml before turning crates on")
  // as with npm: unpublished, or published without a tag
  const pending: Crate[] = []
  for (const crate of publishable) {
    if (crate.name === RUST_NAME) checkSdkVersion("rust", crate.version, await sdkVersion())
    const published = await crateVersionPublished(crate)
    if (!published || !(await tagged(crateTag(crate)))) pending.push({ name: crate.name, version: crate.version, published })
  }
  return pending
}

const packageArgs = (crates: Crate[]) => crates.flatMap(crate => ["-p", crate.name])

async function cratesPreflight() {
  const pending = await pendingCrates()
  const toPublish = pending.filter(crate => !crate.published)
  if (toPublish.length) await $`cargo publish --dry-run --locked ${packageArgs(toPublish)}`
  for (const crate of pending) await summary(`- crates: ${crate.name}@${crate.version} ${crate.published ? "is published but not tagged yet" : "ready"}`)
  if (!pending.length) await summary("- crates: nothing to publish")
  await output("crates", String(pending.length))
}

async function cratesPublish() {
  const pending = await pendingCrates()
  if (!pending.length) return summary("- crates: nothing to publish")
  const toPublish = pending.filter(crate => !crate.published)
  if (toPublish.length && !Bun.env.CARGO_REGISTRY_TOKEN) throw new Error("CARGO_REGISTRY_TOKEN is unset")
  const commit = await head()
  // when cargo succeeds it published every crate it was given from this commit; anything else is looked up on crates.io
  let ours = false
  try {
    // cargo publishes them in dependency order and waits for each to be available before the next
    if (toPublish.length) await $`cargo publish --locked ${packageArgs(toPublish)}`
    ours = true
  } finally {
    // tag whatever reached crates.io, also when cargo stopped part way
    for (const crate of pending) {
      if (!crate.published && !(await crateVersionPublished(crate))) continue
      await tag(crateTag(crate), async () => (ours && !crate.published ? commit : crateCommit(crate)), crate.version)
      await summary(`- crates: published ${crate.name}@${crate.version}`)
    }
  }
}

const RUST_NAME = "kyora"
const GO_PATH = "packages/sdk/go"
const GO_MODULE = `github.com/kyora-sh/kyora/${GO_PATH}`
const PYTHON_DIR = join(root, "packages/sdk/python")
const JAVA_DIR = join(root, "packages/sdk/java")
const POM = join(JAVA_DIR, "pom.xml")
const TS_SDK_DIR = join(root, "packages/sdk/typescript")
const PYPI_NAME = "kyora"
const SOURCE_URL = "https://github.com/kyora-sh/kyora/tree/"

const PEP440_PRE: Record<string, string> = { alpha: "a", a: "a", beta: "b", b: "b", rc: "rc" }

/** the PEP 440 form of a semver version: alpha, beta and rc prereleases map to a, b and rc; anything else has no mapping */
export function pep440(version: string): string {
  const match = /^(\d+\.\d+\.\d+)(?:-(alpha|a|beta|b|rc)\.(\d+))?$/.exec(version)
  if (!match) throw new Error(`${version} has no PEP 440 form: the Python SDK follows @kyora-sh/sdk, so use plain, alpha, beta or rc versions`)
  const [, base, pre, number] = match
  return pre ? `${base}${PEP440_PRE[pre]}${Number(number)}` : base!
}

/** the Python SDK's tag: the npm package kyora already tags kyora@<version> */
export const pypiTag = (version: string) => `pypi/${PYPI_NAME}@${version}`

/** the line range of a TOML table, from its header to the next one */
function tomlTable(lines: string[], header: string) {
  const start = lines.findIndex(line => line.trim() === header)
  if (start < 0) return undefined
  const end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line))
  return { start, end: end < 0 ? lines.length : end }
}

function tomlVersion(text: string, header: string, file: string) {
  const lines = text.split("\n")
  const table = tomlTable(lines, header)
  const index = table ? lines.findIndex((line, i) => i > table.start && i < table.end && /^version\s*=/.test(line)) : -1
  const version = /^version\s*=\s*"([^"]+)"\s*$/.exec(lines[index] ?? "")?.[1]
  if (!version) throw new Error(`${file} has no ${header} version`)
  return { version, withVersion: (next: string) => lines.with(index, `version = "${next}"`).join("\n") }
}

const project = (text: string) => tomlVersion(text, "[project]", "pyproject.toml")
export const pyprojectVersion = (text: string) => project(text).version
export const withPyprojectVersion = (text: string, version: string) => project(text).withVersion(version)

const cargoPackage = (text: string) => tomlVersion(text, "[package]", "Cargo.toml")
export const cargoVersion = (text: string) => cargoPackage(text).version
export const withCargoVersion = (text: string, version: string) => cargoPackage(text).withVersion(version)

const javaCoordinate = /(<groupId>sh\.kyora<\/groupId>\s*<artifactId>kyora-sdk<\/artifactId>\s*<version>)([^<]+)<\/version>/

export function pomVersion(text: string): string {
  const version = javaCoordinate.exec(text)?.[2]
  if (!version) throw new Error("pom.xml has no sh.kyora:kyora-sdk version")
  return version
}

export function withPomVersion(text: string, version: string) {
  pomVersion(text)
  return text.replace(javaCoordinate, `$1${version}</version>`)
}

export function withJavaReadmeVersion(text: string, version: string) {
  return withPomVersion(text, version).replace(/(sh\.kyora:kyora-sdk:)[^"]+"/, `$1${version}"`)
}

function cargoLockEntry(text: string, name: string) {
  const entries = text.split(/(?=^\[\[package\]\]$)/m)
  const matches = entries.filter(entry => entry.startsWith(`[[package]]\nname = "${name}"\n`) && !/^source\s*=/m.test(entry))
  if (matches.length !== 1) throw new Error(`Cargo.lock has ${matches.length} workspace entries for ${name}`)
  const entry = matches[0]!
  const field = tomlVersion(entry, "[[package]]", "Cargo.lock")
  return { version: field.version, withVersion: (next: string) => entries.with(entries.indexOf(entry), field.withVersion(next)).join("") }
}

export const cargoLockVersion = (text: string, name: string) => cargoLockEntry(text, name).version
export const withCargoLockVersion = (text: string, name: string, version: string) => cargoLockEntry(text, name).withVersion(version)

const loaderVersion = /^const VERSION = "([^"]+)"$/m

/** the version of an addon that @kyora-sh/sdk loads, from its src/addon.ts */
export function addonVersion(text: string): string {
  const version = loaderVersion.exec(text)?.[1]
  if (!version) throw new Error("addon.ts has no VERSION")
  return version
}

export function withAddonVersion(text: string, version: string): string {
  addonVersion(text)
  return text.replace(loaderVersion, `const VERSION = "${version}"`)
}

/** the version uv.lock records for the project itself */
export function lockVersion(text: string, name: string): string {
  const matches = [...text.matchAll(/^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"\nsource = \{ editable = "\." \}$/gm)].filter(match => match[1] === name)
  if (matches.length !== 1) throw new Error(`uv.lock has ${matches.length} editable entries for ${name}`)
  return matches[0]![2]!
}

export function withLockVersion(text: string, name: string, version: string): string {
  lockVersion(text, name)
  return text.replace(/^(\[\[package\]\]\nname = "([^"]+)"\nversion = ")[^"]+("\nsource = \{ editable = "\." \})$/gm, (line, before, found, after) => (found === name ? `${before}${version}${after}` : line))
}

/** pyproject.toml text whose Source project URL names the commit it is built from, which PyPI keeps in the version's metadata */
export function withSourceCommit(text: string, commit: string): string {
  const lines = text.split("\n")
  const table = tomlTable(lines, "[project.urls]")
  const line = `Source = "${SOURCE_URL}${commit}"`
  if (!table) return `${text.replace(/\n*$/, "\n")}\n[project.urls]\n${line}\n`
  const body = lines.slice(table.start + 1, table.end).filter(entry => !/^Source\s*=/.test(entry))
  return [...lines.slice(0, table.start + 1), line, ...body, ...lines.slice(table.end)].join("\n")
}

/** the commit in PyPI's Source project URL */
export function sourceCommit(projectUrls: Record<string, string> | null | undefined): string | undefined {
  const url = projectUrls?.Source
  return url?.startsWith(SOURCE_URL) ? url.slice(SOURCE_URL.length) : undefined
}

/** what is wrong with a built wheel's METADATA */
export function metadataProblems(metadata: string, version: string, commit: string): string[] {
  const fields = metadata.split(/\r?\n\r?\n/)[0]!.split(/\r?\n/)
  const has = (line: string) => fields.includes(line)
  const problems: string[] = []
  if (!has(`Name: ${PYPI_NAME}`)) problems.push(`not named ${PYPI_NAME}`)
  if (!has(`Version: ${version}`)) problems.push(`not version ${version}`)
  if (!has(`Project-URL: Source, ${SOURCE_URL}${commit}`)) problems.push(`no Source project URL for ${commit}`)
  if (!fields.some(line => /^Project-URL: Repository, https:\/\/github\.com\/kyora-sh\/kyora(\.git)?$/.test(line))) problems.push("Repository project URL is not github.com/kyora-sh/kyora")
  return problems
}

async function sdkVersion(): Promise<string> {
  return (await Bun.file(join(TS_SDK_DIR, "package.json")).json()).version
}

async function sdkVersionSync() {
  const ts = await sdkVersion()
  const python = pep440(ts)
  const pyproject = join(PYTHON_DIR, "pyproject.toml")
  const uvLock = join(PYTHON_DIR, "uv.lock")
  const manifest = join(root, "packages/sdk/rust/Cargo.toml")
  const cargoLock = join(root, "Cargo.lock")
  const javaReadme = join(JAVA_DIR, "README.md")
  const loader = join(TS_SDK_DIR, "src/addon.ts")
  await Bun.write(loader, withAddonVersion(await Bun.file(loader).text(), ts))
  await Bun.write(pyproject, withPyprojectVersion(await Bun.file(pyproject).text(), python))
  await Bun.write(uvLock, withLockVersion(await Bun.file(uvLock).text(), PYPI_NAME, python))
  await Bun.write(manifest, withCargoVersion(await Bun.file(manifest).text(), ts))
  const cli = (await Bun.file(join(root, "packages/vms/cli/package.json")).json()).version
  const cliManifest = join(root, "packages/vms/native/Cargo.toml")
  await Bun.write(cliManifest, withCargoVersion(await Bun.file(cliManifest).text(), cli))
  await Bun.write(cargoLock, withCargoLockVersion(withCargoLockVersion(await Bun.file(cargoLock).text(), RUST_NAME, ts), "kyora-cli", cli))
  await Bun.write(POM, withPomVersion(await Bun.file(POM).text(), ts))
  await Bun.write(javaReadme, withJavaReadmeVersion(await Bun.file(javaReadme).text(), ts))
  console.log(`${PYPI_NAME}: ${python}, ${RUST_NAME}: ${ts}, kyora-sdk: ${ts} (@kyora-sh/sdk ${ts}), kyora-cli: ${cli} (kyora ${cli})`)
}

export function checkSdkVersion(sdk: "python" | "rust" | "java", version: string, ts: string) {
  if (version !== (sdk === "python" ? pep440(ts) : ts)) throw new Error(`packages/sdk/${sdk} is ${version} but @kyora-sh/sdk is ${ts}: run bun .github/scripts/release.ts sdk-version-sync`)
}

async function lockstepVersion() {
  const ts = await sdkVersion()
  const python = pyprojectVersion(await Bun.file(join(PYTHON_DIR, "pyproject.toml")).text())
  checkSdkVersion("python", python, ts)
  return { ts, python }
}

export const goTag = (version: string) => `${GO_PATH}/v${version}`

export function checkGoModule(mod: string, version: string) {
  const path = /^module[ \t]+(\S+)/m.exec(mod)?.[1]
  if (path !== GO_MODULE) throw new Error(`go.mod must declare module ${GO_MODULE}`)
  const major = version.split(".")[0]
  if (Number(major) >= 2) throw new Error(`Go ${version} requires a /v${major} module path suffix`)
}

async function goPreflight() {
  const version = await sdkVersion()
  const name = goTag(version)
  const pending = !(await tagged(name))
  if (pending) {
    const dir = join(root, GO_PATH)
    checkGoModule(await Bun.file(join(dir, "go.mod")).text(), version)
    await $`GOPROXY=off go build ./...`.cwd(dir)
    await $`GOPROXY=off go vet ./...`.cwd(dir)
    await summary(`- go: ${name} ready`)
  } else await summary("- go: nothing to publish")
  await output("go", pending ? "1" : "0")
}

async function goPublish() {
  const version = await sdkVersion()
  const name = goTag(version)
  await tag(name, head, version)
  await summary(`- go: published ${name}`)
  await retry(`Go proxy ${name}`, async () => {
    const response = await fetch(`https://proxy.golang.org/${GO_MODULE}/@v/v${version}.info`)
    if (!response.ok) throw new Error(`proxy.golang.org answered ${response.status}`)
  }).catch(() => console.log(`::warning::${name} is tagged but not visible on proxy.golang.org yet`))
}

type PypiRelease = { projectUrls?: Record<string, string> | null; files: string[] }

/** the version's project URLs and uploaded file names, from PyPI's JSON API */
export const pypiRelease = (json: { info?: { project_urls?: Record<string, string> | null }; urls?: { filename: string }[] }): PypiRelease => ({
  projectUrls: json.info?.project_urls,
  files: (json.urls ?? []).map(file => file.filename),
})

/** what the Python SDK's wheels are built for: one wheel for each Python on each platform */
export type Wheels = { pythons: { tag: string }[]; platforms: { tag: string }[] }

/** the files a version publishes: the sdist, and one wheel for everything unless there is a list of wheels */
export function pypiFiles(version: string, wheels?: Wheels): string[] {
  const tags = wheels ? wheels.pythons.flatMap(python => wheels.platforms.map(platform => `${python.tag}-${platform.tag}`)) : ["py3-none-any"]
  return [...tags.map(tag => `${PYPI_NAME}-${version}-${tag}.whl`), `${PYPI_NAME}-${version}.tar.gz`].sort()
}

/** PyPI shows a version once its first file is up, so a version is published only with all its files; the tag goes on after that */
export function pypiProgress(version: string, tagged: boolean, release?: PypiRelease, wheels?: Wheels) {
  const files = pypiFiles(version, wheels)
  const uploaded = files.filter(file => release?.files.includes(file))
  const missing = tagged ? [] : files.filter(file => !uploaded.includes(file))
  return { uploaded, missing, published: missing.length === 0, partial: missing.length > 0 && uploaded.length > 0 }
}

/** PyPI answers 200 for a version with any file uploaded and 404 otherwise */
async function pypiInfo(version: string): Promise<PypiRelease | undefined> {
  return retry(`pypi ${PYPI_NAME}`, async () => {
    const response = await fetch(`https://pypi.org/pypi/${PYPI_NAME}/${version}/json`, { headers: { "user-agent": USER_AGENT } })
    if (response.status === 200) return pypiRelease(await response.json())
    if (response.status === 404) return undefined
    throw new Error(`pypi.org answered ${response.status}`)
  })
}

const WHEELS_LIST = "packages/sdk/python/wheels/platforms.json"
const WHEELS_DIR = join(root, "dist/python-wheels")

/** the wheels a commit builds, or undefined where one wheel fits every platform */
async function wheelsAt(commit: string): Promise<Wheels | undefined> {
  if (!(await $`git ls-tree --name-only ${commit} ${WHEELS_LIST}`.quiet().text()).trim()) return undefined
  return JSON.parse(await $`git show ${`${commit}:${WHEELS_LIST}`}`.quiet().text())
}

/** as with npm: unpublished, partly uploaded, or published without its tag or GitHub release; a tagged version PyPI does not show yet is registry lag */
async function pypiState() {
  const { ts, python } = await lockstepVersion()
  const name = pypiTag(python)
  const isTagged = await tagged(name)
  const release = isTagged ? undefined : await pypiInfo(python)
  // an upload that has begun is measured against the files of the commit it came from
  const source = sourceCommit(release?.projectUrls)
  const wheels = isTagged ? undefined : await wheelsAt(source && /^[0-9a-f]{40}$/.test(source) ? source : "HEAD")
  const progress = pypiProgress(python, isTagged, release, wheels)
  if (release && progress.published) publishedCommit(name, source, "PyPI's Source project URL")
  const isReleased = isTagged && (await released(name))
  // a partial upload is finished from the commit its first file was built from, never from HEAD
  const commit = async () => (progress.partial ? publishedCommit(name, source, "PyPI's Source project URL") : head())
  return { ts, version: python, name, wheels, ...progress, commit, pending: needsRelease({ published: progress.published, tagged: isTagged, released: isReleased }) }
}

/** runs fn in a checkout of commit: this one when it is HEAD, a temporary worktree otherwise */
async function atCommit<T>(commit: string, fn: (tree: string) => Promise<T>): Promise<T> {
  if (commit === (await head())) return fn(root)
  const tree = join(await mkdtemp(join(tmpdir(), "kyora-tree-")), "tree")
  await $`git worktree add --detach ${tree} ${commit}`
  try {
    return await fn(tree)
  } finally {
    await $`git worktree remove --force ${tree}`.quiet().nothrow()
  }
}

/** builds the sdist and wheel at commit, recording it as the Source project URL, checks them, then drops the files PyPI already has; a list of wheels means they are built already */
async function pypiBuild({ version, wheels, uploaded }: { version: string; wheels?: Wheels; uploaded: string[] }, commit: string, out: string) {
  await atCommit(commit, async tree => {
    const dir = join(tree, "packages/sdk/python")
    const manifestFile = join(dir, "pyproject.toml")
    const original = await Bun.file(manifestFile).text()
    await Bun.write(manifestFile, withSourceCommit(original, commit))
    try {
      await $`uv build ${wheels ? ["--sdist"] : []} --out-dir ${out}`.cwd(dir)
    } finally {
      await Bun.write(manifestFile, original)
    }
  })
  // uv drops a .gitignore into the out dir; the publish action uploads every file there
  await rm(join(out, ".gitignore"), { force: true })
  if (wheels) for (const file of await readdir(WHEELS_DIR).catch(() => [])) await copyFile(join(WHEELS_DIR, file), join(out, file))
  const files = (await readdir(out)).sort()
  const expected = pypiFiles(version, wheels)
  if (JSON.stringify(files) !== JSON.stringify(expected)) throw new Error(`${PYPI_NAME}: built ${files.join(", ") || "nothing"}, expected ${expected.join(", ")}`)
  for (const wheel of expected.filter(file => file.endsWith(".whl"))) {
    const metadata = await $`unzip -p ${join(out, wheel)} ${`${PYPI_NAME}-${version}.dist-info/METADATA`}`.quiet().text()
    const problems = metadataProblems(metadata, version, commit)
    if (problems.length) throw new Error(`${PYPI_NAME}: the metadata of ${wheel} is wrong: ${problems.join("; ")}${wheels ? ". Re-run all jobs of the workflow to build the wheels again" : ""}`)
  }
  await $`uvx --from twine==7.0.0 twine check --strict ${files.map(file => join(out, file))}`
  for (const file of uploaded) await rm(join(out, file))
}

async function pypiPlan() {
  const state = await pypiState()
  await output("commit", state.wheels && !state.published ? await state.commit() : "")
}

async function pypiStamp() {
  const manifestFile = join(PYTHON_DIR, "pyproject.toml")
  await Bun.write(manifestFile, withSourceCommit(await Bun.file(manifestFile).text(), await head()))
}

async function pypiPreflight() {
  const state = await pypiState()
  if (!state.pending) await summary("- pypi: nothing to publish")
  else if (state.published) await summary(`- pypi: ${PYPI_NAME}==${state.version} is published but its tag or GitHub release is missing`)
  else {
    const commit = await state.commit()
    await pypiBuild(state, commit, await mkdtemp(join(tmpdir(), "kyora-pypi-")))
    await summary(`- pypi: ${PYPI_NAME}==${state.version} ready${state.partial ? ` (PyPI lacks ${state.missing.join(", ")}: rebuilt from ${commit})` : ""}`)
  }
  await output("pypi", state.pending ? "1" : "0")
}

/** the dist directory for the publish action: the files PyPI does not have yet */
async function pypiBuildStep() {
  const state = await pypiState()
  if (!state.published) await pypiBuild(state, await state.commit(), join(PYTHON_DIR, "dist"))
  await output("publish", state.published ? "0" : "1")
}

/** tags the commit PyPI's Source project URL names, once PyPI shows every file */
async function pypiFinish() {
  const state = await pypiState()
  if (!state.pending) return summary("- pypi: nothing to publish")
  const commit = async () => {
    const release = await retry(`pypi ${PYPI_NAME}==${state.version}`, async () => {
      const release = await pypiInfo(state.version)
      const { missing } = pypiProgress(state.version, false, release, state.wheels)
      if (missing.length) throw new Error(`PyPI does not show ${missing.join(", ")} yet`)
      return release!
    }, 6)
    return publishedCommit(state.name, sourceCommit(release.projectUrls), "PyPI's Source project URL")
  }
  const section = await changelogSection({ dir: TS_SDK_DIR, name: "@kyora-sh/sdk", version: state.ts, isNew: false, published: true })
  const notes = `The Python SDK, released with @kyora-sh/sdk@${state.ts}.${section === `@kyora-sh/sdk@${state.ts}` ? "" : `\n\n${section}`}`
  await tag(state.name, commit, state.ts, notes)
  await summary(`- pypi: published ${PYPI_NAME}==${state.version}`)
}

const MAVEN_PATH = "sh/kyora/kyora-sdk"
const MAVEN_METADATA = `${MAVEN_PATH}/maven-metadata.xml`
const MAVEN_REPOSITORY = join(JAVA_DIR, "target/repository")
const MAVEN_HASHES = ["md5", "sha1", "sha256", "sha512"] as const

export const mavenTag = (version: string) => `maven/kyora-sdk@${version}`

export function pomCommit(text: string) {
  const { project } = Bun.XML.parse(text) as { project: { scm?: { tag?: string } } }
  return project.scm?.tag?.trim()
}

export function withPomCommit(text: string, commit: string) {
  const stamped = text.replace(/<scm>[\s\S]*?<\/scm>/, scm => scm.replace(/<tag>[^<]*<\/tag>/, `<tag>${commit}</tag>`))
  if (pomCommit(stamped) !== commit) throw new Error("pom.xml has no scm tag")
  return stamped
}

export function mavenChecksums(data: Uint8Array) {
  return Object.fromEntries(MAVEN_HASHES.map(hash => [hash, new Bun.CryptoHasher(hash).update(data).digest("hex")]))
}

const mavenBase = (version: string) => `${MAVEN_PATH}/${version}/kyora-sdk-${version}`
const mavenArtifacts = (version: string) => [".jar", "-sources.jar", "-javadoc.jar", ".pom"].map(suffix => mavenBase(version) + suffix)
const withChecksums = (key: string) => [...MAVEN_HASHES.map(hash => `${key}.${hash}`), key]

/** upload order: the pom makes the version visible */
export const mavenFiles = (version: string) => mavenArtifacts(version).flatMap(withChecksums)

export function mavenVersions(xml: string): string[] {
  const { metadata } = Bun.XML.parse(xml) as { metadata: { versioning: { versions: { version: string | string[] } } } }
  const versions = metadata.versioning.versions.version
  return Array.isArray(versions) ? versions : [versions]
}

export function mavenMetadata(current: string | undefined, version: string, now: Date) {
  const versions = current === undefined ? [] : mavenVersions(current)
  if (versions.includes(version)) return undefined
  versions.push(version)
  versions.sort(Bun.semver.order)
  const versioning = {
    latest: versions.at(-1),
    release: versions.findLast(v => !prerelease(v)),
    versions: { version: versions },
    lastUpdated: now.toISOString().replace(/\D/g, "").slice(0, 14),
  }
  const metadata = { groupId: "sh.kyora", artifactId: "kyora-sdk", versioning }
  return `<?xml version="1.0" encoding="UTF-8"?>\n${Bun.XML.stringify({ metadata }, null, 2)}\n`
}

async function mavenRead(key: string) {
  return retry(`maven ${key}`, async () => {
    const response = await fetch(`https://maven.kyora.sh/${key}`, { headers: { "cache-control": "no-cache" } })
    if (response.status === 200) return response.text()
    if (response.status === 404) return undefined
    throw new Error(`maven.kyora.sh answered ${response.status}`)
  })
}

async function mavenState() {
  const version = pomVersion(await Bun.file(POM).text())
  checkSdkVersion("java", version, await sdkVersion())
  const name = mavenTag(version)
  const pom = await mavenRead(`${mavenBase(version)}.pom`)
  const published = pom !== undefined
  const pending = needsRelease({ published, tagged: await tagged(name), released: true })
  const commit = published && pending ? publishedCommit(name, pomCommit(pom), "the pom's scm tag") : undefined
  return { version, name, pending, published, commit }
}

async function stageMavenFile(key: string, data: Uint8Array) {
  const file = join(MAVEN_REPOSITORY, key)
  await Bun.write(file, data)
  for (const [hash, digest] of Object.entries(mavenChecksums(data))) await Bun.write(`${file}.${hash}`, digest)
}

async function mavenBuild(version: string) {
  const original = await Bun.file(POM).text()
  await Bun.write(POM, withPomCommit(original, await head()))
  try {
    await $`./mvnw -B -ntp package`.cwd(JAVA_DIR)
    await rm(MAVEN_REPOSITORY, { recursive: true, force: true })
    for (const key of mavenArtifacts(version)) {
      const file = key.endsWith(".pom") ? POM : join(JAVA_DIR, "target", basename(key))
      await stageMavenFile(key, await Bun.file(file).bytes())
    }
  } finally {
    await Bun.write(POM, original)
  }
}

async function mavenPreflight() {
  const state = await mavenState()
  if (!state.published) await mavenBuild(state.version)
  if (!state.pending) await summary("- maven: nothing to publish")
  else await summary(`- maven: ${state.name} ${state.published ? "is published but not tagged yet" : "ready"}`)
  await output("maven", state.pending ? "1" : "0")
  await output("publish", state.published ? "0" : "1")
}

async function mavenUpload(key: string) {
  const endpoint = Bun.env.MAVEN_R2_ENDPOINT
  if (!endpoint) throw new Error("MAVEN_R2_ENDPOINT is unset")
  const type = key.endsWith(".jar") ? "application/java-archive" : key.endsWith(".pom") || key.endsWith(".xml") ? "application/xml" : "text/plain"
  const cache = key.startsWith(MAVEN_METADATA) ? "no-cache" : "public, max-age=31536000, immutable"
  const condition = key.endsWith(".pom") ? ["--if-none-match", "*"] : []
  const file = join(MAVEN_REPOSITORY, key)
  await $`AWS_REQUEST_CHECKSUM_CALCULATION=when_required aws s3api put-object --endpoint-url ${endpoint} --region auto --bucket kyora-maven --key ${key} --body ${file} --content-type ${type} --cache-control ${cache} ${condition}`
}

async function mavenPublish() {
  const state = await mavenState()
  if (!state.pending) return summary("- maven: nothing to publish")
  if (!state.published) {
    for (const key of mavenFiles(state.version)) await mavenUpload(key)
  }
  const metadata = mavenMetadata(await mavenRead(MAVEN_METADATA), state.version, new Date())
  if (metadata !== undefined) {
    await stageMavenFile(MAVEN_METADATA, new TextEncoder().encode(metadata))
    for (const key of withChecksums(MAVEN_METADATA)) await mavenUpload(key)
  }
  await tag(state.name, async () => state.commit ?? head(), state.version)
  await summary(`- maven: published ${state.name}`)
}

const steps: Record<string, () => Promise<unknown>> = {
  "npm-preflight": npmPreflight,
  "npm-publish": npmPublish,
  "addons-plan": addonsPlan,
  "cli-preflight": cliPreflight,
  "cli-publish": () => {
    const [archives, tarballs] = Bun.argv.slice(3)
    if (!archives || !tarballs) throw new Error("usage: bun .github/scripts/release.ts cli-publish <archives dir> <tarballs dir>")
    return cliPublish(resolve(archives), resolve(tarballs))
  },
  "crates-preflight": cratesPreflight,
  "crates-publish": cratesPublish,
  "sdk-version-sync": sdkVersionSync,
  "go-preflight": goPreflight,
  "go-publish": goPublish,
  "pypi-plan": pypiPlan,
  "pypi-stamp": pypiStamp,
  "pypi-preflight": pypiPreflight,
  "pypi-build": pypiBuildStep,
  "pypi-finish": pypiFinish,
  "maven-preflight": mavenPreflight,
  "maven-publish": mavenPublish,
}

if (import.meta.main) {
  const step = steps[Bun.argv[2] ?? ""]
  if (!step) {
    console.error(`usage: bun .github/scripts/release.ts <${Object.keys(steps).join("|")}>`)
    process.exit(2)
  }
  await step()
}
