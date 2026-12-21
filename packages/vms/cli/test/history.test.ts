import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { cli, sh, tempDir, write } from "./support/fixtures"
import { commitOn, env, everything, expectNoSecrets, makeHistoryRepo, root, run, SECRETS, shallowClone, useHistory, vmd } from "./support/history"

// each test runs git and the CLI for real, several times
setDefaultTimeout(60_000)

useHistory()

const IMPORT = ".git/kyora-import"

/** git's view, printed in sections, the same way here and in the sandbox */
const VIEW = [
  "echo '== status'; git status --porcelain=v1 --untracked-files=all",
  "echo '== diff HEAD'; git diff HEAD",
  "echo '== unstaged'; git diff",
  "echo '== staged'; git diff --cached",
  "echo '== head'; git rev-parse HEAD; git symbolic-ref -q HEAD || echo detached",
].join("; ")
const BASE_VIEW = [
  VIEW,
  "echo '== diff base'; git diff origin/main",
  "echo '== three dots'; git diff origin/main...HEAD",
  "echo '== log'; git log --format='%H %s' origin/main..HEAD",
  "echo '== merge base'; git merge-base origin/main HEAD",
].join("; ")

describe("a shallow checkout as the source", () => {
  test("run --git from it: the sandbox's git sees what git sees here", async () => {
    const clone = await shallowClone(root)
    const view = `${VIEW}; git log --format=%s; git rev-parse --is-shallow-repository`
    const result = await cli(["run", "--git", "--", "sh", "-c", view], { cwd: clone, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], clone))
    expect(result.stdout).toEndWith("f2\nf1\nm4\ntrue\n")
  })
})

