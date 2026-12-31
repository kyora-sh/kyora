import { $ } from "bun"
import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SDK, addonPackages, listed } from "../../packages/sdk/typescript/native/scripts/pack"
import { tarballName } from "../../packages/vms/native/scripts/pack"
import { HEAD, NPM_RELEASE, flat, installStandIns, onlyStandIns } from "./stand-ins"

const repository = join(import.meta.dir, "../..")
const manifest = await Bun.file(join(repository, "packages/sdk/typescript/package.json")).json()
const { version, repository: source } = manifest
const platforms = addonPackages(listed).map(({ name }) => name)
const all = [...platforms, SDK]
const tag = `${SDK}@${version}`
const FIRST = "f".repeat(40)
const TOKEN = "made-up"

/** the SDK's own build and its packing, which happen only when it comes without addons */
const BUN = `#!/bin/sh
PATH=/usr/bin:/bin
echo "bun $1 $2" >> "$STATE/log"
mkdir "$STATE/tmp/package" && sed "s/workspace://" package.json > "$STATE/tmp/package/package.json" && tar -czf "$4/${tarballName(SDK, version)}" -C "$STATE/tmp" package && rm -r "$STATE/tmp/package"
`
const BUNX = '#!/bin/sh\necho "bunx $*" >> "$STATE/log"\n'
const STAND_INS = { ...NPM_RELEASE, bun: BUN, bunx: BUNX, tar: '#!/bin/sh\nPATH=/usr/bin:/bin\nexec tar "$@"\n' }

type Packed = { name: string; version?: string; gitHead?: string; optionalDependencies?: Record<string, string> }
type Before = { released?: boolean; packed?: Packed[]; published?: string[]; known?: string[]; held?: string[]; late?: string[]; tagged?: boolean; token?: string; from?: string; others?: Record<string, string>; newest?: Record<string, string>; spoil?: (env: Record<string, string>) => unknown }

const by = (gitHead: string): Packed[] => all.map((name) => ({ name, gitHead, ...(name === SDK ? { optionalDependencies: Object.fromEntries(platforms.map((platform) => [platform, version])) } : {}) }))

