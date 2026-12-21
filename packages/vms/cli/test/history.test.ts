import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { lstat, mkdir, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { cli, sh, write } from "./support/fixtures"
import { env, everything, expectNoSecrets, makeHistoryRepo, root, run, SECRETS, shallowClone, useHistory, vmd } from "./support/history"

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
