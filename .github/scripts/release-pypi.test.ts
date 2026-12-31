import { expect, test } from "bun:test"
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pep440, pypiFiles, sourceCommit, type Wheels } from "./release"
import { installStandIns, onlyStandIns } from "./stand-ins"

const repository = join(import.meta.dir, "../..")
const { version: ts } = await Bun.file(join(repository, "packages/sdk/typescript/package.json")).json()
const version = pep440(ts)
const tag = `pypi/kyora@${version}`
const HEAD = "0123456789abcdef0123456789abcdef01234567"
const FIRST = "f".repeat(40)

/**
 * git, uv and the rest for the script, which finds no others: the list of wheels at a commit is $STATE/commits/<commit>, and
 * what they build, check or change is a line of $STATE/log. A stand-in's wheel is only the text of its METADATA.
 */
const GIT = `#!/bin/sh
PATH=/usr/bin:/bin
at() { [ "$1" = HEAD ] && echo ${HEAD} || echo "$1"; }
case $1 in
  ls-remote) cat "$STATE/tag" 2>/dev/null || true ;;
  rev-parse) echo ${HEAD} ;;
  ls-tree) if [ -s "$STATE/commits/$(at "$3")" ]; then echo "$4"; else [ -e "$STATE/commits/$(at "$3")" ]; fi ;;
  show) cat "$STATE/commits/$(at "\${2%%:*}")" ;;
  worktree)
    [ "$2" = remove ] && exec rm -r "$4"
    echo "git worktree add $5" >> "$STATE/log"
    mkdir -p "$4/packages/sdk/python" && cp "$STATE/repo/packages/sdk/python/pyproject.toml" "$4/packages/sdk/python/" ;;
  *) echo "git $*" >> "$STATE/log" ;;
esac
`
const UV = `#!/bin/sh
PATH=/usr/bin:/bin
for out; do :; done
mkdir -p "$out" && echo '*' > "$out/.gitignore"
source=$(sed -n 's/^Source = "\\(.*\\)"/\\1/p' pyproject.toml)
echo "uv $* from \${source##*/}" | sed "s# $out##" >> "$STATE/log"
metadata() { printf 'Name: kyora\\nVersion: ${version}\\nProject-URL: Source, %s\\nProject-URL: Repository, https://github.com/kyora-sh/kyora\\n' "$source"; }
metadata > "$out/kyora-${version}.tar.gz"
case $* in *--sdist*) ;; *) metadata > "$out/kyora-${version}-py3-none-any.whl" ;; esac
`
const UVX = `#!/bin/sh
PATH=/usr/bin:/bin
line=
for arg; do line="$line $(basename -- "$arg")"; done
echo "uvx$line" >> "$STATE/log"
`
const GH = `#!/bin/sh
PATH=/usr/bin:/bin
case "$1 $2" in
  "release view") echo "release not found" >&2; exit 1 ;;
  *) echo "gh $1 $2 $3" >> "$STATE/log" ;;
esac
`
const unused = (name: string) => `#!/bin/sh\necho "${name} $*" >> "$STATE/log"\nexit 1\n`
const STAND_INS = { git: GIT, uv: UV, uvx: UVX, gh: GH, unzip: '#!/bin/sh\nexec /bin/cat "$2"\n', npm: unused("npm"), twine: unused("twine"), maturin: unused("maturin") }

/** PyPI's answer for the version, from $STATE/pypi.json */
const PYPI = `
globalThis.fetch = async (url) => {
  if (url !== "https://pypi.org/pypi/kyora/${version}/json") throw new Error("no stand-in for " + url)
  const answer = Bun.file(process.env.STATE + "/pypi.json")
  return (await answer.exists()) ? new Response(answer) : new Response("", { status: 404 })
}
`

