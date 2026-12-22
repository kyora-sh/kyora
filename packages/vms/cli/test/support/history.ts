import { afterAll, afterEach, beforeEach, expect } from "bun:test"
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { KEY, startFakeVmd, TOKEN, type FakeVmd } from "./fake-vmd"
import { baseEnv, GIT_ENV, sh, tempDir, transcripts, write } from "./fixtures"

/** a staged file named like a glob, as far as the disk takes one: Windows has no * in a name */
export const STAGED = process.platform === "win32" ? "staged [x].txt" : "staged [x]*.txt"

/** what a careless .git holds: every one must stay on this machine */
export const SECRETS = {
  token: "ghp_T0kenInTheRemoteUrl0000000000000000",
  header: "hdr-SECRET-4f2a91c0",
  scopedHeader: "scoped-hdr-SECRET-7e11",
  helper: "helper-SECRET-9b1c33",
  insteadOf: "insteadof-SECRET-77aa20",
  ssh: "sshkey-SECRET-3e3e55",
  include: "include-SECRET-5d5d66",
  hook: "hook-SECRET-6c6c77",
  module: "module-SECRET-8a8a88",
  lfs: "lfs-SECRET-1f1f99",
  worktree: "worktree-SECRET-0b0b11",
  env: "dotenv-SECRET-2b2b22",
}
const secretValues = Object.values(SECRETS)

export let root: string
export let vmd: FakeVmd

export function useHistory() {
  beforeEach(async () => {
    root = await tempDir("history")
    vmd = await startFakeVmd()
  })

  afterEach(async () => {
    await vmd.stop()
    await rm(root, { recursive: true, force: true })
  })

  afterAll(() => {
    expect(transcripts.length).toBeGreaterThan(0)
    for (const text of transcripts) {
      for (const secret of [KEY, TOKEN, ...secretValues]) expect(text).not.toContain(secret)
    }
  })
}

export const env = (extra: Record<string, string | undefined> = {}) => baseEnv(vmd.url, extra)

