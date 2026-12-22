import { constants, type Stats } from "node:fs"
import { lstat, open, readdir, readlink } from "node:fs/promises"
import { dirname, isAbsolute, join, posix, resolve } from "node:path"
import { run } from "./runtime"
import { END_OF_ARCHIVE, headerBlocks, padding } from "./tar"
import { zstdAvailable, zstdCompress } from "./zstd"

/** skipped when the directory is not a git repo, where .gitignore would have said so */
export const SKIP_DIRS = new Set([".git", "node_modules", "target", ".venv", "dist"])

export interface PackEntry {
  /** posix path inside the archive */
  rel: string
  abs: string
  stats: Stats
  verifyIdentity?: boolean
  /** a symlink's target, and whether that is outside the upload */
  link?: { target: string; outside: boolean }
}

export interface Listing {
  mode: "git" | "walk"
  entries: PackEntry[]
  /** file bytes before compression */
  bytes: number
  /** files in git's index that are behind a symlink, and so left out of the entries */
  behindLinks?: string[]
}

export interface SpawnOptions {
  /** replaces the environment (the default is ours) */
  env?: Record<string, string | undefined>
  /** kills the process */
  signal?: AbortSignal
  /** fed to the process, which otherwise gets none */
  stdin?: string
  /** a push or a fetch, also one from a bundle: any other git here has no transport */
  remote?: boolean
}

/** git in the user's repo, with their config, but never their fsmonitor */
export const gitCommand = (args: string[]): string[] => ["git", "-c", "core.fsmonitor=false", ...args]

/**
 * No index.lock from the refresh ls-files does, so we never block the user's own git, and no prompts.
 * Without `remote` git uses what the repo holds, and fetches no object that is missing.
 */
export function gitEnv(options: SpawnOptions = {}): Record<string, string | undefined> {
  const local = options.remote ? {} : { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" }
  return { ...(options.env ?? process.env), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...local }
}

export interface GitResult {
  ok: boolean
  /** null when git never started */
  code: number | null
  stdout: string
  stderr: string
}

export async function git(args: string[], cwd: string, options: SpawnOptions = {}): Promise<GitResult> {
  try {
    const { code, stdout, stderr } = await run(gitCommand(args), { cwd, env: gitEnv(options), stdin: options.stdin, signal: options.signal })
    return { ok: code === 0, code, stdout, stderr: stderr.trim() }
  } catch (error) {
    return { ok: false, code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) }
  }
}

/** what to do about a git failure in a partial clone, which may lack the objects it needed; "" in any other repo */
export async function partialCloneHint(dir: string, options?: SpawnOptions): Promise<string> {
  const promisor = await git(["config", "--get-regexp", "^remote\\..*\\.promisor$"], dir, options)
  return promisor.ok ? "; this is a partial clone, get the objects it lacks with git fetch --refetch --no-filter" : ""
}

const exists = (path: string) => lstat(path).then(() => true, () => false)

