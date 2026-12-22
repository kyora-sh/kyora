import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { cleanRemoteUrl, gitMax, GIT_MAX, verifyBundle } from "./history"
import { sh, tempDir, write } from "../test/support/fixtures"
import { everything, makeHistoryRepo, SECRETS } from "../test/support/history"

setDefaultTimeout(60_000)

let root: string
beforeEach(async () => { root = await tempDir("history") })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

describe("cleanRemoteUrl", () => {
  test("takes credentials, queries and fragments out, and keeps only transports that name a server", () => {
    const cases: [string, string | null][] = [
      [`https://x-access-token:${SECRETS.token}@github.com/acme/widgets.git`, "https://github.com/acme/widgets.git"],
      [`https://${SECRETS.token}@github.com/acme/widgets.git`, "https://github.com/acme/widgets.git"],
      [`https://github.com/acme/widgets.git?access_token=${SECRETS.token}#frag`, "https://github.com/acme/widgets.git"],
      ["http://localhost:8080/r.git", "http://localhost:8080/r.git"],
      ["ssh://git@github.com:2222/acme/widgets.git", "ssh://git@github.com:2222/acme/widgets.git"],
      [`ssh://deploy:${SECRETS.token}@git.example.com/w.git`, "ssh://git.example.com/w.git"],
      ["git://git.example.com/w.git", "git://git.example.com/w.git"],
      ["git@github.com:acme/widgets.git", "git@github.com:acme/widgets.git"],
      [`${SECRETS.token}@github.com:acme/widgets.git`, "github.com:acme/widgets.git"],
      ["gitlab.example.com:group/w.git", "gitlab.example.com:group/w.git"],
      [`git@github.com:acme/widgets.git?access_token=${SECRETS.token}#frag`, "git@github.com:acme/widgets.git"],
      ["-x:acme/widgets.git", null],
      ["git@-x:acme/widgets.git", null],
      ["ssh://-x/acme/widgets.git", null],
      ["C:/src/widgets", null],
      ["C:\\src\\widgets", null],
      ["\\\\server\\C:\\widgets", null],
      ["ssh://%2dx/acme/widgets.git", null],
      // what git would read as host "user", with the token in the path: an @ left over means no origin
      [`user:${SECRETS.token}@github.com:acme/widgets.git`, null],
      [`https://github.com/${SECRETS.token}@acme/widgets.git`, null],
      ["/Users/me/src/widgets", null],
      ["./widgets", null],
      ["../widgets", null],
      ["file:///Users/me/src/widgets", null],
      [`ext::ssh -i ${SECRETS.ssh} host %S 'repo'`, null],
      ["fd::17", null],
      ["https://github.com/acme/w .git", null],
      ["", null],
    ]
    for (const [raw, clean] of cases) expect([raw, cleanRemoteUrl(raw)]).toEqual([raw, clean])
  })
})

describe("gitMax", () => {
  test("1 GiB unless KYORA_VMS_GIT_MAX says otherwise", () => {
    expect(gitMax({})).toBe(GIT_MAX)
    expect(gitMax({ KYORA_VMS_GIT_MAX: "200M" })).toBe(200 * 1024 ** 2)
    expect(gitMax({ KYORA_VMS_GIT_MAX: "2" })).toBe(2 * 1024 ** 3)
    expect(() => gitMax({ KYORA_VMS_GIT_MAX: "lots" })).toThrow("KYORA_VMS_GIT_MAX")
  })
})

/** subject → commit, for every commit in the repo */
const commitsBySubject = (repo: string) => Object.fromEntries(sh(["git", "log", "--all", "--format=%s %H"], repo).split("\n").map((line) => [line.slice(0, line.lastIndexOf(" ")), line.slice(line.lastIndexOf(" ") + 1)]))

const OLD_SECRET = "committed-then-deleted-SECRET-9f9f"

/** r1 commits a secret, B deletes it and is main: whatever branches off B must not carry r1 along */
async function baseRepo(parent: string): Promise<string> {
  const repo = join(parent, "graph")
  await mkdir(repo, { recursive: true })
  sh(["git", "init", "--quiet", "-b", "main"], repo)
  await write(repo, "app.txt", "app\n")
  await write(repo, "old.env", `TOKEN=${OLD_SECRET}\n`)
  sh(["git", "add", "-A"], repo)
  sh(["git", "commit", "--quiet", "-m", "r1"], repo)
  sh(["git", "rm", "--quiet", "old.env"], repo)
  sh(["git", "commit", "--quiet", "-m", "B"], repo)
  return repo
}

describe("verifyBundle", () => {
  test("refuses a bundle with a commit outside the selection, or a ref to anything else", async () => {
    const repo = await baseRepo(root)
    const bundle = join(root, "all.bundle")
    sh(["git", "bundle", "create", bundle, "main"], repo)
    const names = commitsBySubject(repo)
    const options = { objectFormat: "sha1", dir: root }
    const both = new Set([names.B!, names.r1!])
    expect(await verifyBundle(bundle, { commits: both, shallow: [] }, new Set(), options)).toBe(2)
    await expect(verifyBundle(bundle, { commits: new Set([names.B!]), shallow: [names.B!] }, new Set(), options)).rejects.toThrow(
      `--git: refusing to send the history: the bundle holds 1 commit outside the history asked for (${names.r1}); nothing was uploaded`,
    )
    await expect(verifyBundle(bundle, { commits: new Set([names.r1!]), shallow: [] }, new Set(), options)).rejects.toThrow(`refs to ${names.B}`)
  })

  test("refuses a bundle in which a selected commit cannot be reached, as the sandbox's shallow repository would see it", async () => {
    const repo = await baseRepo(root)
    const bundle = join(root, "all.bundle")
    sh(["git", "bundle", "create", bundle, "main"], repo)
    const names = commitsBySubject(repo)
    // r1 is in the bundle, but B is cut there: nothing reaches r1
    await expect(verifyBundle(bundle, { commits: new Set([names.B!, names.r1!]), shallow: [names.B!] }, new Set(), { objectFormat: "sha1", dir: root })).rejects.toThrow(
      `--git: refusing to send the history: 1 commit of the history asked for would not be reachable in the sandbox (${names.r1}); nothing was uploaded`,
    )
  })
})

describe("the fixture", () => {
  test("holds every secret where a careless .git would", async () => {
    const repo = await makeHistoryRepo(root)
    const dotGit = await everything(join(repo, ".git"))
    for (const [name, secret] of Object.entries(SECRETS)) {
      if (name === "env" || name === "worktree") continue
      expect([name, dotGit.includes(secret)]).toEqual([name, true])
    }
    expect(await Bun.file(join(repo, ".env")).text()).toContain(SECRETS.env)
    // and git reads them: a GitHub URL is rewritten to carry a token
    expect(sh(["git", "ls-remote", "--get-url", "https://github.com/acme/widgets.git"], repo)).toContain(SECRETS.insteadOf)
    expect(sh(["git", "config", "user.signingkey"], repo)).toBe(SECRETS.include)
  })
})
