import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { lstat, mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { cleanRemoteUrl, gitMax, GIT_MAX, IMPORT, prepareHistory, verifyBundle, withHistory, type History } from "./history"
import { listFiles, tarStream } from "./pack"
import { planShards } from "./shard"
import { readTar } from "./tar"
import { cli, sh, tempDir, write } from "../test/support/fixtures"
import { commitOn, env, everything, expectNoSecrets, makeHistoryRepo, root, run, SECRETS, shallowClone, useHistory, vmd } from "../test/support/history"

// each test runs git and the CLI for real, several times
setDefaultTimeout(60_000)

useHistory()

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

describe("prepareHistory", () => {
  test("the archive carries the tree and a bundle, and nothing of .git's config, hooks, modules or LFS", async () => {
    const repo = await makeHistoryRepo(root)
    const listing = await listFiles(repo)
    const history = await prepareHistory(repo, listing, { maxBytes: GIT_MAX })
    try {
      const merged = withHistory(listing, history)
      // every one of them every time, empty or not
      expect(merged.entries.filter((entry) => entry.rel.startsWith(".git/")).map((entry) => entry.rel)).toEqual(
        ["history.bundle", "index", "refs", "shallow", "skip-worktree", "unstage"].map((name) => `${IMPORT}/${name}`),
      )
      expect(merged.bytes).toBe(listing.bytes + history.entries.reduce((sum, entry) => sum + entry.stats.size, 0))

      // the archive as it goes up, read back entry by entry
      const names: string[] = []
      const bytes: Uint8Array[] = []
      for await (const item of readTar(tarStream(merged.entries, () => {}))) {
        names.push(item.entry.name)
        for await (const chunk of item.body()) bytes.push(chunk)
      }
      expect(names.filter((name) => name.startsWith(".git"))).toEqual(merged.entries.filter((entry) => entry.rel.startsWith(".git")).map((entry) => entry.rel))
      expect(names).not.toContain(".env")
      const raw = Buffer.concat(bytes).toString("latin1")
      expectNoSecrets(raw)
      expect(raw).not.toContain("x-access-token")

      // and what the bundle holds, every object of it
      const scratch = join(root, "scratch")
      await mkdir(scratch)
      sh(["git", "init", "--quiet", "--bare", scratch])
      sh(["git", "bundle", "unbundle", join(history.entries[0]!.abs)], scratch)
      expectNoSecrets(run(["git", "cat-file", "--batch-all-objects", "--batch"], scratch))
      // with the staged blobs, which no commit has
      const blob = (path: string) => sh(["git", "rev-parse", `:${path}`], repo)
      for (const path of ["src/m2.txt", "src/shared.txt", "staged [x]*.txt"]) expect(sh(["git", "cat-file", "-t", blob(path)], scratch)).toBe("blob")

      expect(history).toMatchObject({
        branch: "refs/heads/feature",
        base: null,
        origin: "https://github.com/acme/widgets.git",
        objectFormat: "sha1",
        // m1..m3, f1, f2: all of HEAD's history and nothing of main's m4, m5
        commits: 5,
        shallow: false,
        staged: 4,
      })
      expect(history.head).toBe(sh(["git", "rev-parse", "HEAD"], repo))
      const file = (name: string) => readFile(history.entries.find((entry) => entry.rel === `${IMPORT}/${name}`)!.abs, "utf8")
      expect(await file("index")).toBe(["src/m2.txt", "src/shared.txt", "staged [x]*.txt"].map((path) => `100644 ${blob(path)}\t${path}\0`).join(""))
      expect(await file("unstage")).toBe("src/m3.txt\0")
      expect(await file("refs")).toBe(`${history.head} refs/heads/feature\n`)
      expect(await file("shallow")).toBe("")
      expect(await file("skip-worktree")).toBe("")
    } finally {
      await history.cleanup()
    }
    expect(await lstat(join(history.entries[0]!.abs)).catch(() => null)).toBeNull()
  })

  test("a big bundle goes up as a shard of its own", async () => {
    const repo = await makeHistoryRepo(root)
    const listing = await listFiles(repo)
    const history = await prepareHistory(repo, listing, { maxBytes: GIT_MAX })
    try {
      const shards = planShards(withHistory(listing, history).entries, 64)
      const bundle = shards.find((shard) => shard.entries.some((entry) => entry.rel.endsWith("history.bundle")))!
      expect(bundle.entries.map((entry) => entry.rel)).toEqual([`${IMPORT}/history.bundle`])
    } finally {
      await history.cleanup()
    }
  })

  test("--git-depth and --git-base bound the history; the shallow list goes along", async () => {
    const repo = await makeHistoryRepo(root)
    const listing = await listFiles(repo)
    const shallowList = async (options: { depth?: number; base?: string }) => {
      const history = await prepareHistory(repo, listing, { maxBytes: GIT_MAX, ...options })
      try {
        const shallow = history.entries.find((entry) => entry.rel.endsWith("/shallow"))
        return { commits: history.commits, shallow: history.shallow, list: (await readFile(shallow!.abs, "utf8")).split("\n").filter(Boolean), base: history.base }
      } finally {
        await history.cleanup()
      }
    }
    const m3 = sh(["git", "rev-parse", "main~2"], repo)
    expect(await shallowList({ depth: 1 })).toMatchObject({ commits: 1, shallow: true, list: [sh(["git", "rev-parse", "HEAD"], repo)] })
    expect(await shallowList({ depth: 2 })).toMatchObject({ commits: 2, shallow: true })
    // f1, f2, m4, m5 and the merge base m3, where it stops: nothing of m1, m2
    expect(await shallowList({ base: "origin/main" })).toEqual({
      commits: 5,
      shallow: true,
      list: [m3],
      base: { rev: "origin/main", sha: sh(["git", "rev-parse", "main"], repo), ref: "refs/remotes/origin/main" },
    })
    // origin/HEAD is where it points; a commit id has no name, so it gets one
    expect((await shallowList({ base: "origin/HEAD" })).base!.ref).toBe("refs/remotes/origin/main")
    expect((await shallowList({ base: m3 })).base!.ref).toBe("refs/kyora/base")
    // at least N of HEAD's, with a base
    expect((await shallowList({ base: "origin/main", depth: 4 })).commits).toBe(6)
    // deeper than the history: all of it, not shallow
    expect(await shallowList({ depth: 50 })).toMatchObject({ commits: 5, shallow: false, list: [] })
  })

  test("refuses what it cannot send, before anything else", async () => {
    const repo = await makeHistoryRepo(root)
    const listing = await listFiles(repo)
    await expect(prepareHistory(join(repo, "src"), await listFiles(join(repo, "src")), { maxBytes: GIT_MAX })).rejects.toThrow("must be the repo's top level")
    await expect(prepareHistory(repo, listing, { maxBytes: GIT_MAX, base: "nope/nope" })).rejects.toThrow("--git-base nope/nope: not a commit")
    await expect(prepareHistory(repo, listing, { maxBytes: 64 })).rejects.toThrow(/--git: (HEAD's history is about|the history of HEAD is) \S+ \S+, over the 64 B --git sends/)

    const empty = join(root, "empty")
    await mkdir(empty)
    sh(["git", "init", "--quiet", empty])
    await write(empty, "a.txt", "a\n")
    await expect(prepareHistory(empty, await listFiles(empty), { maxBytes: GIT_MAX })).rejects.toThrow("has no commits yet")

    const plain = join(root, "plain")
    await write(plain, "a.txt", "a\n")
    await expect(prepareHistory(plain, await listFiles(plain), { maxBytes: GIT_MAX })).rejects.toThrow("is not in a git repo")
  })
})

/** the commits in a history's bundle, every one of them (reachable or not), and all its objects' contents */
async function bundled(history: History): Promise<{ commits: string[]; contents: string }> {
  const scratch = await tempDir("bundled")
  try {
    sh(["git", "init", "--quiet", "--bare", scratch])
    sh(["git", "bundle", "unbundle", history.entries.find((entry) => entry.rel.endsWith("history.bundle"))!.abs], scratch)
    const objects = run(["git", "cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)"], scratch)
    const commits = objects.split("\n").filter((line) => line.startsWith("commit ")).map((line) => line.slice("commit ".length))
    return { commits: commits.sort(), contents: run(["git", "cat-file", "--batch-all-objects", "--batch"], scratch) }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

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

describe("--git-base keeps to its boundary in a merge graph", () => {
  const bounded = async (repo: string, base: string, allowed: string[]) => {
    const history = await prepareHistory(repo, await listFiles(repo), { maxBytes: GIT_MAX, base })
    try {
      const { commits, contents } = await bundled(history)
      const names = commitsBySubject(repo)
      expect(commits).toEqual(allowed.map((subject) => names[subject]!).sort())
      expect(history.commits).toBe(allowed.length)
      expect(contents).not.toContain(OLD_SECRET)
      return history
    } finally {
      await history.cleanup()
    }
  }

  test("HEAD merges two one-commit branches off the base: the base's parent stays home", async () => {
    // three commits in B..HEAD, but B is only two parent steps away: a depth of 4 would reach r1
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

    // and in the sandbox, git finds the same two merge bases and the same three-dot diff
    const view = "git merge-base --all y HEAD | sort; git diff y...HEAD; git log --format=%s y..HEAD"
    const result = await cli(["run", "--git-base", "y", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], repo))
  })
})

describe("--git-base refuses a cut git cannot make", () => {
  /**
   * main: root, M1 (commits a secret), M2 (deletes it), base. The feature branches at
   * root: F1, then F2 = merge(F1, M1) unless `once`, then H = merge(F2 or F1, M2). The
   * merge base with main is M2; F2 keeps F1 and would cut M1, which git cannot do.
   */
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
    const refused = prepareHistory(repo, await listFiles(repo), { maxBytes: GIT_MAX, base: "main" })
    for (const part of message) await expect(refused).rejects.toThrow(part)

    const result = await cli(["run", "--git-base", "main", "--", "true"], { cwd: repo, env: env() })
    expect(result.code).toBe(125)
    expect(result.stderr).toContain(message[0]!)
    expect(vmd.created).toHaveLength(0)
  })

  test("with the --git-depth it suggests, all of the range goes up", async () => {
    const { repo, names } = await repeatedMerges(root)
    const history = await prepareHistory(repo, await listFiles(repo), { maxBytes: GIT_MAX, base: "main", depth: 3 })
    try {
      expect((await bundled(history)).commits).toEqual(["H", "F2", "F1", "M2", "M1", "base"].map((subject) => names[subject]!).sort())
    } finally {
      await history.cleanup()
    }
    const view = "git log --format=%s main..HEAD; git merge-base main HEAD"
    const result = await cli(["run", "--git-base", "main", "--git-depth", "3", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], repo))
    expect(result.stdout).toContain("F1\n")
  })

  test("a single merge of the base's side, no parent cut in two: goes up, and nothing older", async () => {
    const { repo, names } = await repeatedMerges(root, true)
    const history = await prepareHistory(repo, await listFiles(repo), { maxBytes: GIT_MAX, base: "main" })
    try {
      const { commits, contents } = await bundled(history)
      expect(commits).toEqual(["H", "F1", "M2", "base"].map((subject) => names[subject]!).sort())
      expect(contents).not.toContain(OLD_SECRET)
    } finally {
      await history.cleanup()
    }
    const view = "git log --format=%s main..HEAD; git diff main...HEAD --stat"
    const result = await cli(["run", "--git-base", "main", "--", "sh", "-c", view], { cwd: repo, env: env() })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(run(["sh", "-c", view], repo))
    expect(result.stdout).toStartWith("H\nF1\n")
  })
})

describe("a shallow checkout as the source", () => {
  const prepared = async (clone: string, options: { depth?: number; base?: string }) => {
    const history = await prepareHistory(clone, await listFiles(clone), { maxBytes: GIT_MAX, ...options })
    try {
      const names = commitsBySubject(clone)
      const shallowFile = await readFile(history.entries.find((entry) => entry.rel.endsWith("/shallow"))!.abs, "utf8")
      const subjects = (ids: string[]) => ids.map((id) => Object.keys(names).find((subject) => names[subject] === id)).sort()
      return { commits: subjects((await bundled(history)).commits), shallow: subjects(shallowFile.split("\n").filter(Boolean)) }
    } finally {
      await history.cleanup()
    }
  }

  test("--git, --git-depth and --git-base stop where the clone does, or sooner", async () => {
    const clone = await shallowClone(root)
    // the clone has f2, f1, m4 of feature's history, cut at m4
    expect(await prepared(clone, {})).toEqual({ commits: ["f1", "f2", "m4"], shallow: ["m4"] })
    expect(await prepared(clone, { depth: 2 })).toEqual({ commits: ["f1", "f2"], shallow: ["f1"] })
    expect(await prepared(clone, { depth: 10 })).toEqual({ commits: ["f1", "f2", "m4"], shallow: ["m4"] })
    expect(await prepared(clone, { base: "origin/main" })).toEqual({ commits: ["f1", "f2", "m4", "m5", "m6"], shallow: ["m4"] })
  })
})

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
