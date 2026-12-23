import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { platformPackages, tarballName } from "../../packages/vms/native/scripts/pack"

const { version } = await Bun.file(join(import.meta.dir, "../../packages/vms/cli/package.json")).json()
const all = [...platformPackages, "kyora"]
const tag = `cli-v${version}`
const HEAD = "0123456789abcdef0123456789abcdef01234567"
const flat = (name: string) => name.replace("/", "+")

/**
 * npm, gh and git for the script, which finds no others: what exists is a file under $STATE, what they change is a line of
 * $STATE/log. npm shows a version once it is published, never when it is held, and from the second time it is asked when it is late.
 */
const NPM = `#!/bin/sh
PATH=/usr/bin:/bin
flat() { printf %s "$1" | tr / +; }
case $1 in
  view)
    [ "$3" = gitHead ] && { echo "$PUBLISHED_FROM"; exit 0; }
    tarball=$(printf %s "$2" | sed 's/^@//; s#/#-#; s/@/-/').tgz
    [ "$3" = version ] && [ -e "$STATE/late/$tarball.taken" ] && { rm "$STATE/late/$tarball.taken"; touch "$STATE/npm/$tarball"; echo "npm error code E404" >&2; exit 1; }
    [ "$3" = version ] && file=$STATE/npm/$(flat "$2") || file=$STATE/names/$(flat "$2")
    [ "$3" = version ] && [ -e "$STATE/npm/$tarball" ] && file=$STATE/npm
    [ -e "$file" ] || { echo "npm error code E404" >&2; exit 1; }
    echo found ;;
  publish)
    case "$*" in *--dry-run*) exit 0 ;; esac
    tarball=$(basename "$2")
    echo "npm publish $tarball" >> "$STATE/log"
    if [ -e "$STATE/late/$tarball" ]; then mv "$STATE/late/$tarball" "$STATE/late/$tarball.taken"
    elif [ ! -e "$STATE/held/$tarball" ]; then touch "$STATE/npm/$tarball"; fi ;;
esac
`
const GH = `#!/bin/sh
PATH=/usr/bin:/bin
case "$1 $2" in
  "release view") cat "$STATE/release" 2>/dev/null || { echo "release not found" >&2; exit 1; } ;;
  "release delete") echo "gh release delete $3" >> "$STATE/log"; rm "$STATE/release" ;;
  "release create")
    line="gh release create $3"; shift 3
    while [ "$1" != --title ]; do line="$line $(basename "$1")"; shift; done
    echo "$line" >> "$STATE/log" ;;
  *) echo public ;;
esac
`
const GIT = `#!/bin/sh
PATH=/usr/bin:/bin
case $1 in
  ls-remote) cat "$STATE/tag" 2>/dev/null || true ;;
  rev-parse) echo ${HEAD} ;;
  *) echo "git $*" >> "$STATE/log" ;;
esac
`

const STAND_INS = { npm: NPM, gh: GH, git: GIT }

const TOKEN = "made-up"

/** throws unless npm, gh and git, looked up as the script looks them up, are the stand-ins, and no login is within its reach */
async function onlyStandIns(env: Record<string, string>) {
  for (const [name, text] of Object.entries(STAND_INS)) {
    const found = Bun.which(name, { PATH: env.PATH })
    if (!found || (await Bun.file(found).text()) !== text) throw new Error(`refusing to start: ${name} is ${found ?? "not there"}, not the stand-in`)
  }
  const { PATH: _path, HOME: home, STATE: _state, PUBLISHED_FROM: _from, KYORA_RELEASE_SHOWN_WAIT: _wait, NODE_AUTH_TOKEN: token, ...others } = env
  const login = [...Object.keys(others), ...(token && token !== TOKEN ? ["NODE_AUTH_TOKEN"] : []), ...[".npmrc", ".config/gh", ".gitconfig", ".git-credentials", ".netrc"].filter((file) => existsSync(join(home!, file)))]
  if (login.length) throw new Error(`refusing to start with ${login.join(", ")}`)
}

type Before = { published?: string[]; known?: string[]; held?: string[]; late?: string[]; tagged?: boolean; release?: "draft" | "published"; token?: string; from?: string; spoil?: (env: Record<string, string>) => unknown }

async function publish(command: "cli-preflight" | "cli-publish", { published = [], known = ["kyora"], held = [], late = [], tagged, release, token = "", from = HEAD, spoil }: Before) {
  const root = await mkdtemp(join(tmpdir(), "kyora-release-cli-"))
  try {
    for (const [name, text] of Object.entries(STAND_INS)) {
      await Bun.write(join(root, "bin", name), text)
      await chmod(join(root, "bin", name), 0o755)
    }
    await mkdir(join(root, "npm"))
    for (const name of published) await Bun.write(join(root, "npm", `${flat(name)}@${version}`), "")
    for (const name of held) await Bun.write(join(root, "held", tarballName(name, version)), "")
    for (const name of late) await Bun.write(join(root, "late", tarballName(name, version)), "")
    for (const name of [...known, ...published]) await Bun.write(join(root, "names", flat(name)), "")
    if (tagged) await Bun.write(join(root, "tag"), `0123 refs/tags/${tag}\n`)
    if (release) await Bun.write(join(root, "release"), JSON.stringify({ isDraft: release === "draft" }))
    for (const file of ["kyora-a.tar.gz", "kyora-b.zip", "SHA256SUMS", "npm/kyora-0.0.0.tgz"]) await Bun.write(join(root, "dist", file), "")
    await mkdir(join(root, "tarballs"))
    const env: Record<string, string> = { PATH: join(root, "bin"), HOME: root, STATE: root, NODE_AUTH_TOKEN: token, PUBLISHED_FROM: from, KYORA_RELEASE_SHOWN_WAIT: "1" }
    await spoil?.(env)
    await onlyStandIns(env)
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "release.ts"), command, join(root, "dist"), join(root, "tarballs")], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const log = Bun.file(join(root, "log"))
    return { code, stdout, stderr, log: (await log.exists()) ? (await log.text()).trim().split("\n") : [] }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const packages = (names: string[]) => names.map((name) => `npm publish ${tarballName(name, version)}`)