/** runs one step in a repository of only what the script reads, with what the build jobs packed and what npm shows */
async function release(step: "addons-plan" | "npm-preflight" | "npm-publish", { released = true, packed = by(HEAD), published = [], known = all, held = [], late = [], tagged, token = "", from = HEAD, others = {}, newest = {}, spoil }: Before) {
  const state = await mkdtemp(join(tmpdir(), "kyora-release-npm-"))
  const repo = (path: string) => join(state, "repo", path)
  try {
    await installStandIns(join(state, "bin"), STAND_INS)
    for (const path of [".github/scripts/release.ts", "packages/vms/native/scripts/pack.ts", "packages/sdk/typescript/native/scripts/pack.ts", "packages/sdk/typescript/package.json"]) await Bun.write(repo(path), Bun.file(join(repository, path)))
    await Bun.write(repo("packages/sdk/typescript/native/platforms.json"), JSON.stringify({ ...listed, released }))
    await mkdir(repo("dist/node-packages"), { recursive: true })
    for (const { name, ...rest } of packed) {
      const dir = join(state, "packing", flat(name))
      await Bun.write(join(dir, "package/package.json"), JSON.stringify({ name, version, repository: source, ...rest }))
      await $`tar -czf ${repo(`dist/node-packages/${tarballName(name, version)}`)} -C ${dir} package`
    }
    for (const dir of ["npm", "tmp"]) await mkdir(join(state, dir))
    for (const name of published) await Bun.write(join(state, "npm", `${flat(name)}@${version}`), "")
    for (const name of held) await Bun.write(join(state, "held", tarballName(name, version)), "")
    for (const name of late) await Bun.write(join(state, "late", tarballName(name, version)), "")
    for (const [name, commit] of Object.entries(others)) await Bun.write(join(state, "from", `${flat(name)}@${version}`), commit)
    for (const [name, newer] of Object.entries(newest)) await Bun.write(join(state, "newest", flat(name)), `${newer}\n`)
    for (const name of [...known, ...published]) await Bun.write(join(state, "names", flat(name)), "")
    if (tagged) await Bun.write(join(state, "tag"), `0123 refs/tags/${tag}\n`)
    const env: Record<string, string> = { PATH: join(state, "bin"), HOME: state, STATE: state, TMPDIR: join(state, "tmp"), NODE_AUTH_TOKEN: token, PUBLISHED_FROM: from, KYORA_RELEASE_SHOWN_WAIT: "1" }
    await spoil?.(env)
    await onlyStandIns(STAND_INS, env, ["STATE", "TMPDIR", "PUBLISHED_FROM", "KYORA_RELEASE_SHOWN_WAIT", ...(["", TOKEN].includes(env.NODE_AUTH_TOKEN!) ? ["NODE_AUTH_TOKEN"] : [])])
    const child = Bun.spawn([process.execPath, repo(".github/scripts/release.ts"), step], { env, stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const lines = async (name: string) => (await Bun.file(join(state, name)).text().catch(() => "")).split("\n").filter(Boolean)
    const [log, dry, calls] = await Promise.all(["log", "dry", "calls"].map(lines))
    return { code, stdout, stderr, log: log!, dry: dry!, calls: calls! }
  } finally {
    await rm(state, { recursive: true, force: true })
  }
}

const tarballs = (names: string[]) => names.map((name) => tarballName(name, version))
const publishing = (names: string[]) => tarballs(names).map((file) => `npm publish ${file}`)
const tagging = (commit: string) => [`git tag ${tag} ${commit}`, `git push origin refs/tags/${tag}`, `gh release create ${tag}`]
const channels = (calls: string[]) => calls.filter((call) => call.startsWith("npm publish")).map((call) => call.split(" --tag ")[1])
const plan = async (before: Before) => (await release("addons-plan", before)).stdout

test.concurrent("while the packages with an addon are not released, the SDK is built, packed and published by itself, and nobody is asked for them", async () => {
  expect(await release("addons-plan", { released: false })).toMatchObject({ code: 0, stdout: "build=false\n", log: [], calls: [] })
  const packing = [`bunx turbo run build --filter=${SDK}`, "bun pm pack"]
  const preflight = await release("npm-preflight", { released: false })
  expect(preflight).toMatchObject({ code: 0, stdout: expect.stringMatching(/\nnpm=1\n$/), log: packing, dry: tarballs([SDK]) })
  const publish = await release("npm-publish", { released: false })
  expect(publish).toMatchObject({ code: 0, log: [...packing, ...publishing([SDK]), ...tagging(HEAD)] })
  for (const { calls } of [preflight, publish]) expect(calls.filter((call) => platforms.some((name) => call.includes(`${name}@`)))).toEqual([])
}, 30_000)

test.concurrent("a first release needs a token, then publishes the platforms, the SDK, its tag and its GitHub release, as they were packed", async () => {
  const before = { known: [SDK] }
  expect(await plan(before)).toBe("build=true\n")
  const preflight = await release("npm-preflight", before)
  expect(preflight.stdout).toContain(`(new packages need NPM_TOKEN for their first publish: ${platforms.join(", ")})`)
  expect(preflight).toMatchObject({ code: 0, stdout: expect.stringMatching(/\nnpm=1\n$/), log: [], dry: tarballs(all) })
  expect(await release("npm-publish", before)).toMatchObject({ code: 1, stderr: expect.stringContaining(`new packages need NPM_TOKEN for their first publish: ${platforms.join(", ")}`), log: [] })
  expect(await release("npm-publish", { ...before, token: TOKEN })).toMatchObject({ code: 0, log: [...publishing(all), ...tagging(HEAD)] })
}, 30_000)

test.concurrent("a release that stopped anywhere goes on from there when it is run again, and another commit's run leaves it alone", async () => {
  const cases: Array<[string[], string[]]> = [
    [platforms.slice(0, 2), all.slice(2)],
    [platforms.slice(3), [...platforms.slice(0, 3), SDK]],
    [platforms, [SDK]],
    [all.filter((name) => name !== platforms[2]), [platforms[2]!]],
  ]
  for (const [published, missing] of cases) {
    const before = { published }
    expect(await plan(before)).toBe("build=true\n")
    const own = await release("npm-preflight", before)
    expect(own.stdout).not.toContain("sdk-left-to-another-run")
    expect(own).toMatchObject({ code: 0, stdout: expect.stringMatching(/\nnpm=1\n$/), log: [], dry: tarballs(missing) })
    expect(await release("npm-publish", before)).toMatchObject({ code: 0, log: [...publishing(missing), ...tagging(HEAD)] })
    const elsewhere = { published, from: FIRST, packed: [] }
    const told = expect.stringContaining(`- npm: ${SDK}@${version} is half published from ${FIRST}: re-run the release workflow of that commit to finish it. The Rust, Go, Python and Java SDKs wait for that run too\n`)
    expect(await plan(elsewhere)).toBe("build=false\n")
    const preflight = await release("npm-preflight", elsewhere)
    expect(preflight.stdout).toEndWith("\nsdk-left-to-another-run=true\n- npm: nothing to publish\nnpm=0\n")
    expect(preflight).toMatchObject({ code: 0, stdout: told, log: [], dry: [] })
    expect(await release("npm-publish", elsewhere)).toMatchObject({ code: 1, stdout: told, stderr: expect.stringContaining(`${SDK} is left to the run of ${FIRST}`), log: [] })
  }
}, 30_000)

test.concurrent("a platform's package that npm takes and does not show keeps the SDK back, and one it shows a little later is waited for", async () => {
  const stuck = platforms[1]!
  const { code, log, stdout } = await release("npm-publish", { held: [stuck] })
  expect({ code, log }).toEqual({ code: 1, log: publishing(platforms) })
  expect(stdout).toContain(`- npm: npm took ${stuck}@${version} and does not show it after 1 s: the release is not finished. If a version is staged on npmjs.com, approve it; then re-run this job`)
  expect(await release("npm-publish", { late: [platforms[3]!] })).toMatchObject({ code: 0, log: [...publishing(all), ...tagging(HEAD)] })
}, 30_000)

test.concurrent("a version is tagged and released only once npm shows it, also one without addons", async () => {
  for (const [released, files] of [[true, publishing(all)], [false, publishing([SDK])]] as const) {
    const held = await release("npm-publish", { released, held: [SDK] })
    expect(held.code).toBe(1)
    expect(held.log.filter((line) => !line.startsWith("bun"))).toEqual(files)
    expect(held.stdout).toContain(`- npm: npm took ${SDK}@${version} and does not show it after 1 s: the release is not finished.`)
    const late = await release("npm-publish", { released, late: [SDK] })
    expect(late.code).toBe(0)
    expect(late.log.filter((line) => !line.startsWith("bun"))).toEqual([...files, ...tagging(HEAD)])
  }
}, 30_000)

test.concurrent("a release that is finished after a newer one leaves npm's `latest` with the newer", async () => {
  const [done, ...missing] = all
  const before = (newer: string) => ({ published: [done!], newest: Object.fromEntries(all.map((name) => [name, newer])) })
  for (const [newer, channel] of [["999.0.0", "older"], ["0.0.1", "latest"], [version, "latest"]] as const) {
    for (const step of ["npm-preflight", "npm-publish"] as const) {
      const { code, calls } = await release(step, before(newer))
      expect({ code, channels: channels(calls) }).toEqual({ code: 0, channels: missing.map(() => channel) })
    }
  }
}, 60_000)

test.concurrent("the SDK is not published over a platform's package from another commit", async () => {
  const other = platforms[4]!
  const { code, stderr, log } = await release("npm-publish", { published: platforms.slice(1), others: { [other]: FIRST } })
  expect({ code, log }).toEqual({ code: 1, log: publishing(platforms.slice(0, 1)) })
  expect(stderr).toContain(`${other}@${version} on npm is from ${FIRST}, the SDK from ${HEAD}`)
}, 30_000)

test.concurrent("a package that is missing, not on the list, or of another version or commit stops the release before anything is out", async () => {
  const last = platforms.at(-1)!
  const but = (name: string, change: Partial<Packed>) => by(HEAD).map((packed) => (packed.name === name ? { ...packed, ...change } : packed))
  const cases: Array<[Packed[], string]> = [
    [[], `${SDK}: packed nothing, expected `],
    [by(HEAD).filter(({ name }) => name !== last), `${SDK}: packed `],
    [[...by(HEAD), { name: `${SDK}-plan9-x64`, gitHead: HEAD }], `${SDK}: packed `],
    [but(last, { version: "0.0.1" }), `${last}: packed ${last}@0.0.1`],
    [but(last, { gitHead: FIRST }), `${last}: the packed package.json does not record gitHead ${HEAD}`],
    [but(SDK, { gitHead: FIRST }), `${SDK}: the packed package.json does not record gitHead ${HEAD}`],
    [but(SDK, { optionalDependencies: undefined }), `${SDK}: the packed package.json has other optionalDependencies`],
    [but(SDK, { optionalDependencies: { [last]: version } }), `${SDK}: the packed package.json has other optionalDependencies`],
  ]
  for (const [packed, message] of cases) {
    for (const step of ["npm-preflight", "npm-publish"] as const) {
      expect(await release(step, { packed })).toMatchObject({ code: 1, stderr: expect.stringContaining(message), log: [], dry: [] })
    }
  }
}, 60_000)

test.concurrent("a version from before the addons, one that is finished, and a tagged one that npm does not show yet need none", async () => {
  const cases: Array<[Before, string[]]> = [
    [{ published: [SDK], from: FIRST }, tagging(FIRST)],
    [{ published: [SDK], from: FIRST, tagged: true }, [`gh release create ${tag}`]],
    [{ published: all, from: FIRST }, tagging(FIRST)],
    [{ tagged: true }, [`gh release create ${tag}`]],
    [{ published: all, from: FIRST, tagged: true }, [`gh release create ${tag}`]],
  ]
  for (const [before, log] of cases) {
    expect(await plan({ ...before, packed: [] })).toBe("build=false\n")
    expect(await release("npm-preflight", { ...before, packed: [] })).toMatchObject({ code: 0, log: [], dry: [] })
    expect(await release("npm-publish", { ...before, packed: [] })).toMatchObject({ code: 0, log })
  }
}, 30_000)

test.concurrent("the release script starts with the stand-ins alone, and without a login", async () => {
  const refused = (spoil: Before["spoil"], message: string) => expect(release("npm-publish", { spoil })).rejects.toThrow(`refusing to start${message}`)
  for (const name of Object.keys(STAND_INS)) {
    await refused(({ PATH }) => rm(join(PATH!, name)), `: ${name} is `)
    await refused(({ PATH }) => chmod(join(PATH!, name), 0o644), `: ${name} is `)
  }
  for (const name of ["GH_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"]) await refused((env) => (env[name] = "another"), ` with ${name}`)
  await refused(({ HOME }) => Bun.write(join(HOME!, ".npmrc"), ""), " with .npmrc")
}, 30_000)