const LIST: Wheels = {
  pythons: [{ tag: "cp310-abi3" }, { tag: "cp315-abi3.abi3t" }],
  platforms: [{ tag: "manylinux_2_17_x86_64.manylinux2014_x86_64" }, { tag: "win_arm64" }],
}
const PURE = [`kyora-${version}-py3-none-any.whl`, `kyora-${version}.tar.gz`]
const LISTED = pypiFiles(version, LIST)
const WHEELS = LISTED.filter((file) => file.endsWith(".whl"))
const sdist = PURE[1]!

const metadata = (commit: string) => `Name: kyora\nVersion: ${version}\nProject-URL: Source, https://github.com/kyora-sh/kyora/tree/${commit}\nProject-URL: Repository, https://github.com/kyora-sh/kyora\n`

type Before = { lists?: Record<string, Wheels>; built?: Record<string, string>; uploaded?: { files: string[]; from: string }; tagged?: boolean; spoil?: (env: Record<string, string>) => unknown }

/** a repository of only what the script reads, with the wheels the build jobs left (by file, the commit each names) and what PyPI shows */
async function release<T>({ lists = {}, built = {}, uploaded, tagged, spoil }: Before, use: (steps: { run: (step: string) => Promise<{ code: number; stdout: string; stderr: string; log: string[] }>; upload: (files: string[], from: string) => Promise<unknown>; file: (path: string) => Bun.BunFile; dist: () => Promise<string[]> }) => Promise<T>) {
  const state = await mkdtemp(join(tmpdir(), "kyora-release-pypi-"))
  const file = (path: string) => Bun.file(join(state, "repo", path))
  const upload = (files: string[], from: string) =>
    Bun.write(join(state, "pypi.json"), JSON.stringify({ info: { project_urls: { Source: `https://github.com/kyora-sh/kyora/tree/${from}` } }, urls: files.map((filename) => ({ filename })) }))
  try {
    await installStandIns(join(state, "bin"), STAND_INS)
    for (const path of [".github/scripts/release.ts", "packages/vms/native/scripts/pack.ts", "packages/sdk/typescript/native/scripts/pack.ts", "packages/sdk/typescript/native/platforms.json", "packages/sdk/typescript/package.json", "packages/sdk/python/pyproject.toml"]) await Bun.write(file(path), Bun.file(join(repository, path)))
    for (const commit of [HEAD, FIRST]) await Bun.write(join(state, "commits", commit), lists[commit] ? JSON.stringify(lists[commit]) : "")
    for (const [wheel, commit] of Object.entries(built)) await Bun.write(file(`dist/python-wheels/${wheel}`), metadata(commit))
    if (uploaded) await upload(uploaded.files, uploaded.from)
    if (tagged) await Bun.write(join(state, "tag"), `0123 refs/tags/${tag}\n`)
    await Bun.write(join(state, "pypi.ts"), PYPI)
    await Bun.write(join(state, "tmp/.keep"), "")
    const env: Record<string, string> = { PATH: join(state, "bin"), HOME: state, STATE: state, TMPDIR: join(state, "tmp") }
    await spoil?.(env)
    const run = async (step: string) => {
      await onlyStandIns(STAND_INS, env, ["STATE", "TMPDIR"])
      await rm(join(state, "log"), { force: true })
      const child = Bun.spawn([process.execPath, "--preload", join(state, "pypi.ts"), join(state, "repo/.github/scripts/release.ts"), step], { env, stdout: "pipe", stderr: "pipe" })
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      const log = Bun.file(join(state, "log"))
      return { code, stdout, stderr, log: (await log.exists()) ? (await log.text()).trim().split("\n") : [] }
    }
    return await use({ run, upload, file, dist: async () => (await readdir(join(state, "repo/packages/sdk/python/dist"))).sort() })
  } finally {
    await rm(state, { recursive: true, force: true })
  }
}

const by = (commit: string, files = WHEELS) => Object.fromEntries(files.map((file) => [file, commit]))
const check = (files: string[]) => `uvx --from twine==7.0.0 twine check --strict ${files.join(" ")}`
const tagging = (commit: string) => [`git tag ${tag} ${commit}`, `git push origin refs/tags/${tag}`, `gh release create ${tag}`]