const tagging = [`git tag ${tag} ${HEAD}`, `git push origin refs/tags/${tag}`]
const releasing = expect.stringMatching(new RegExp(`^gh release create ${tag} (?=.*kyora-a\\.tar\\.gz)(?=.*kyora-b\\.zip)(?=.*SHA256SUMS)(?!.*tgz).* install\\.sh install\\.ps1$`))

test.concurrent("a first release needs a token, then publishes the platforms, kyora, the tag and the GitHub release", async () => {
  const without = await publish("cli-publish", {})
  expect(without.code).toBe(1)
  expect(without.stderr).toContain(`new packages need NPM_TOKEN for their first publish: ${platformPackages.join(", ")}`)
  expect(without.log).toEqual([])
  const { code, log } = await publish("cli-publish", { token: TOKEN })
  expect({ code, log }).toEqual({ code: 0, log: [...packages(all), ...tagging, releasing] })
})

test.concurrent("a release that stopped anywhere goes on from there", async () => {
  const published = all.slice(0, 2)
  const cases: Array<[Before, unknown[]]> = [
    [{ published, known: all }, [...packages(all.slice(2)), ...tagging, releasing]],
    [{ published: all }, [...tagging, releasing]],
    [{ published: all, tagged: true }, [releasing]],
    [{ published: all, tagged: true, release: "draft" }, [`gh release delete ${tag}`, releasing]],
    [{ published: all.filter((name) => name !== platformPackages[2]), known: all, tagged: true, release: "published" }, packages([platformPackages[2]!])],
  ]
  for (const [before, expected] of cases) {
    expect((await publish("cli-preflight", before)).stdout).toEndWith("cli=1\n")
    const { code, log } = await publish("cli-publish", before)
    expect({ code, log }).toEqual({ code: 0, log: expected as string[] })
  }
}, 30_000)

test.concurrent("a package npm takes and does not show stops the release before what needs it, and the next run goes on once it shows", async () => {
  const stopped = (name: string) => `- cli: npm took ${name}@${version} and does not show it after 1 s: the release is not finished. If a version is staged on npmjs.com, approve it; then re-run this job`
  const stuck = platformPackages[1]!
  const platform = await publish("cli-publish", { known: all, held: [stuck] })
  expect({ code: platform.code, log: platform.log }).toEqual({ code: 1, log: packages(platformPackages) })
  expect(platform.stdout).toContain(stopped(stuck))
  const own = await publish("cli-publish", { known: all, held: ["kyora"] })
  expect({ code: own.code, log: own.log }).toEqual({ code: 1, log: packages(all) })
  expect(own.stdout).toContain(stopped("kyora"))
  const next = await publish("cli-publish", { known: all, published: platformPackages })
  expect({ code: next.code, log: next.log }).toEqual({ code: 0, log: [...packages(["kyora"]), ...tagging, releasing] })
}, 30_000)

test.concurrent("a package npm shows a little later is waited for", async () => {
  const { code, log } = await publish("cli-publish", { known: all, late: [platformPackages[3]!, "kyora"] })
  expect({ code, log }).toEqual({ code: 0, log: [...packages(all), ...tagging, releasing] })
}, 30_000)

test.concurrent("a finished release, and a version from before the native CLI, have nothing to publish", async () => {
  for (const before of [{ published: all, tagged: true, release: "published" }, { published: ["kyora"] }] satisfies Before[]) {
    expect((await publish("cli-preflight", before)).stdout).toEndWith("cli=0\n")
    expect(await publish("cli-publish", before)).toMatchObject({ code: 0, log: [] })
  }
})

test.concurrent("a version another commit began is left to that commit's run", async () => {
  const from = "f".repeat(40)
  for (const published of [all.slice(0, 2), all]) {
    expect((await publish("cli-preflight", { published, from })).stdout).toBe(`- cli: ${version} is half published from ${from}: re-run the release workflow of that commit to finish it\ncli=0\n`)
    expect(await publish("cli-publish", { published, from })).toMatchObject({ code: 0, log: [] })
  }
})

test.concurrent("the release script starts with the stand-ins alone, and without a login", async () => {
  const refused = (spoil: Before["spoil"], message: string) => expect(publish("cli-publish", { spoil })).rejects.toThrow(`refusing to start${message}`)
  for (const name of Object.keys(STAND_INS)) {
    await refused(({ PATH }) => chmod(join(PATH!, name), 0o644), `: ${name} is `)
    await refused(({ PATH }) => rm(join(PATH!, name)), `: ${name} is `)
    await refused(({ PATH }) => Bun.write(join(PATH!, name), "#!/bin/sh\n"), `: ${name} is `)
  }
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG"]) await refused((env) => (env[name] = "another"), ` with ${name}`)
  for (const file of [".npmrc", ".config/gh/hosts.yml", ".gitconfig", ".git-credentials", ".netrc"]) await refused(({ HOME }) => Bun.write(join(HOME!, file), ""), ` with ${file.replace("/hosts.yml", "")}`)
})