describe("kyora vms run --git", () => {
  test("the sandbox's git sees what git sees here: status, staged changes, diff against HEAD", async () => {
    const repo = await makeHistoryRepo(root)
    const here = run(["sh", "-c", VIEW], repo)
    const result = await cli(["run", "--git", "--keep", "--", "sh", "-c", `${VIEW}; echo '== remote'; git remote -v; echo '== shallow'; git rev-parse --is-shallow-repository; git rev-list --count HEAD`], { cwd: repo, env: env() })

    expect(result.code).toBe(0)
    const [view, extra] = result.stdout.split("== remote\n")
    expect(view).toBe(here)
    // the sandbox shows the local changes, so there are some
    expect(here).toContain(" M src/m1.txt\n")
    expect(here).toContain('A  "staged [x]*.txt"\n')
    expect(here).toContain("M  src/m2.txt\n")
    expect(here).toContain("MM src/shared.txt\n")
    expect(here).toContain("D  src/m3.txt\n")
    expect(here).toContain(" D feature1.txt\n")
    expect(here).toContain("?? notes/todo.txt\n")
    expect(extra).toBe("origin\thttps://github.com/acme/widgets.git (fetch)\norigin\thttps://github.com/acme/widgets.git (push)\n== shallow\nfalse\n5\n")
    expect(result.stderr).toMatch(/upload .* · git history \S+ \S+ \(5 commits\) \S+ · exec \S+ · exit 0/)

    // nothing of the local .git in the sandbox, and nothing left of the import
    const [id] = [...vmd.sandboxes.keys()]
    const work = vmd.work(id!)
    expectNoSecrets(await everything(work))
    expect(await lstat(join(work, IMPORT)).catch(() => null)).toBeNull()
    const config = await readFile(join(work, ".git/config"), "utf8")
    for (const key of ["extraheader", "credential", "insteadOf", "sshCommand", "include", "x-access-token"]) expect(config).not.toContain(key)
    expect(await readdir(join(work, ".git"))).not.toContain("modules")
    expect(await readdir(join(work, ".git"))).not.toContain("lfs")
    expect(await lstat(join(work, ".git/hooks")).catch(() => null)).toBeNull()
    expect(await lstat(join(work, ".env")).catch(() => null)).toBeNull()
  })

  test("--git-base: diff against the base, its log and merge base, and no further back", async () => {
    const repo = await makeHistoryRepo(root)
    const here = run(["sh", "-c", BASE_VIEW], repo)
    const result = await cli(["run", "--git-base", "origin/main", "--", "sh", "-c", `${BASE_VIEW}; echo '== count'; git rev-list --count --all; git rev-parse --is-shallow-repository`], {
      cwd: repo,
      env: env(),
    })
    expect(result.code).toBe(0)
    const [view, count] = result.stdout.split("== count\n")
    expect(view).toBe(here)
    expect(here).toContain("== log\n")
    expect(here.split("== log\n")[1]!.split("\n== merge base")[0]!.trim().split("\n")).toHaveLength(2)
    // f1, f2, m3, m4, m5
    expect(count).toBe("5\ntrue\n")
    expect(result.stderr).toMatch(/git history \S+ \S+ \(5 commits, shallow\)/)
  })

  test("run --git with the command's stream cut twice: git's view is the same, the output whole", async () => {
    const repo = await makeHistoryRepo(root)
    const here = run(["sh", "-c", VIEW], repo)
    const tail = Array.from({ length: 30 }, (_, i) => `tail ${i + 1}\n`).join("")
    // the cuts fall in the command's own stream (the history's setup is kyora'ss, and not resumable)
    vmd.options.cutAfter = [Math.floor(here.length / 2), 60]
    const result = await cli(["run", "--git", "--", "sh", "-c", `${VIEW}; for i in $(seq 1 30); do echo tail $i; sleep 0.01; done`], {
      cwd: repo,
      env: env({ KYORA_VMS_REATTACH_BASE_MS: "40" }),
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(here + tail)
    expect(result.stderr.split("\n").filter((line) => line === "[kyora-vms] reconnecting…")).toHaveLength(2)
    expect(vmd.cuts).toBe(2)
  })

  test("--git-depth 1: HEAD alone, shallow, still diffable", async () => {
    const repo = await makeHistoryRepo(root)
    const here = run(["sh", "-c", VIEW], repo)
    const result = await cli(["run", "--git-depth", "1", "--json", "--", "sh", "-c", `${VIEW}; git rev-list --count HEAD`], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
    const types = events.map((event) => event.type)
    expect(types.filter((type) => type !== "stdout")).toEqual(["sandbox", "upload", "git", "started", "exit", "summary"])
    expect(types.indexOf("git")).toBeLessThan(types.indexOf("stdout"))
    const git = events.find((event) => event.type === "git")
    expect(git).toMatchObject({ commits: 1, shallow: true, branch: "refs/heads/feature", base: null, staged: 4, head: sh(["git", "rev-parse", "HEAD"], repo) })
    expect(git.bytes).toBeGreaterThan(0)
    expect(events.at(-1)).toMatchObject({ type: "summary", git: { commits: 1, shallow: true }, exitCode: 0 })
    expect(events.at(-1).timings.gitMs).toBeGreaterThanOrEqual(0)
    const stdout = events.filter((event) => event.type === "stdout").map((event) => event.data).join("")
    expect(stdout).toBe(`${here}1\n`)
  })

  test("a sparse checkout: what it leaves out of the worktree is not shown as deleted", async () => {
    const repo = await makeHistoryRepo(root)
    sh(["git", "sparse-checkout", "set", "--no-cone", "/*", "!/feature2.txt"], repo)
    expect(await lstat(join(repo, "feature2.txt")).catch(() => null)).toBeNull()
    const here = run(["sh", "-c", VIEW], repo)
    expect(here).not.toContain("feature2.txt")
    const result = await cli(["run", "--git", "--", "sh", "-c", `${VIEW}; git ls-files -t feature2.txt`], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(`${here}S feature2.txt\n`)

    // src/ out as well, with a staged edit in it that has no file here any more: still staged
    sh(["git", "sparse-checkout", "set", "--no-cone", "/*", "!/feature2.txt", "!/src/"], repo)
    expect(await lstat(join(repo, "src/m2.txt")).catch(() => null)).toBeNull()
    const sparser = run(["sh", "-c", VIEW], repo)
    expect(sparser).toContain("M  src/m2.txt\n")
    const again = await cli(["run", "--git", "--", "sh", "-c", VIEW], { cwd: repo, env: env() })
    expect(again.code).toBe(0)
    expect(again.stdout).toBe(sparser)
  })

  test("a SHA-256 repository stays one", async () => {
    const repo = join(root, "sha256")
    await mkdir(repo)
    sh(["git", "init", "--quiet", "-b", "main", "--object-format=sha256"], repo)
    await write(repo, "a.txt", "a\n")
    sh(["git", "add", "-A"], repo)
    sh(["git", "commit", "--quiet", "-m", "a"], repo)
    await write(repo, "a.txt", "a, edited\n")
    const view = "git rev-parse --show-object-format; git rev-parse HEAD; git status --porcelain"
    const result = await cli(["run", "--git", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], repo))
    expect(result.stdout).toStartWith("sha256\n")
  })

  test("a detached HEAD stays detached", async () => {
    const repo = await makeHistoryRepo(root)
    sh(["git", "checkout", "--quiet", "--detach"], repo)
    const view = "git rev-parse HEAD; git symbolic-ref -q HEAD || echo detached; git branch --list; git status | head -n 1"
    const result = await cli(["run", "--git", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    const short = sh(["git", "rev-parse", "--short", "HEAD"], repo)
    expect(result.stdout).toBe(`${sh(["git", "rev-parse", "HEAD"], repo)}\ndetached\n* (HEAD detached at ${short})\nHEAD detached at ${short}\n`)
  })

  test("a linked worktree: its own HEAD and history, nothing of the main .git it points into", async () => {
    const repo = await makeHistoryRepo(root)
    const worktree = join(root, "wt")
    sh(["git", "worktree", "add", "--quiet", "-b", "wt-branch", worktree, "main"], repo)
    await write(repo, ".git/worktrees/wt/secret", SECRETS.worktree)
    await write(worktree, "src/m5.txt", "main 5, edited in the worktree\n")
    expect((await readFile(join(worktree, ".git"), "utf8")).startsWith("gitdir: ")).toBe(true)

    const here = run(["sh", "-c", VIEW], worktree)
    const result = await cli(["run", "--git", "--keep", "--", "sh", "-c", VIEW], { cwd: worktree, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(here)
    expect(here).toContain("refs/heads/wt-branch")
    expect(here).toContain(" M src/m5.txt")
    const work = vmd.work([...vmd.sandboxes.keys()][0]!)
    expect((await lstat(join(work, ".git"))).isDirectory()).toBe(true)
    expectNoSecrets(await everything(work))
  })

  test("a submodule's files go up as today; its .git/modules and history do not", async () => {
    const sub = join(root, "sub")
    await mkdir(sub)
    sh(["git", "init", "--quiet", "-b", "main"], sub)
    await write(sub, "lib.txt", "library\n")
    sh(["git", "add", "-A"], sub)
    sh(["git", "commit", "--quiet", "-m", "lib"], sub)
    const parent = join(root, "parent")
    await mkdir(parent)
    sh(["git", "init", "--quiet", "-b", "main"], parent)
    await write(parent, "app.txt", "app\n")
    sh(["git", "add", "-A"], parent)
    sh(["git", "commit", "--quiet", "-m", "app"], parent)
    sh(["git", "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub, "vendor/sub"], parent)
    sh(["git", "commit", "--quiet", "-m", "sub"], parent)
    sh(["git", "config", "http.extraheader", `X-Token: ${SECRETS.module}`], join(parent, "vendor/sub"))
    await write(parent, "app.txt", "app, edited\n")

    const here = run(["sh", "-c", VIEW], parent)
    const result = await cli(["run", "--git", "--keep", "--", "sh", "-c", `${VIEW}; cat vendor/sub/lib.txt`], { cwd: parent, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(`${here}library\n`)
    const work = vmd.work([...vmd.sandboxes.keys()][0]!)
    expect(await lstat(join(work, "vendor/sub/.git")).catch(() => null)).toBeNull()
    expect(await readdir(join(work, ".git"))).not.toContain("modules")
    expectNoSecrets(await everything(work))
  })

  test("what cannot go up stops the run before a sandbox exists", async () => {
    const repo = await makeHistoryRepo(root)
    const tooBig = await cli(["run", "--git", "--", "true"], { cwd: repo, env: env({ KYORA_VMS_GIT_MAX: "1K" }) })
    expect(tooBig.code).toBe(125)
    expect(tooBig.stderr).toMatch(/--git: .* over the 1\.0 KB --git sends; send less with --git-depth N or --git-base REF, or raise KYORA_VMS_GIT_MAX/)

    const sub = await cli(["run", "--git", "--dir", "src", "--", "true"], { cwd: repo, env: env() })
    expect(sub.code).toBe(125)
    expect(sub.stderr).toContain("must be the repo's top level")

    const both = await cli(["run", "--git", "--no-git", "--", "true"], { cwd: repo, env: env() })
    expect(both.code).toBe(125)
    expect(both.stderr).toContain("does not go with --no-git")

    const depth = await cli(["run", "--git-depth", "0", "--", "true"], { cwd: repo, env: env() })
    expect(depth.stderr).toContain("--git-depth must be a whole number above zero")
    const flag = await cli(["run", "--git-base=--all", "--", "true"], { cwd: repo, env: env() })
    expect(flag.stderr).toContain("--git-base takes a commit or ref")
    expect((await cli(["push", "sb_x", "--git-base", "nope"], { cwd: repo, env: env() })).stderr).toContain("--git-base nope: not a commit")
    expect(vmd.created).toHaveLength(0)
  })

  test("a 413 says how much of the upload was history", async () => {
    const repo = await makeHistoryRepo(root)
    vmd.options.uploadLimit = 256
    const result = await cli(["run", "--git", "--", "true"], { cwd: repo, env: env() })
    expect(result.code).toBe(125)
    expect(result.stderr).toMatch(/the upload carried \S+ \S+ of git history \(--git\); --git-depth N or --git-base REF send less/)
    expect(vmd.destroyed).toHaveLength(1)
    expect(vmd.execs).toHaveLength(0)
  })

  test("a setup that fails in the sandbox fails the run, with its reason", async () => {
    const repo = await makeHistoryRepo(root)
    // an exec that says no, as a guest without git would
    vmd.options.exec = () => new Response(`${JSON.stringify({ type: "stderr", data: "sh: git: not found\n" })}\n${JSON.stringify({ type: "exit", code: 127, signal: null })}\n`)
    const result = await cli(["run", "--git", "--", "true"], { cwd: repo, env: env() })
    expect(result.code).toBe(125)
    expect(result.stderr).toContain("--git: setting up /work/.git in the sandbox failed (exit 127): sh: git: not found")
    expect(vmd.destroyed).toHaveLength(1)
  })
})

describe("kyora vms push --git", () => {
  test("sets up .git where it pushed to, and a second push replaces it", async () => {
    const repo = await makeHistoryRepo(root)
    const id = (await cli(["create"], { cwd: root, env: env() })).stdout.trim()
    const first = await cli(["push", id, repo, "--git-depth", "1", "--dest", "/work/app"], { cwd: root, env: env() })
    expect(first.code).toBe(0)
    expect(first.stdout).toMatch(/to \/work\/app with git history \S+ \S+ \(1 commit, shallow\) in /)
    const shallow = await cli(["exec", id, "--cwd", "app", "--", "sh", "-c", "git rev-list --count HEAD; git rev-parse --is-shallow-repository"], { cwd: root, env: env() })
    expect(shallow.stdout).toBe("1\ntrue\n")

    const second = await cli(["push", id, repo, "--git", "--dest", "/work/app", "--json"], { cwd: root, env: env() })
    expect(second.code).toBe(0)
    expect(JSON.parse(second.stdout).git).toMatchObject({ commits: 5, shallow: false })
    const here = run(["sh", "-c", VIEW], repo)
    const full = await cli(["exec", id, "--cwd", "app", "--", "sh", "-c", `${VIEW}; git rev-list --count HEAD; git rev-parse --is-shallow-repository`], { cwd: root, env: env() })
    expect(full.stdout).toBe(`${here}5\nfalse\n`)
    expectNoSecrets(await everything(vmd.work(id)))
  })

  test("what a push whose setup never ran left behind does not leak into the next one", async () => {
    const repo = await makeHistoryRepo(root)
    const id = (await cli(["create"], { cwd: root, env: env() })).stdout.trim()
    // the setup is cut off: the shallow list and the index files of --git-depth 1 stay in the sandbox
    vmd.options.exec = () => new Response(`${JSON.stringify({ type: "error", message: "guest agent vanished" })}\n`)
    const cut = await cli(["push", id, repo, "--git-depth", "1"], { cwd: root, env: env() })
    expect(cut.code).toBe(125)
    expect(cut.stderr).toContain("--git: setting up /work/.git in the sandbox failed")
    expect((await readFile(join(vmd.work(id), IMPORT, "shallow"), "utf8")).trim()).toBe(sh(["git", "rev-parse", "HEAD"], repo))

    // meanwhile nothing is staged any more here, and all of the history goes up
    sh(["git", "reset", "--quiet"], repo)
    vmd.options.exec = undefined
    const pushed = await cli(["push", id, repo, "--git"], { cwd: root, env: env() })
    expect(pushed.code).toBe(0)
    const here = run(["sh", "-c", VIEW], repo)
    const view = await cli(["exec", id, "--", "sh", "-c", `${VIEW}; git rev-list --count HEAD; git rev-parse --is-shallow-repository`], { cwd: root, env: env() })
    expect(view.stdout).toBe(`${here}5\nfalse\n`)
  })
})

async function received(repo: string, options: { depth?: number; base?: string; shards?: number } = {}) {
  const tmp = await tempDir("git-tmp")
  try {
    const id = (await cli(["create"], { cwd: root, env: env() })).stdout.trim()
    const archives: string[][] = []
    let setup: string[] = []
    vmd.options.onUnpack = (names) => archives.push(names)
    vmd.options.onExec = (_, body) => {
      setup = body.cmd
      return new Response('{"type":"exit","code":0,"signal":null}\n')
    }
    const args = ["push", id, repo, "--git", "--json"]
    if (options.depth) args.push("--git-depth", String(options.depth))
    if (options.base) args.push("--git-base", options.base)
    if (options.shards) args.push("--shards", String(options.shards))
    const result = await cli(args, { cwd: root, env: env({ TMPDIR: tmp }) })
    expect(result.code).toBe(0)
    expect((await readdir(tmp, { recursive: true })).some((path) => path.endsWith("history.bundle"))).toBe(false)
    const work = vmd.work(id)
    const file = (name: string) => readFile(join(work, IMPORT, name), "utf8")
    const { git, rawBytes } = JSON.parse(result.stdout)
    return { work, file, archives, setup, git, rawBytes, bundle: join(work, IMPORT, "history.bundle") }
  } finally {
    delete vmd.options.onExec
    delete vmd.options.onUnpack
    await rm(tmp, { recursive: true, force: true })
  }
}

describe("the history sent by push --git", () => {
  test("the archive carries the tree and a bundle, and nothing of .git's config, hooks, modules or LFS", async () => {
    const repo = await makeHistoryRepo(root)
    const { work, archives, git, rawBytes, setup, bundle, file } = await received(repo)
    const names = archives.flat()
    expect(names.filter((name) => name.startsWith(".git/"))).toEqual(["history.bundle", "index", "refs", "shallow", "skip-worktree", "unstage"].map((name) => join(IMPORT, name)))
    expect(names).not.toContain(".env")
    expect(names.filter((name) => !name.startsWith(".git/")).sort()).toEqual([".gitignore", "feature2.txt", "notes/todo.txt", "src/m1.txt", "src/m2.txt", "src/shared.txt", "staged [x]*.txt"])
    const raw = Buffer.concat(await Promise.all(names.map((name) => readFile(join(work, name)))))
    expect(rawBytes).toBe(raw.length)
    expectNoSecrets(raw.toString("latin1"))
    expect(raw.toString("latin1")).not.toContain("x-access-token")
    expect(git.bytes).toBe((await lstat(bundle)).size)
    expect(setup.slice(-4)).toEqual(["sha1", sh(["git", "rev-parse", "HEAD"], repo), "refs/heads/feature", "https://github.com/acme/widgets.git"])
    const scratch = join(root, "scratch")
    await mkdir(scratch)
    sh(["git", "init", "--quiet", "--bare", scratch])
    sh(["git", "bundle", "unbundle", join(bundle)], scratch)
    expectNoSecrets(run(["git", "cat-file", "--batch-all-objects", "--batch"], scratch))
    const blob = (path: string) => sh(["git", "rev-parse", `:${path}`], repo)
    for (const path of ["src/m2.txt", "src/shared.txt", "staged [x]*.txt"]) expect(sh(["git", "cat-file", "-t", blob(path)], scratch)).toBe("blob")

    expect(git).toMatchObject({
      branch: "refs/heads/feature",
      base: null,
      commits: 5,
      shallow: false,
      staged: 4,
    })
    expect(git.head).toBe(sh(["git", "rev-parse", "HEAD"], repo))
    expect(await file("index")).toBe(["src/m2.txt", "src/shared.txt", "staged [x]*.txt"].map((path) => `100644 ${blob(path)}\t${path}\0`).join(""))
    expect(await file("unstage")).toBe("src/m3.txt\0")
    expect(await file("refs")).toBe(`${git.head} refs/heads/feature\n`)
    expect(await file("shallow")).toBe("")
    expect(await file("skip-worktree")).toBe("")
  })

  test("a big bundle goes up as a shard of its own", async () => {
    const repo = await makeHistoryRepo(root)
    const { archives } = await received(repo, { shards: 16 })
    const bundle = join(IMPORT, "history.bundle")
    expect(archives.filter((names) => names.includes(bundle))).toEqual([[bundle]])
  })

  test("--git-depth and --git-base bound the history; the shallow list goes along", async () => {
    const repo = await makeHistoryRepo(root)
    const shallowList = async (options: { depth?: number; base?: string }) => {
      const { git, file } = await received(repo, options)
      return { commits: git.commits, shallow: git.shallow, list: (await file("shallow")).split("\n").filter(Boolean), base: git.base }
    }
    const m3 = sh(["git", "rev-parse", "main~2"], repo)
    expect(await shallowList({ depth: 1 })).toMatchObject({ commits: 1, shallow: true, list: [sh(["git", "rev-parse", "HEAD"], repo)] })
    expect(await shallowList({ depth: 2 })).toMatchObject({ commits: 2, shallow: true })
    expect(await shallowList({ base: "origin/main" })).toEqual({
      commits: 5,
      shallow: true,
      list: [m3],
      base: { rev: "origin/main", commit: sh(["git", "rev-parse", "main"], repo), ref: "refs/remotes/origin/main" },
    })
    expect((await shallowList({ base: "origin/HEAD" })).base!.ref).toBe("refs/remotes/origin/main")
    expect((await shallowList({ base: m3 })).base!.ref).toBe("refs/kyora/base")
    expect((await shallowList({ base: "origin/main", depth: 4 })).commits).toBe(6)
    expect(await shallowList({ depth: 50 })).toMatchObject({ commits: 5, shallow: false, list: [] })
  })

  test("refuses what it cannot send before creating a sandbox", async () => {
    const repo = await makeHistoryRepo(root)
    const refusal = async (cwd: string, args: string[] = [], extra = {}) => {
      const result = await cli(["run", "--git", ...args, "--", "true"], { cwd, env: env(extra) })
      expect(result.code).toBe(125)
      return result.stderr
    }
    expect(await refusal(join(repo, "src"))).toContain("must be the repo's top level")
    expect(await refusal(repo, ["--git-base", "nope/nope"])).toContain("--git-base nope/nope: not a commit")
    expect(await refusal(repo, [], { KYORA_VMS_GIT_MAX: "0.0625K" })).toMatch(/--git: (HEAD's history is about|the history of HEAD is) \S+ \S+, over the 64 B --git sends/)
    const empty = join(root, "empty")
    await mkdir(empty)
    sh(["git", "init", "--quiet", empty])
    await write(empty, "a.txt", "a\n")
    expect(await refusal(empty)).toContain("has no commits yet")
    const plain = join(root, "plain")
    await write(plain, "a.txt", "a\n")
    expect(await refusal(plain)).toContain("is not in a git repo")
    expect(vmd.created).toHaveLength(0)
  })
})

/** read every bundled object, including unreachable commits */
async function bundled(bundle: string): Promise<{ commits: string[]; contents: string }> {
  const scratch = await tempDir("bundled")
  try {
    sh(["git", "init", "--quiet", "--bare", scratch])
    sh(["git", "bundle", "unbundle", bundle], scratch)
    const objects = run(["git", "cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"], scratch)
    const commits = objects.split("\n").filter((line) => line.startsWith("commit ")).map((line) => line.slice("commit ".length))
    return { commits: commits.sort(), contents: run(["git", "cat-file", "--batch-all-objects", "--batch"], scratch) }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

const commitsBySubject = (repo: string) => Object.fromEntries(sh(["git", "log", "--all", "--format=%s %H"], repo).split("\n").map((line) => [line.slice(0, line.lastIndexOf(" ")), line.slice(line.lastIndexOf(" ") + 1)]))

const OLD_SECRET = "committed-then-deleted-SECRET-9f9f"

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

describe("--git-base keeps to its boundary in a merge graph", () => {
  const bounded = async (repo: string, base: string, allowed: string[]) => {
    const { git, bundle } = await received(repo, { base })
    const { commits, contents } = await bundled(bundle)
    const names = commitsBySubject(repo)
    expect(commits).toEqual(allowed.map((subject) => names[subject]!).sort())
    expect(git.commits).toBe(allowed.length)
    expect(contents).not.toContain(OLD_SECRET)
    return git
  }

  test("HEAD merges two one-commit branches off the base: the base's parent stays home", async () => {
    const repo = await baseRepo(root)
    await commitOn(repo, "a", "main", "a1")
    await commitOn(repo, "b", "main", "b1")
    sh(["git", "checkout", "--quiet", "a"], repo)
    sh(["git", "merge", "--quiet", "--no-ff", "-m", "merge", "b"], repo)
    const history = await bounded(repo, "main", ["merge", "a1", "b1", "B"])
    expect(history.shallow).toBe(true)
  })

  test("an octopus merge off the base", async () => {
    const repo = await baseRepo(root)
    for (const name of ["o1", "o2", "o3"]) await commitOn(repo, name, "main", name)
    sh(["git", "checkout", "--quiet", "-b", "head", "main"], repo)
    sh(["git", "merge", "--quiet", "--no-ff", "-m", "octopus", "o1", "o2", "o3"], repo)
    await bounded(repo, "main", ["octopus", "o1", "o2", "o3", "B"])
  })

  test("criss-cross merges: both merge bases, and nothing below them", async () => {
    const repo = await baseRepo(root)
    await commitOn(repo, "x", "main", "x1")
    await commitOn(repo, "y", "main", "y1")
    const names = commitsBySubject(repo)
    sh(["git", "checkout", "--quiet", "x"], repo)
    sh(["git", "merge", "--quiet", "--no-ff", "-m", "x2", "y"], repo)
    sh(["git", "checkout", "--quiet", "y"], repo)
    sh(["git", "merge", "--quiet", "--no-ff", "-m", "y2", names.x1!], repo)
    await commitOn(repo, "y", "y", "y3")
    await commitOn(repo, "x", "x", "x3")
    expect(sh(["git", "merge-base", "--all", "x", "y"], repo).split("\n").sort()).toEqual([names.x1!, names.y1!].sort())
    await bounded(repo, "y", ["x3", "x2", "x1", "y1", "y2", "y3"])

    const view = "git merge-base --all y HEAD | sort; git diff y...HEAD; git log --format=%s y..HEAD"
    const result = await cli(["run", "--git-base", "y", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], repo))
  })
})

describe("--git-base refuses a cut git cannot make", () => {
  async function repeatedMerges(parent: string, once = false): Promise<{ repo: string; names: Record<string, string> }> {
    const repo = join(parent, "merges")
    await mkdir(repo)
    sh(["git", "init", "--quiet", "-b", "main"], repo)
    await write(repo, "root.txt", "root\n")
    sh(["git", "add", "-A"], repo)
    sh(["git", "commit", "--quiet", "-m", "root"], repo)
    await commitOn(repo, "main", "main", "M1")
    await write(repo, "old.env", `TOKEN=${OLD_SECRET}\n`)
    sh(["git", "add", "-A"], repo)
    sh(["git", "commit", "--quiet", "--amend", "--no-edit"], repo)
    sh(["git", "rm", "--quiet", "old.env"], repo)
    await commitOn(repo, "main", "main", "M2")
    await commitOn(repo, "main", "main", "base")
    const names = commitsBySubject(repo)
    await commitOn(repo, "feature", names.root!, "F1")
    if (!once) sh(["git", "merge", "--quiet", "--no-ff", "-m", "F2", names.M1!], repo)
    sh(["git", "merge", "--quiet", "--no-ff", "-m", "H", names.M2!], repo)
    return { repo, names: commitsBySubject(repo) }
  }

  const short = (id: string) => id.slice(0, 12)

  test("a merge of something older than the merge base, with history behind it: refused, naming the commit and what to do", async () => {
    const { repo, names } = await repeatedMerges(root)
    const message = [
      `--git-base main: ${short(names.F2!)} merges ${short(names.M1!)}, which is older than where HEAD and main meet`,
      `git cannot cut off one parent of a commit and keep the other, so ${short(names.F1!)} would go missing`,
      "Add --git-depth 3 to send HEAD's last 3 steps as well (older commits along with them), or send all of HEAD's history with --git",
    ]
    const result = await cli(["run", "--git-base", "main", "--", "true"], { cwd: repo, env: env() })
    expect(result.code).toBe(125)
    for (const part of message) expect(result.stderr).toContain(part)
    expect(vmd.created).toHaveLength(0)
  })

  test("with the --git-depth it suggests, all of the range goes up", async () => {
    const { repo, names } = await repeatedMerges(root)
    const { bundle } = await received(repo, { base: "main", depth: 3 })
    expect((await bundled(bundle)).commits).toEqual(["H", "F2", "F1", "M2", "M1", "base"].map((subject) => names[subject]!).sort())
    const view = "git log --format=%s main..HEAD; git merge-base main HEAD"
    const result = await cli(["run", "--git-base", "main", "--git-depth", "3", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], repo))
    expect(result.stdout).toContain("F1\n")
  })

  test("a single merge of the base's side, no parent cut in two: goes up, and nothing older", async () => {
    const { repo, names } = await repeatedMerges(root, true)
    const { bundle } = await received(repo, { base: "main" })
    const { commits, contents } = await bundled(bundle)
    expect(commits).toEqual(["H", "F1", "M2", "base"].map((subject) => names[subject]!).sort())
    expect(contents).not.toContain(OLD_SECRET)
    const view = "git log --format=%s main..HEAD; git diff main...HEAD --stat"
    const result = await cli(["run", "--git-base", "main", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], repo))
    expect(result.stdout).toStartWith("H\nF1\n")
  })
})

describe("a shallow checkout as the source", () => {
  const prepared = async (clone: string, options: { depth?: number; base?: string }) => {
    const { bundle, file } = await received(clone, options)
    const names = commitsBySubject(clone)
    const subjects = (ids: string[]) => ids.map((id) => Object.keys(names).find((subject) => names[subject] === id)).sort()
    return { commits: subjects((await bundled(bundle)).commits), shallow: subjects((await file("shallow")).split("\n").filter(Boolean)) }
  }

  test("--git, --git-depth and --git-base stop where the clone does, or sooner", async () => {
    const clone = await shallowClone(root)
    expect(await prepared(clone, {})).toEqual({ commits: ["f1", "f2", "m4"], shallow: ["m4"] })
    expect(await prepared(clone, { depth: 2 })).toEqual({ commits: ["f1", "f2"], shallow: ["f1"] })
    expect(await prepared(clone, { depth: 10 })).toEqual({ commits: ["f1", "f2", "m4"], shallow: ["m4"] })
    expect(await prepared(clone, { base: "origin/main" })).toEqual({ commits: ["f1", "f2", "m4", "m5", "m6"], shallow: ["m4"] })
  })
})