test.concurrent("without a list of wheels the release is one wheel and the sdist, built in one go, and no wheel jobs run", async () => {
  await release({}, async ({ run, upload, dist }) => {
    expect(await run("pypi-plan")).toMatchObject({ code: 0, stdout: "commit=\n", log: [] })
    const building = [`uv build --out-dir from ${HEAD}`, check(PURE)]
    expect(await run("pypi-preflight")).toMatchObject({ code: 0, stdout: expect.stringMatching(/pypi=1\n$/), log: building })
    expect(await run("pypi-build")).toMatchObject({ code: 0, stdout: "publish=1\n", log: building })
    expect(await dist()).toEqual(PURE)
    await upload(PURE, HEAD)
    expect(await run("pypi-finish")).toMatchObject({ code: 0, log: tagging(HEAD) })
  })
}, 30_000)

test.concurrent("with a list the wheels come from the jobs that built them, and each is checked and published", async () => {
  await release({ lists: { [HEAD]: LIST }, built: by(HEAD) }, async ({ run, upload, dist }) => {
    expect(await run("pypi-plan")).toMatchObject({ code: 0, stdout: `commit=${HEAD}\n`, log: [] })
    const building = [`uv build --sdist --out-dir from ${HEAD}`, check(LISTED)]
    expect(await run("pypi-preflight")).toMatchObject({ code: 0, stdout: expect.stringMatching(/pypi=1\n$/), log: building })
    expect(await run("pypi-build")).toMatchObject({ code: 0, stdout: "publish=1\n", log: building })
    expect(await dist()).toEqual(LISTED)
    await upload(LISTED, HEAD)
    expect(await run("pypi-plan")).toMatchObject({ code: 0, stdout: "commit=\n" })
    expect(await run("pypi-finish")).toMatchObject({ code: 0, log: tagging(HEAD) })
  })
}, 30_000)

test.concurrent("the wheel jobs record their commit in pyproject.toml", async () => {
  await release({}, async ({ run, file }) => {
    expect(await run("pypi-stamp")).toMatchObject({ code: 0, log: [] })
    const { project } = Bun.TOML.parse(await file("packages/sdk/python/pyproject.toml").text()) as { project: { urls: Record<string, string> } }
    expect(sourceCommit(project.urls)).toBe(HEAD)
  })
})

test.concurrent("a wheel that is missing, not on the list or from another commit ends the preflight", async () => {
  const last = WHEELS.at(-1)!
  const others = WHEELS.slice(0, -1)
  const cases: Array<[Record<string, string>, string]> = [
    [{}, `kyora: built ${sdist}, expected ${LISTED.join(", ")}`],
    [by(HEAD, others), `kyora: built ${[...others, sdist].join(", ")}, expected`],
    [{ ...by(HEAD), [PURE[0]!]: HEAD }, `kyora: built ${[...WHEELS, PURE[0], sdist].join(", ")}, expected`],
    [{ ...by(HEAD), [last]: FIRST }, `kyora: the metadata of ${last} is wrong: no Source project URL for ${HEAD}. Re-run all jobs`],
  ]
  for (const [built, message] of cases) {
    await release({ lists: { [HEAD]: LIST }, built }, async ({ run }) => {
      for (const step of ["pypi-preflight", "pypi-build"]) {
        const { code, stdout, stderr, log } = await run(step)
        expect({ code, stdout, log }).toEqual({ code: 1, stdout: "", log: [`uv build --sdist --out-dir from ${HEAD}`] })
        expect(stderr).toContain(message)
      }
    })
  }
}, 30_000)

