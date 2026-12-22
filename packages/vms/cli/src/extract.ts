import { randomUUID } from "node:crypto"
import { chmod, copyFile, link, lstat, mkdir, open, realpath, rename, symlink, unlink, utimes } from "node:fs/promises"
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path"
import { readTar, TarError, type TarEntry } from "./tar"

export interface ExtractResult {
  entries: number
  bytes: number
  /** paths written, relative to the destination */
  written: string[]
  /** entries refused for trying to leave the destination, with the reason */
  refused: string[]
  /** entries that could not be written (a file where a directory is, a full disk…), with the error */
  failed: string[]
  /** entry kinds we never create locally (devices, fifos) */
  skipped: string[]
}

class Unsafe extends Error {}

const WINDOWS = process.platform === "win32"

/** posix member name → clean relative path; null for absolute paths and any `..` */
export function cleanName(name: string, windows = WINDOWS): string | null {
  if (name.startsWith("/") || name.includes("\0")) return null
  // no file name on Windows has these
  if (windows && /[\\:]/.test(name)) return null
  const parts = name.split("/").filter((part) => part !== "" && part !== ".")
  if (parts.includes("..")) return null
  return parts.join("/")
}

/**
 * Unpacks an untrusted tar with the rules of Python's `data` filter (the guest
 * agent's own): no absolute names, no `..`, no links that resolve outside, no
 * devices, no setuid or group/other-write bits. On top of that every directory
 * we pass through is checked on disk, so a symlink planted earlier in the same
 * archive, or already in the destination, cannot carry a later write out.
 */
class Extractor {
  readonly result: ExtractResult = { entries: 0, bytes: 0, written: [], refused: [], failed: [], skipped: [] }

  constructor(
    private readonly root: string,
    private readonly rename: (name: string) => string,
  ) {}

  private inside(path: string): boolean {
    const rel = relative(this.root, path)
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }

  /**
   * Whether a link target stays inside. Every name before a `..` has to be a real directory: not a link,
   * and not a name that is not there yet.
   */
  private async staysInside(parent: string, target: string): Promise<boolean> {
    let at = parent
    let real = true
    for (const part of target.split("/").filter((part) => part !== "" && part !== ".")) {
      if (part === "..") {
        at = dirname(at)
        if (!real || !this.inside(at)) return false
      } else {
        at = join(at, part)
        real &&= (await lstat(at).catch(() => null))?.isDirectory() ?? false
      }
    }
    return true
  }

  /** the real directory for `parts`, creating what is missing one level at a time */
  private async directory(parts: string[]): Promise<string> {
    let current = this.root
    for (const part of parts) {
      const next = join(current, part)
      const stats = await lstat(next).catch(() => null)
      if (!stats) {
        await mkdir(next, { mode: 0o755 })
        current = next
      } else if (stats.isDirectory()) {
        current = next
      } else if (stats.isSymbolicLink()) {
        const real = await realpath(next).catch(() => null)
        if (!real || !this.inside(real)) throw new Unsafe(`${part} is a symlink leading outside the destination`)
        if (!(await lstat(real)).isDirectory()) throw new Unsafe(`${part} is a symlink to something that is not a directory`)
        current = real
      } else {
        throw new Error(`${next} exists and is not a directory`)
      }
    }
    return current
  }

  /**
   * Makes an entry under a name of its own next to `target` and moves it there once it is whole: what
   * was there stays until then. A move replaces an existing symlink, it never writes through it.
   */
  private async replace(target: string, make: (path: string) => Promise<void>): Promise<void> {
    const stats = await lstat(target).catch(() => null)
    if (stats?.isDirectory()) throw new Error(`${target} is a directory`)
    const path = join(dirname(target), `.kyora-${randomUUID()}`)
    try {
      await make(path)
      await moveOver(path, target)
    } finally {
      // still there after a failure, and after a move onto a hard link of the same file
      await unlink(path).catch(() => {})
    }
  }

