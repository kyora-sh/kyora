import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { platformPackages, tarballName } from "../../packages/vms/native/scripts/pack"
import { HEAD, NPM_RELEASE, flat, installStandIns, onlyStandIns } from "./stand-ins"

const { version } = await Bun.file(join(import.meta.dir, "../../packages/vms/cli/package.json")).json()
const all = [...platformPackages, "kyora"]
const tag = `cli-v${version}`
const TOKEN = "made-up"

type Before = { tags?: string[]; published?: string[]; known?: string[]; held?: string[]; late?: string[]; tagged?: boolean; release?: "draft" | "published"; token?: string; from?: string; spoil?: (env: Record<string, string>) => unknown }

async function publish(command: "cli-preflight" | "cli-publish", { tags = [], published = [], known = ["kyora"], held = [], late = [], tagged, release, token = "", from = HEAD, spoil }: Before) {
  const root = await mkdtemp(join(tmpdir(), "kyora-release-cli-"))
  try {
    await installStandIns(join(root, "bin"), NPM_RELEASE)
    await mkdir(join(root, "npm"))
    for (const name of published) await Bun.write(join(root, "npm", `${flat(name)}@${version}`), "")
    for (const name of held) await Bun.write(join(root, "held", tarballName(name, version)), "")
    for (const name of late) await Bun.write(join(root, "late", tarballName(name, version)), "")
    for (const name of [...known, ...published]) await Bun.write(join(root, "names", flat(name)), "")
    if (tagged) await Bun.write(join(root, "tag"), `0123 refs/tags/${tag}\n`)
    await Bun.write(join(root, "tags"), tags.map((tag) => `0123\trefs/tags/${tag}\n`).join(""))
    if (release) await Bun.write(join(root, "release"), JSON.stringify({ isDraft: release === "draft" }))
    for (const file of ["kyora-a.tar.gz", "kyora-b.zip", "SHA256SUMS", "npm/kyora-0.0.0.tgz"]) await Bun.write(join(root, "dist", file), "")
    await mkdir(join(root, "tarballs"))
    const env: Record<string, string> = { PATH: join(root, "bin"), HOME: root, STATE: root, NODE_AUTH_TOKEN: token, PUBLISHED_FROM: from, KYORA_RELEASE_SHOWN_WAIT: "1" }
    await spoil?.(env)
    await onlyStandIns(NPM_RELEASE, env, ["STATE", "PUBLISHED_FROM", "KYORA_RELEASE_SHOWN_WAIT", ...(["", TOKEN].includes(env.NODE_AUTH_TOKEN!) ? ["NODE_AUTH_TOKEN"] : [])])
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "release.ts"), command, join(root, "dist"), join(root, "tarballs")], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const log = Bun.file(join(root, "log"))
    const calls = await Bun.file(join(root, "calls")).text().catch(() => "")
    return { code, stdout, stderr, log: (await log.exists()) ? (await log.text()).trim().split("\n") : [], calls: calls.split("\n") }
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
}, 30_000)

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

test.concurrent("a release that is finished after a newer one leaves npm's `latest` to that", async () => {
  for (const [other, channel] of [["cli-v0.0.1", "latest"], ["cli-v999.0.0", "older"]] as const) {
    const { code, calls } = await publish("cli-publish", { published: all.slice(0, 2), known: all, tags: [other] })
    const published = calls.filter((call) => call.startsWith("npm publish"))
    expect({ code, channels: published.map((call) => call.split(" --tag ")[1]) }).toEqual({ code: 0, channels: [...all.slice(2), ...all.slice(2)].map(() => channel) })
    expect(calls).toContain("git ls-remote --tags --refs origin refs/tags/cli-v*")
  }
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
}, 30_000)

test.concurrent("a version another commit began is left to that commit's run", async () => {
  const from = "f".repeat(40)
  for (const published of [all.slice(0, 2), all]) {
    expect((await publish("cli-preflight", { published, from })).stdout).toBe(`- cli: ${version} is half published from ${from}: re-run the release workflow of that commit to finish it\ncli=0\n`)
    expect(await publish("cli-publish", { published, from })).toMatchObject({ code: 0, log: [] })
  }
}, 30_000)

test.concurrent("the release script starts with the stand-ins alone, and without a login", async () => {
  const refused = (spoil: Before["spoil"], message: string) => expect(publish("cli-publish", { spoil })).rejects.toThrow(`refusing to start${message}`)
  for (const name of Object.keys(NPM_RELEASE)) {
    await refused(({ PATH }) => chmod(join(PATH!, name), 0o644), `: ${name} is `)
    await refused(({ PATH }) => rm(join(PATH!, name)), `: ${name} is `)
    await refused(({ PATH }) => Bun.write(join(PATH!, name), "#!/bin/sh\n"), `: ${name} is `)
  }
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN", "NPM_CONFIG_USERCONFIG"]) await refused((env) => (env[name] = "another"), ` with ${name}`)
  for (const file of [".npmrc", ".config/gh/hosts.yml", ".gitconfig", ".git-credentials", ".netrc"]) await refused(({ HOME }) => Bun.write(join(HOME!, file), ""), ` with ${file.replace("/hosts.yml", "")}`)
}, 30_000)