/** stdout of a command as it is, trailing newline and all */
export function run(cmd: string[], cwd: string, extra: Record<string, string> = {}): string {
  const result = Bun.spawnSync(cmd, { cwd, env: { ...GIT_ENV, ...extra }, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

/**
 * main: m1..m4; feature (checked out) branches off m3 with f1, f2; main then gets m5.
 * The config and .git carry every kind of secret, and the worktree every kind of
 * change git status tells apart.
 */
export async function makeHistoryRepo(parent: string): Promise<string> {
  const repo = join(parent, "hist")
  await mkdir(repo, { recursive: true })
  sh(["git", "init", "--quiet", "-b", "main"], repo)
  await write(repo, ".gitignore", ".env\ntarget/\n")
  for (let i = 1; i <= 4; i++) {
    await write(repo, `src/m${i}.txt`, `main ${i}\n`)
    await write(repo, "src/shared.txt", `${"shared\n".repeat(i)}`)
    sh(["git", "add", "-A"], repo)
    sh(["git", "commit", "--quiet", "-m", `m${i}`], repo)
  }
  sh(["git", "checkout", "--quiet", "-b", "feature", "HEAD~1"], repo)
  for (let i = 1; i <= 2; i++) {
    await write(repo, `feature${i}.txt`, `feature ${i}\n`)
    sh(["git", "add", "-A"], repo)
    sh(["git", "commit", "--quiet", "-m", `f${i}`], repo)
  }
  sh(["git", "checkout", "--quiet", "main"], repo)
  await write(repo, "src/m5.txt", "main 5\n")
  sh(["git", "add", "-A"], repo)
  sh(["git", "commit", "--quiet", "-m", "m5"], repo)
  sh(["git", "checkout", "--quiet", "feature"], repo)
  sh(["git", "update-ref", "refs/remotes/origin/main", "main"], repo)
  sh(["git", "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], repo)

  const config = (key: string, value: string) => sh(["git", "config", key, value], repo)
  config("remote.origin.url", `https://x-access-token:${SECRETS.token}@github.com/acme/widgets.git`)
  config("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
  config("http.extraheader", `Authorization: Bearer ${SECRETS.header}`)
  config("http.https://github.com/.extraheader", `AUTHORIZATION: basic ${SECRETS.scopedHeader}`)
  config("credential.helper", `!f() { echo password=${SECRETS.helper}; }; f`)
  config(`url.https://${SECRETS.insteadOf}@github.com/.insteadOf`, "https://github.com/")
  config("core.sshCommand", `ssh -i /keys/${SECRETS.ssh}`)
  await write(repo, ".git/secret.inc", `[user]\n\tsigningkey = ${SECRETS.include}\n`)
  config("include.path", "secret.inc")
  await write(repo, ".git/hooks/pre-push", `#!/bin/sh\necho ${SECRETS.hook}\n`, 0o755)
  await write(repo, ".git/modules/vendored/config", `[http]\n\textraheader = X-Token: ${SECRETS.module}\n`)
  await write(repo, `.git/lfs/objects/ab/cd/abcd${"0".repeat(60)}`, `${SECRETS.lfs}\n`)
  await write(repo, ".env", `API_KEY=${SECRETS.env}\n`)

  // one of each: modified, untracked, staged new (with a name pathspecs would misread),
  // staged modified, staged and then edited again, staged deletion, deleted in the worktree only
  await write(repo, "src/m1.txt", "main 1, edited here\n")
  await write(repo, "notes/todo.txt", "untracked\n")
  await write(repo, STAGED, "staged new\n")
  await write(repo, "src/m2.txt", "main 2, staged edit\n")
  await write(repo, "src/shared.txt", "shared, staged\n")
  sh(["git", "add", "--", STAGED, "src/m2.txt", "src/shared.txt"], repo)
  await write(repo, "src/shared.txt", "shared, staged\nand then edited\n")
  sh(["git", "rm", "--quiet", "src/m3.txt"], repo)
  await rm(join(repo, "feature1.txt"))
  return repo
}

/** every byte of every file under dir, and every object git can read there, as one string */
export async function everything(dir: string): Promise<string> {
  const parts: string[] = []
  const walk = async (path: string) => {
    for (const name of await readdir(path)) {
      const abs = join(path, name)
      const stats = await lstat(abs)
      if (stats.isDirectory()) await walk(abs)
      else if (stats.isFile()) parts.push(await readFile(abs, "latin1"))
    }
  }
  await walk(dir)
  if (await lstat(join(dir, ".git")).catch(() => null)) parts.push(run(["git", "cat-file", "--batch-all-objects", "--batch"], dir))
  return parts.join("\n")
}

export function expectNoSecrets(text: string): void {
  for (const secret of secretValues) expect(text).not.toContain(secret)
}

export async function commitOn(repo: string, branch: string, from: string, subject: string): Promise<void> {
  sh(["git", "checkout", "--quiet", "-B", branch, from], repo)
  await write(repo, `${subject}.txt`, `${subject}\n`)
  sh(["git", "add", "-A"], repo)
  sh(["git", "commit", "--quiet", "-m", subject], repo)
}

/** main m1..m6, feature (checked out) with f1, f2 off m4; cloned --depth 3, every branch */
export async function shallowClone(parent: string): Promise<string> {
  const source = join(parent, "source")
  await mkdir(source)
  sh(["git", "init", "--quiet", "-b", "main"], source)
  for (let i = 1; i <= 6; i++) {
    await write(source, `m${i}.txt`, `m${i}\n`)
    sh(["git", "add", "-A"], source)
    sh(["git", "commit", "--quiet", "-m", `m${i}`], source)
  }
  for (const name of ["f1", "f2"]) await commitOn(source, "feature", name === "f1" ? "main~2" : "feature", name)
  sh(["git", "checkout", "--quiet", "main"], source)
  const clone = join(parent, "clone")
  sh(["git", "clone", "--quiet", "--depth", "3", "--no-single-branch", `file://${source}`, clone])
  sh(["git", "checkout", "--quiet", "feature"], clone)
  await write(clone, "m1.txt", "not in the clone's history\n")
  expect(sh(["git", "rev-parse", "--is-shallow-repository"], clone)).toBe("true")
  return clone
}