  async add(entry: TarEntry, body: () => AsyncGenerator<Uint8Array>): Promise<void> {
    const name = cleanName(this.rename(entry.name))
    if (name === null) throw new Unsafe("absolute path or `..`")
    if (name === "") return
    const parts = name.split("/")
    const leaf = parts.pop()!

    if (entry.type === "dir") {
      const dir = await this.directory([...parts, leaf])
      await chmod(dir, (entry.mode & 0o755) | 0o700)
      return
    }
    if (entry.type === "other") {
      this.result.skipped.push(`${name} (tar type ${JSON.stringify(entry.typeflag)})`)
      return
    }

    const parent = await this.directory(parts)
    const target = join(parent, leaf)

    if (entry.type === "symlink") {
      const link = entry.linkname
      if (!link || isAbsolute(link)) throw new Unsafe(`symlink to absolute path ${link}`)
      const path = WINDOWS ? link.replaceAll("\\", "/") : link
      const logical = posix.normalize(posix.join(posix.dirname(name), path))
      if ((WINDOWS && link.includes(":")) || logical === ".." || logical.startsWith("../") || !(await this.staysInside(parent, path))) {
        throw new Unsafe(`symlink to ${link} leads outside the destination`)
      }
      await this.replace(target, (path) => symlink(link, path))
    } else if (entry.type === "hardlink") {
      const source = cleanName(this.rename(entry.linkname))
      if (!source) throw new Unsafe(`hard link to ${entry.linkname}`)
      const sourceParts = source.split("/")
      const sourcePath = join(await this.directory(sourceParts.slice(0, -1)), sourceParts.at(-1)!)
      const stats = await lstat(sourcePath).catch(() => null)
      if (!stats?.isFile()) throw new Unsafe(`hard link to ${entry.linkname}, which is not a regular file inside the destination`)
      await this.replace(target, (path) => linkOrCopy(sourcePath, path, (stats.mode & 0o755) | 0o600))
    } else {
      await this.replace(target, (path) => this.file(entry, body, path))
    }
    this.result.written.push(name)
  }

  private async file(entry: TarEntry, body: () => AsyncGenerator<Uint8Array>, path: string): Promise<void> {
    const mode = (entry.mode & 0o755) | 0o600
    const handle = await open(path, "wx", mode)
    try {
      for await (const chunk of body()) {
        let offset = 0
        while (offset < chunk.length) offset += (await handle.write(chunk, offset)).bytesWritten
        this.result.bytes += chunk.length
      }
    } finally {
      await handle.close()
    }
    await chmod(path, mode)
    if (entry.mtime > 0) await utimes(path, entry.mtime, entry.mtime).catch(() => {})
  }
}

/**
 * Moves `path` over `target`. Windows refuses that when a read-only file or a link to a directory is
 * there: it steps aside then, and comes back if the move fails again.
 */
export async function moveOver(path: string, target: string, move: typeof rename = rename): Promise<void> {
  try {
    await move(path, target)
  } catch (refused) {
    const old = await lstat(target).catch(() => null)
    if (!old || old.isDirectory()) throw refused
    const aside = `${path}-old`
    await move(target, aside).catch(() => {
      throw refused
    })
    try {
      await move(path, target)
    } catch (error) {
      await move(aside, target).catch(() => {
        throw new Error(`cannot be replaced, what was there is ${aside} now`)
      })
      throw error
    }
    await unlink(aside).catch(async (error) => {
      if (!old.isFile()) throw error
      await chmod(aside, 0o600)
      await unlink(aside)
    })
  }
}

/**
 * A hard link where the filesystem allows one, else a copy. The copy is given
 * the mode explicitly, since copyFile does not promise to carry exec bits over.
 */
export async function linkOrCopy(source: string, target: string, mode: number, linker: typeof link = link): Promise<void> {
  try {
    await linker(source, target)
  } catch {
    await copyFile(source, target)
    await chmod(target, mode)
  }
}

/** `rename` maps member names (and hard link targets) before any safety check runs */
export async function extractTar(stream: ReadableStream<Uint8Array>, dest: string, rename: (name: string) => string = (name) => name, checkDestination?: () => void): Promise<ExtractResult> {
  checkDestination?.()
  await mkdir(dest, { recursive: true })
  const extractor = new Extractor(await realpath(dest), rename)
  checkDestination?.()
  for await (const { entry, body } of readTar(stream)) {
    checkDestination?.()
    extractor.result.entries++
    try {
      await extractor.add(entry, body)
    } catch (error) {
      // a broken archive ends the pull; an entry that cannot land only costs that entry
      if (error instanceof TarError) throw error
      if (error instanceof Unsafe) extractor.result.refused.push(`${entry.name} (${error.message})`)
      else extractor.result.failed.push(`${entry.name} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`)
    }
  }
  return extractor.result
}
