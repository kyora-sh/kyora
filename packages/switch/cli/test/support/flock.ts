import { dlopen, FFIType } from "bun:ffi"
import { closeSync, constants, openSync, rmdirSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import type { Machine } from "./machine"

const LOCK_EX = 2

/** holds flock(2) on `path` from this process until the returned function is called */
export function holdFlock(path: string): () => void {
  const { flock } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600)
  if (flock(fd, LOCK_EX) !== 0) throw new Error(`could not lock ${path}`)
  return () => closeSync(fd)
}

/** takes kyora-switch's lock on a provider's slots as the kyora-switch with `pid` would, until the returned function is called */
export function holdSlots(m: Machine, provider: string, pid = process.pid): () => void {
  const marker = m.write(m.slot(provider, ".switch.lock.d", `${pid}-0199a000-0000-7000-8000-000000000001`), "")
  return () => {
    rmSync(marker)
    // from here on the directory may be the next holder's
    try {
      rmdirSync(dirname(marker))
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code!)) throw error
    }
  }
}
