import { randomUUID } from "node:crypto"
import { mkdtemp, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync, statSync, writeSync } from "node:fs"
import { loadFlock, sleep } from "./runtime"

const LOCK_EX = 2
const LOCK_NB = 4
const LOCK_UN = 8

export class LockUnavailable extends Error {}

/** a CLI held the lock on its own login store past the wait: it may be renewing or rewriting that login right now */
export class LoginLockBusy extends Error {}

let flockSymbol: ((fd: number, operation: number) => number) | null | undefined

function flock(fd: number, operation: number): number {
  if (flockSymbol === undefined) flockSymbol = loadFlock()
  if (!flockSymbol) throw new LockUnavailable("kyora-switch cannot take file locks on this platform or runtime")
  return flockSymbol(fd, operation)
}

/** ` (pid N)` for the process a lock file's stamp names, else nothing */
function holderOf(path: string): string {
  try {
    const pid = readFileSync(path, "utf8").trim().split(":")[0]
    return pid && /^\d+$/.test(pid) ? ` (pid ${pid})` : ""
  } catch {
    return ""
  }
}

/**
 * Takes an exclusive flock on `path` as grok takes its own: flock, check the file was not replaced
 * meanwhile, stamp `pid:unix seconds`. Each call opens its own descriptor, so two callers in one
 * process exclude each other too. `busy` makes the error once `timeoutMs` passes. The directory
 * must exist.
 */
export async function acquireLock(path: string, timeoutMs: number, busy: (holder: string) => Error): Promise<number> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600)
    let held = false
    try {
      held = flock(fd, LOCK_EX | LOCK_NB) === 0
      const current = held ? statSync(path, { throwIfNoEntry: false }) : undefined
      const mine = fstatSync(fd)
      if (current && current.ino === mine.ino && current.dev === mine.dev) {
        ftruncateSync(fd, 0)
        writeSync(fd, `${process.pid}:${Math.floor(Date.now() / 1000)}`, 0)
        return fd
      }
    } catch (error) {
      if (held) flock(fd, LOCK_UN)
      closeSync(fd)
      throw error
    }
    if (held) flock(fd, LOCK_UN)
    closeSync(fd)
    if (Date.now() >= deadline) throw busy(holderOf(path))
    await sleep(50)
  }
}

/** Rename a populated directory into place. A previous holder's unique marker can be
 * removed after a crash without unlinking a new holder's marker. */
export async function acquireSlotLock(path: string, timeoutMs: number, busy: (holder: string) => Error): Promise<() => Promise<void>> {
  const end = Date.now() + timeoutMs
  const candidate = await mkdtemp(path + "-")
  const marker = process.pid + "-" + randomUUID()
  const clear = async (dir: string, name: string) => {
    await rm(join(dir, name), { force: true })
    await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error
    })
  }
  try {
    await writeFile(join(candidate, marker), "", { mode: 0o600 })
    for (;;) {
      try {
        await rename(candidate, path)
        return () => clear(path, marker)
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
      }
      const entries = await readdir(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return []
        throw error
      })
      const owner = entries[0] ?? ""
      const pid = Number(/^([1-9]\d*)-[a-f0-9-]+$/.exec(owner)?.[1])
      if (pid) {
        try {
          process.kill(pid, 0)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            await clear(path, owner)
            continue
          }
        }
      }
      if (Date.now() >= end) throw busy(pid ? ` (pid ${pid})` : "")
      await sleep(50)
    }
  } catch (error) {
    await clear(candidate, marker)
    throw error
  }
}

export function releaseLock(fd: number): void {
  flock(fd, LOCK_UN)
  closeSync(fd)
}
