import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { appendFile, lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { cli, sh, WINDOWS, write } from "./support/fixtures"
import { env, makeHistoryRepo, root, run, useHistory, vmd } from "./support/history"

// each test runs git and the CLI for real, several times
setDefaultTimeout(60_000)

useHistory()

const VIEW = "git status --porcelain=v1 --untracked-files=all; git diff HEAD; git rev-parse HEAD; git log --format=%s"

/** a repository with one commit of `files` */
async function repoOf(name: string, files: Record<string, string>): Promise<string> {
  const repo = join(root, name)
  await mkdir(repo, { recursive: true })
  sh(["git", "init", "--quiet", "-b", "main"], repo)
  for (const [path, contents] of Object.entries(files)) await write(repo, path, contents)
  sh(["git", "add", "-A"], repo)
  sh(["git", "commit", "--quiet", "-m", name], repo)
  return repo
}

/** what a push of `dir` unpacks in the sandbox, .git aside, and what it says */
async function pushed(dir: string, args: string[] = []) {
  const id = (await cli(["create"], { cwd: root, env: env() })).stdout.trim()
  const names: string[] = []
  vmd.options.onUnpack = (unpacked) => names.push(...unpacked)
  const result = await cli(["push", id, dir, ...args], { cwd: root, env: env() })
  delete vmd.options.onUnpack
  return { ...result, id, names: names.filter((name) => !name.startsWith(".git/")).sort() }
}

async function refused(dir: string, args: string[] = ["--git"]): Promise<string> {
  const before = vmd.created.length
  const result = await cli(["run", ...args, "--", "true"], { cwd: dir, env: env() })
  expect(result.code).toBe(125)
  expect(vmd.created).toHaveLength(before)
  return WINDOWS ? result.stderr.replaceAll("\\", "/") : result.stderr
}

/** the sandbox's git sees what git sees here */
async function sameView(dir: string, args: string[] = ["--git"]): Promise<string> {
  const here = run(["sh", "-c", VIEW], dir)
  const result = await cli(["run", ...args, "--", "sh", "-c", VIEW], { cwd: dir, env: env() })
  expect(result.stderr).toContain("exit 0")
  expect(result.stdout).toBe(here)
  return here
}

describe("the files of a push", () => {
  test("a tracked directory that is a symlink now: the link goes up, what is behind it does not", async () => {
    const repo = await repoOf("linked", { "lib/a.txt": "a\n", "lib/deep/b.txt": "b\n", "other/a.txt": "other\n", "other/deep/b.txt": "other\n" })
    await rm(join(repo, "lib"), { recursive: true })
    await symlink("other", join(repo, "lib"))
    expect((await pushed(repo)).names).toEqual(["lib", "other/a.txt", "other/deep/b.txt"])
    expect(await sameView(repo)).toContain(" D lib/deep/b.txt\n")
  })

  test("an index with a path git would not write is refused", async () => {
    const repo = await repoOf("index", { "ab/file.txt": "in\n" })
    await write(root, "file.txt", "out\n")
    const index = join(repo, ".git/index")
    const bytes = (await readFile(index)).subarray(0, -20)
    bytes.write("../file.txt", bytes.indexOf("ab/file.txt"))
    await writeFile(index, Buffer.concat([bytes, new Bun.CryptoHasher("sha1").update(bytes).digest()]))
    for (const args of [[], ["--git"]]) expect(await refused(repo, args)).toContain(`git's index names "../file.txt"`)
  })

  test("symlinks are followed through each other before they go up", async () => {
    const repo = await repoOf("links", { "a/file.txt": "a\n", "v/1/x.txt": "1\n", "v/2/x.txt": "2\n" })
    const links = { "a/up": "..", "a/out": "up/..", "a/further": "out/x", "a/in": "up/v", now: "v/1", next: "now/../2", loop: "loop" }
    for (const [name, target] of Object.entries(links)) await symlink(target, join(repo, name))
    for (const args of [[], ["--no-git"]]) {
      const { names, stderr } = await pushed(repo, args)
      expect(names.filter((name) => name in links)).toEqual(["a/in", "a/up", "loop", "next", "now"])
      expect(stderr).toContain("skipped symlink a/out -> up/..: it points outside the upload")
      expect(stderr).toContain("skipped symlink a/further -> out/x: it points outside the upload")
    }
  })

  test("what is untracked in a nested repo is held to the ignore rules around it", async () => {
    const lib = await repoOf("lib", { "lib.txt": "lib\n", "dist/lib.js": "built\n" })
    const repo = await repoOf("outer", { ".gitignore": "*.env\ndist/\n!keep.env\n" })
    sh(["git", "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "vendor/lib"], repo)
    await write(repo, "vendor/lib/local.env", "1\n")
    await write(repo, "vendor/lib/keep.env", "1\n")
    await write(repo, "vendor/lib/new.txt", "1\n")
    const nested = await repoOf("outer/nested", { "tracked.env": "1\n", ".gitignore": "*.log\n" })
    await write(nested, "own.env", "1\n")
    await write(nested, "own.log", "1\n")
    const glob = WINDOWS ? "[x].txt" : "[x]*.txt"
    await write(nested, glob, "1\n")
    const inner = await repoOf("outer/nested/inner", { "file.txt": "1\n" })
    await write(inner, "deep.env", "1\n")
    await write(inner, "deep.log", "1\n")
    await write(inner, "deep.txt", "1\n")
    await repoOf("outer/nested/dist/pkg", { "file.txt": "1\n" })
    const colon = await repoOf("outer/:(top)x", { "file.txt": "1\n" })
    await write(colon, "local.env", "1\n")
    const { stderr, names } = await pushed(repo)
    expect(stderr).toBe("")
    expect(names).toEqual([
      ".gitignore",
      ".gitmodules",
      ":(top)x/file.txt",
      "nested/.gitignore",
      `nested/${glob}`,
      "nested/inner/deep.txt",
      "nested/inner/file.txt",
      "nested/tracked.env",
      "vendor/lib/dist/lib.js",
      "vendor/lib/keep.env",
      "vendor/lib/lib.txt",
      "vendor/lib/new.txt",
    ])
  })
})

describe("whose history --git sends", () => {
  test("a .git kept elsewhere has to name the directory", async () => {
    const other = await repoOf("other", { "other.txt": "other\n" })
    const dir = join(root, "dir")
    await write(dir, "a.txt", "a\n")
    await write(dir, ".git", `gitdir: ${join(other, ".git")}\n`)
    expect(await refused(dir)).toContain("does not name it as its work tree")
    await rm(join(dir, ".git"))
    await symlink(join(other, ".git"), join(dir, ".git"))
    expect(await refused(dir)).toContain("does not name it as its work tree")
    // a worktree of the other repository, but not this one
    sh(["git", "worktree", "add", "--quiet", join(root, "wt")], other)
    await rm(join(dir, ".git"))
    await write(dir, ".git", `gitdir: ${join(other, ".git/worktrees/wt")}\n`)
    expect(await refused(dir)).toContain("does not have it as a worktree")
    // nor when that worktree names no directory at all
    await rm(join(dir, ".git"))
    await symlink(join(other, ".git/worktrees/wt"), join(dir, ".git"))
    await writeFile(join(other, ".git/worktrees/wt/gitdir"), "")
    expect(await refused(dir)).toContain("does not have it as a worktree")

    const own = await repoOf("own", { "a.txt": "a\n" })
    await write(own, ".git/commondir", `${join(other, ".git")}\n`)
    expect(await refused(own)).toContain("does not have it as a worktree")
    // the files alone still go up
    expect((await pushed(dir)).names).toEqual(["a.txt"])
  })

  test("a git dir kept elsewhere, once it names the directory", async () => {
    const dir = join(root, "separate")
    await mkdir(dir)
    sh(["git", "init", "--quiet", "-b", "main", `--separate-git-dir=${join(root, "gitdir")}`, dir])
    await write(dir, "a.txt", "a\n")
    sh(["git", "add", "-A"], dir)
    sh(["git", "commit", "--quiet", "-m", "separate"], dir)
    expect(await refused(dir)).toContain("git config core.worktree")
    sh(["git", "config", "core.worktree", dir], dir)
    expect(await sameView(dir)).toEndWith("separate\n")
  })

  test("a worktree that was moved, once it is repaired", async () => {
    const repo = await repoOf("main", { "a.txt": "a\n" })
    sh(["git", "worktree", "add", "--quiet", join(root, "wt")], repo)
    const moved = join(root, "moved")
    await rename(join(root, "wt"), moved)
    expect(await refused(moved)).toContain("git worktree repair")
    sh(["git", "worktree", "repair"], moved)
    expect(await sameView(moved)).toEndWith("main\n")
  })

  test("a submodule, also one with a sparse checkout, and a worktree of it", async () => {
    const lib = await repoOf("lib", { "lib.txt": "lib\n", "more/x.txt": "x\n" })
    const repo = await repoOf("app", { "app.txt": "app\n" })
    sh(["git", "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "vendor/lib"], repo)
    const submodule = join(repo, "vendor/lib")
    expect(await sameView(submodule)).toEndWith("lib\n")
    sh(["git", "worktree", "add", "--quiet", join(root, "lib-wt")], submodule)
    expect(await sameView(join(root, "lib-wt"))).toEndWith("lib\n")
    sh(["git", "sparse-checkout", "set", "--no-cone", "/*", "!/more/"], submodule)
    expect(await sameView(submodule)).toEndWith("lib\n")
  })

  test("clones that borrow another repository's objects", async () => {
    const source = await repoOf("source", { "a.txt": "a\n" })
    for (const flags of [["--shared"], ["--reference", source]]) {
      const clone = join(root, `clone${flags.length}`)
      sh(["git", "clone", "--quiet", ...flags, `file://${source}`, clone])
      await write(clone, "a.txt", "edited\n")
      expect(await sameView(clone)).toEndWith("source\n")
    }
  })

  test("the refs and the index are the git dir's own", async () => {
    const other = await repoOf("other", { "other.txt": "other\n" })
    for (const name of ["refs/heads/main", "refs", "index"]) {
      const repo = await repoOf(`own-${name.replaceAll("/", "-")}`, { "a.txt": "a\n" })
      const path = join(repo, ".git", name)
      await rm(path, { recursive: true })
      await symlink(join(other, ".git", name), path)
      expect(await refused(repo)).toContain(`${name} is a link that leads out of the git directory`)
    }
    const head = join(other, ".git/refs/heads/main")
    const layouts: [string, (git: string) => Promise<unknown>, string, string[]?][] = [
      ["linked-directory", async (git) => {
        await mkdir(join(git, "d"))
        await symlink(head, join(git, "d/main"))
        await rm(join(git, "refs/heads"), { recursive: true })
        await symlink("../d", join(git, "refs/heads"))
      }, "refs/heads is a link"],
      ["symbolic-ref", async (git) => {
        await symlink(join(other, ".git"), join(git, "x"))
        await writeFile(join(git, "refs/heads/main"), "ref: x/refs/heads/main\n")
      }, "leads to x/refs/heads/main, which is not under refs/"],
      ["base-link", async (git) => symlink(join(other, ".git/refs/heads"), join(git, "origin")), "origin/main leads to origin/main, which is not under refs/", ["--git-base", "origin/main~0"]],
      ["base-symbolic-ref", async (git) => {
        await symlink(join(other, ".git"), join(git, "x"))
        await write(git, "origin/main", "ref: x/refs/heads/main\n")
      }, "leads to x/refs/heads/main, which is not under refs/", ["--git-base", "origin/main"]],
      ...["@{u}", "main@{upstream}^{commit}", "@{-1}", "@{-1}@{0}"].map((base, at): (typeof layouts)[number] => [`base-expanded-${at}`, async (git) => {
        await symlink(head, join(git, "topic"))
        const id = (await readFile(join(git, "refs/heads/main"), "utf8")).trim()
        await writeFile(join(git, "refs/heads/topic"), `${id}\n`)
        await appendFile(join(git, "config"), '[branch "main"]\n\tremote = .\n\tmerge = topic\n')
        await appendFile(join(git, "logs/HEAD"), `${id} ${id} t <t@example.com> 1 +0000\tcheckout: moving from topic to main\n`)
      }, "leads to topic, which is not under refs/", ["--git-base", base]]),
    ]
    for (const [name, arrange, reason, args] of layouts) {
      const repo = await repoOf(name, { "a.txt": "a\n" })
      await write(repo, ".git/objects/info/alternates", `${join(other, ".git/objects")}\n`)
      await arrange(join(repo, ".git"))
      expect(await refused(repo, args)).toContain(reason)
    }
    // links that stay inside, and hooks or a config kept elsewhere, are fine
    const repo = await repoOf("shared", { "a.txt": "a\n" })
    await symlink("main", join(repo, ".git/refs/heads/same"))
    await mkdir(join(root, "hooks"))
    await rm(join(repo, ".git/hooks"), { recursive: true, force: true })
    await symlink(join(root, "hooks"), join(repo, ".git/hooks"))
    await rename(join(repo, ".git/config"), join(root, "config"))
    await symlink(join(root, "config"), join(repo, ".git/config"))
    expect(await sameView(repo)).toEndWith("shared\n")
  })
})

describe("what --git reads", () => {
  test("a partial clone: nothing is fetched on the way, and the refusal says what to do", async () => {
    const source = await repoOf("source", { "a.txt": "first\n" })
    await write(source, "a.txt", "second\n")
    sh(["git", "commit", "--quiet", "-am", "second"], source)
    sh(["git", "config", "uploadpack.allowFilter", "true"], source)
    sh(["git", "config", "uploadpack.allowAnySHA1InWant", "true"], source)
    const clone = join(root, "partial")
    sh(["git", "clone", "--quiet", "--filter=blob:none", `file://${source}`, clone])
    sh(["git", "config", "protocol.file.allow", "always"], clone)
    const missing = () => run(["git", "rev-list", "--objects", "--all", "--missing=print"], clone).split("\n").filter((line) => line.startsWith("?"))
    expect(missing()).toHaveLength(1)
    expect(await refused(clone)).toMatch(/--git: bundling the history failed: .*; this is a partial clone, get the objects it lacks with git fetch --refetch --no-filter/)
    expect(missing()).toHaveLength(1)
    // HEAD's own objects are all here
    const head = "git status --porcelain; git log --format=%s"
    expect((await cli(["run", "--git-depth", "1", "--", "sh", "-c", head], { cwd: clone, env: env() })).stdout).toBe("second\n")
    sh(["git", "fetch", "--quiet", "--refetch", "--no-filter"], clone)
    expect(await sameView(clone)).toEndWith("second\nsource\n")
  })

  test("a replaced HEAD: the index goes up as it differs from the commit itself", async () => {
    const repo = await repoOf("replaced", { "a.txt": "a\n", "b.txt": "b\n" })
    const head = sh(["git", "rev-parse", "HEAD"], repo)
    const tree = sh(["git", "mktree"], repo)
    sh(["git", "replace", head, sh(["git", "commit-tree", tree, "-m", "empty"], repo)], repo)
    const result = await cli(["run", "--git", "--json", "--", "git", "status", "--porcelain"], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
    expect(events.find((event) => event.type === "git")).toMatchObject({ head, commits: 1, staged: 0 })
    expect(events.filter((event) => event.type === "stdout")).toEqual([])
  })

  test("a --git-base is a commit or a ref, never an option", async () => {
    const repo = await repoOf("base", { "a.txt": "a\n" })
    for (const base of ["--all", " --all", " "]) expect(await refused(repo, [`--git-base=${base}`])).toContain("--git-base takes a commit or ref")
  })

  test("the ways to name a --git-base", async () => {
    const repo = await repoOf("bases", { "a.txt": "a\n" })
    const first = sh(["git", "rev-parse", "HEAD"], repo).trim()
    for (const args of [
      ["update-ref", "refs/remotes/origin/main", first],
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      ["config", "remote.origin.url", "https://example.com/a/b.git"],
      ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
      ["checkout", "-q", "-b", "topic", "--track", "origin/main"],
      ["commit", "-q", "--allow-empty", "-m", "second"],
      ["tag", "topic", first],
      ["update-ref", "ORIG_HEAD", first],
    ]) sh(["git", ...args], repo)
    await write(repo, "docs/page", "1\n")
    expect(await refused(repo, ["--git-base", "docs/page"])).toContain("--git-base docs/page: not a commit")
    const bases = ["origin", "@{u}", "@{-1}", "HEAD@{1}", "topic", "ORIG_HEAD", "HEAD~1", first.slice(0, 9)]
    const results = await Promise.all(bases.map((base) => cli(["run", "--git", "--git-base", base, "--", "true"], { cwd: repo, env: env() })))
    for (const [at, result] of results.entries()) {
      expect([bases[at], result.code, result.stderr]).toEqual([bases[at], 0, expect.stringContaining("(2 commits)")])
    }
  })

  test("an origin that names no server is left out", async () => {
    const repo = await makeHistoryRepo(root)
    for (const [url, origin] of [["-x:repo", ""], ["C:/src/repo", ""], ["git@example.com:a/b.git?token=1#x", "git@example.com:a/b.git"]] as const) {
      sh(["git", "config", "remote.origin.url", url], repo)
      const result = await cli(["run", "--git", "--", "sh", "-c", "git config remote.origin.url || true"], { cwd: repo, env: env() })
      expect(result.code).toBe(0)
      expect(result.stdout.trim()).toBe(origin)
    }
    expect(await lstat(join(repo, ".git/kyora-import")).catch(() => null)).toBeNull()
  })
})