/** the nearest `.git` at or above dir: a directory, or a file in worktrees and submodules */
async function gitMarker(dir: string): Promise<string | null> {
  let current = resolve(dir)
  while (true) {
    if (await exists(join(current, ".git"))) return join(current, ".git")
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * Git mode whenever git recognises the directory. Inside a repo git cannot read
 * (not installed, dubious ownership, a broken .git) we stop rather than walk,
 * because walking would upload exactly what .gitignore keeps out: .env files,
 * keys, local credentials. `--no-git` is the explicit way to walk anyway.
 */
async function packMode(dir: string, useGit: boolean): Promise<Listing["mode"]> {
  if (!useGit) return "walk"
  const result = await git(["rev-parse", "--is-inside-work-tree"], dir)
  if (result.ok && result.stdout.trim() === "true") return "git"
  const marker = await gitMarker(dir)
  if (!marker) return "walk"
  const reason = result.ok ? "git says it is not a work tree" : result.stderr.split("\n")[0] || "git failed"
  throw new Error(
    `${dir} is in the git repo at ${dirname(marker)}, but git could not list its files (${reason}). Nothing was uploaded, since .gitignore could not be applied; fix git, or pass --no-git to upload everything except ${[...SKIP_DIRS].join(", ")}`,
  )
}

/**
 * A path git itself never puts in an index: one that leaves the directory, or is in a .git. Windows has more names for
 * those: it drops dots and spaces at the end, and has short ones.
 */
export function unusable(path: string, windows = process.platform === "win32"): boolean {
  if (windows && /[\\:]/.test(path)) return true
  const names = windows ? /^([. ]*|\.git[. ]*|gi(t|[\da-f]{4})~\d+[. ]*)$/i : /^(|\.|\.\.|\.git)$/i
  return path.split("/").some((part) => names.test(part))
}

/**
 * Which of `paths` the repo at `dir` ignores, those in nested repos and submodules too. Exit 1 is for none of them;
 * a path starts with `./`, so that a name such as `:x` is not read as pathspec magic.
 */
async function ignoredPaths(dir: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  const result = await git(["check-ignore", "--no-index", "-z", "--stdin"], dir, { stdin: paths.map((path) => `./${path}\0`).join("") })
  if (!result.ok && result.code !== 1) throw new Error(`git check-ignore failed in ${dir}: ${result.stderr}${await partialCloneHint(dir)}`)
  return new Set(result.stdout.split("\0").map((path) => path.slice(2)))
}

interface GitEntry extends PackEntry {
  /** what git lists as untracked for it: the file, or a repo it is in */
  untracked: string | null
}

/**
 * Tracked plus untracked-but-not-ignored files, exactly what `git status` would
 * consider part of the worktree. Submodules and nested repos show up as a single
 * directory entry, so we list those with their own git; what is untracked there, a
 * file or a whole repo, is held to the ignore rules of the repos around it as well.
 */
async function gitEntries(dir: string, behindLinks: string[]): Promise<GitEntry[]> {
  const result = await git(["ls-files", "-z", "-t", "--cached", "--others", "--exclude-standard"], dir)
  if (!result.ok) throw new Error(`git ls-files failed in ${dir}: ${result.stderr}${await partialCloneHint(dir)}`)
  const directories = new Map<string, boolean>()
  const inDirectory = async (path: string): Promise<boolean> => {
    const slash = path.lastIndexOf("/")
    if (slash < 0) return true
    const parent = path.slice(0, slash)
    let known = directories.get(parent)
    if (known === undefined) {
      known = (await inDirectory(parent)) && ((await lstat(join(dir, parent)).catch(() => null))?.isDirectory() ?? false)
      directories.set(parent, known)
    }
    return known
  }
  const out: GitEntry[] = []
  const nested: GitEntry[] = []
  const asked = new Set<string>()
  const seen = new Set<string>()
  for (const listed of result.stdout.split("\0")) {
    // `H path`, or `? path` for an untracked one
    const path = listed.slice(2).replace(/\/+$/, "")
    if (!path || seen.has(path)) continue
    seen.add(path)
    const untracked = listed.startsWith("?")
    if (!untracked && unusable(path)) throw new Error(`${dir}: git's index names ${JSON.stringify(path)}, which is no path for a file in it; nothing was uploaded`)
    // behind a symlink that took a directory's place it is deleted, as git status says
    const abs = join(dir, path)
    if (!(await inDirectory(path))) {
      if (await exists(abs)) behindLinks.push(abs)
      continue
    }
    const stats = await lstat(abs).catch(() => null)
    // deleted in the worktree but still in the index
    if (!stats) continue
    if (stats.isDirectory() && (await exists(join(abs, ".git")))) {
      for (const entry of await gitEntries(abs, behindLinks)) {
        const inner = entry.untracked && `${path}/${entry.untracked}`
        if (inner) asked.add(inner)
        nested.push({ ...entry, rel: `${path}/${entry.rel}`, untracked: inner ?? (untracked ? path : null) })
      }
      continue
    }
    out.push({ rel: path, abs, stats, untracked: untracked ? path : null })
  }
  const ignored = await ignoredPaths(dir, [...asked])
  for (const entry of nested) if (!entry.untracked || !ignored.has(entry.untracked)) out.push(entry)
  return out
}

async function walkEntries(root: string, rel: string, out: PackEntry[]): Promise<void> {
  const dirents = await readdir(rel ? join(root, rel) : root, { withFileTypes: true })
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const dirent of dirents) {
    if (dirent.isDirectory() && SKIP_DIRS.has(dirent.name)) continue
    const childRel = rel ? `${rel}/${dirent.name}` : dirent.name
    const abs = join(root, childRel)
    const stats = await lstat(abs).catch(() => null)
    if (!stats) continue
    out.push({ rel: childRel, abs, stats })
    if (stats.isDirectory()) await walkEntries(root, childRel, out)
  }
}

export async function listFiles(dir: string, options: { git?: boolean } = {}): Promise<Listing> {
  const stats = await lstat(dir).catch(() => null)
  if (!stats?.isDirectory()) throw new Error(`${dir} is not a directory`)
  let entries: PackEntry[] = []
  const behindLinks: string[] = []
  const mode = await packMode(dir, options.git ?? true)
  if (mode === "git") entries = await gitEntries(dir, behindLinks)
  else await walkEntries(dir, "", entries)
  await readLinks(entries)
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const bytes = entries.reduce((sum, entry) => sum + (entry.stats.isFile() ? entry.stats.size : 0), 0)
  return { mode, entries, bytes, behindLinks }
}

/** more links in a row than any system follows */
const MAX_LINKS = 64

/** a link the guest would refuse to unpack, or one that leads off the upload through its other links */
function escapes(rel: string, target: string, links: Map<string, string>): boolean {
  if (isAbsolute(target)) return true
  const resolved = posix.normalize(posix.join(posix.dirname(rel), target))
  if (resolved === ".." || resolved.startsWith("../")) return true
  const at = rel.split("/").slice(0, -1)
  const ahead = target.split("/").reverse()
  for (let followed = 0; ahead.length > 0; ) {
    const part = ahead.pop()!
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (at.pop() === undefined) return true
      continue
    }
    at.push(part)
    const next = links.get(at.join("/"))
    if (next === undefined) continue
    if (isAbsolute(next)) return true
    if (++followed > MAX_LINKS) return false
    at.pop()
    ahead.push(...next.split("/").reverse())
  }
  return false
}