test.concurrent("an upload that stopped is finished with the files, and from the commit, it began with", async () => {
  const uploaded = { files: WHEELS.slice(0, 3), from: FIRST }
  const missing = LISTED.filter((file) => !uploaded.files.includes(file))
  for (const lists of [{ [FIRST]: LIST }, { [FIRST]: LIST, [HEAD]: { ...LIST, pythons: [{ tag: "cp316-abi3" }] } }]) {
    await release({ lists, built: by(FIRST), uploaded }, async ({ run, upload, dist, file }) => {
      expect(await run("pypi-plan")).toMatchObject({ code: 0, stdout: `commit=${FIRST}\n` })
      const building = [`git worktree add ${FIRST}`, `uv build --sdist --out-dir from ${FIRST}`, check(LISTED)]
      expect(await run("pypi-preflight")).toMatchObject({ code: 0, stdout: expect.stringContaining(`(PyPI lacks ${missing.join(", ")}: rebuilt from ${FIRST})`), log: building })
      expect(await run("pypi-build")).toMatchObject({ code: 0, stdout: "publish=1\n", log: building })
      expect(await dist()).toEqual(missing)
      expect(await file(`packages/sdk/python/dist/${sdist}`).text()).toBe(metadata(FIRST))
      await upload(LISTED, FIRST)
      expect(await run("pypi-finish")).toMatchObject({ code: 0, log: tagging(FIRST) })
    })
  }
  await release({ lists: { [FIRST]: LIST, [HEAD]: LIST }, built: by(HEAD), uploaded }, async ({ run }) => {
    expect(await run("pypi-preflight")).toMatchObject({ code: 1, stderr: expect.stringContaining(`no Source project URL for ${FIRST}`) })
  })
}, 30_000)

test.concurrent("an upload from before the list is finished without it, and a published or tagged version needs no wheels", async () => {
  await release({ lists: { [HEAD]: LIST }, uploaded: { files: PURE.slice(0, 1), from: FIRST } }, async ({ run, dist }) => {
    expect(await run("pypi-plan")).toMatchObject({ code: 0, stdout: "commit=\n" })
    expect(await run("pypi-build")).toMatchObject({ code: 0, log: [`git worktree add ${FIRST}`, `uv build --out-dir from ${FIRST}`, check(PURE)] })
    expect(await dist()).toEqual([sdist])
  })
  await release({ lists: { [HEAD]: LIST }, uploaded: { files: PURE, from: FIRST } }, async ({ run }) => {
    expect(await run("pypi-plan")).toMatchObject({ code: 0, stdout: "commit=\n" })
    expect(await run("pypi-build")).toMatchObject({ code: 0, stdout: "publish=0\n", log: [] })
    expect(await run("pypi-finish")).toMatchObject({ code: 0, log: tagging(FIRST) })
  })
  await release({ lists: { [HEAD]: LIST }, tagged: true }, async ({ run }) => {
    expect(await run("pypi-plan")).toMatchObject({ code: 0, stdout: "commit=\n", log: [] })
  })
}, 30_000)

test.concurrent("the release script starts with the stand-ins alone, and without a login", async () => {
  const refused = (spoil: Before["spoil"], message: string) => expect(release({ spoil }, ({ run }) => run("pypi-plan"))).rejects.toThrow(`refusing to start${message}`)
  for (const name of Object.keys(STAND_INS)) {
    await refused(({ PATH }) => chmod(join(PATH!, name), 0o644), `: ${name} is `)
    await refused(({ PATH }) => rm(join(PATH!, name)), `: ${name} is `)
    await refused(({ PATH }) => Bun.write(join(PATH!, name), "#!/bin/sh\n"), `: ${name} is `)
  }
  for (const name of ["GH_TOKEN", "UV_PUBLISH_TOKEN", "TWINE_PASSWORD", "MATURIN_PYPI_TOKEN"]) await refused((env) => (env[name] = "another"), ` with ${name}`)
  await refused(({ HOME }) => Bun.write(join(HOME!, ".pypirc"), ""), " with .pypirc")
}, 30_000)