/** where the symlinks lead, each through the others */
async function readLinks(entries: PackEntry[]): Promise<void> {
  const links = new Map<string, string>()
  for (const { rel, abs, stats } of entries) {
    const target = stats.isSymbolicLink() ? await readlink(abs).catch(() => null) : null
    if (target !== null) links.set(rel, process.platform === "win32" ? target.replaceAll("\\", "/") : target)
  }
  if (links.size === 0) return
  for (const entry of entries) {
    const target = links.get(entry.rel)
    if (target !== undefined) entry.link = { target, outside: escapes(entry.rel, target, links) }
  }
}

const CHUNK = 256 * 1024

/** batches headers and small files into ~256 KiB writes; big file chunks pass straight through */
function coalescer() {
  const buffer = new Uint8Array(CHUNK)
  let used = 0

  function* flush(): Generator<Uint8Array> {
    if (used === 0) return
    yield buffer.slice(0, used)
    used = 0
  }

  function* add(chunk: Uint8Array): Generator<Uint8Array> {
    if (chunk.length >= CHUNK / 2) {
      yield* flush()
      yield chunk
      return
    }
    if (used + chunk.length > CHUNK) yield* flush()
    buffer.set(chunk, used)
    used += chunk.length
  }

  return { add, flush }
}

async function* tarChunks(entries: PackEntry[], warn: (message: string) => void): AsyncGenerator<Uint8Array> {
  const out = coalescer()
  const mtime = (stats: Stats) => Math.floor(stats.mtimeMs / 1000)
  // setuid/setgid/sticky mean nothing in the guest; exec bits are the point
  const mode = (stats: Stats) => stats.mode & 0o777

  for (const { rel, abs, stats, link, verifyIdentity } of entries) {
    if (stats.isDirectory()) {
      for (const block of headerBlocks({ name: `${rel}/`, type: "dir", mode: mode(stats) | 0o700, size: 0, mtime: mtime(stats) })) yield* out.add(block)
      continue
    }
    if (stats.isSymbolicLink()) {
      if (!link) continue
      if (link.outside) {
        warn(`skipped symlink ${rel} -> ${link.target}: it points outside the upload`)
        continue
      }
      for (const block of headerBlocks({ name: rel, type: "symlink", linkname: link.target, mode: 0o777, size: 0, mtime: mtime(stats) })) yield* out.add(block)
      continue
    }
    if (!stats.isFile()) continue

    let handle
    try {
      // a file swapped for a symlink since we listed it is not followed, one swapped for a pipe not waited on
      handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      warn(`skipped ${rel}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`)
      continue
    }
    try {
      const current = await handle.stat()
      if (verifyIdentity && (!current.isFile() || current.ino !== stats.ino || current.dev !== stats.dev)) throw new Error(rel + " changed during upload")
      if (!current.isFile()) {
        warn(`skipped ${rel}: it is not a file any more`)
        continue
      }
      const size = current.size
      for (const block of headerBlocks({ name: rel, type: "file", mode: mode(current), size, mtime: mtime(current) })) yield* out.add(block)
      let left = size
      while (left > 0) {
        const buffer = new Uint8Array(Math.min(CHUNK, left))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
        if (bytesRead === 0) {
          warn(`${rel} shrank while it was being packed; the rest is zeros`)
          for (let rest = left; rest > 0; rest -= CHUNK) yield* out.add(new Uint8Array(Math.min(CHUNK, rest)))
          break
        }
        left -= bytesRead
        yield* out.add(buffer.subarray(0, bytesRead))
      }
      yield* out.add(padding(size))
    } finally {
      await handle.close()
    }
  }
  yield* out.add(END_OF_ARCHIVE)
  yield* out.flush()
}

/** the archive as a pull stream: nothing is read from disk until the upload asks for it */
export function tarStream(entries: PackEntry[], warn: (message: string) => void): ReadableStream<Uint8Array> {
  const chunks = tarChunks(entries, warn)
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    async cancel() {
      await chunks.return(undefined)
    },
  })
}

export interface UploadBody {
  stream: ReadableStream<Uint8Array>
  contentType: string
  /** compressed bytes handed to the network so far */
  sent: () => number
}

export function uploadBody(entries: PackEntry[], warn: (message: string) => void): UploadBody {
  let sent = 0
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      sent += chunk.length
      controller.enqueue(chunk)
    },
  })
  const tar = tarStream(entries, warn)
  const stream = (zstdAvailable ? tar.pipeThrough(zstdCompress()) : tar).pipeThrough(counter)
  return { stream, contentType: zstdAvailable ? "application/zstd" : "application/x-tar", sent: () => sent }
}
