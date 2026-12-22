import { dlopen, FFIType } from "bun:ffi"
import { closeSync, constants, openSync } from "node:fs"

const LOCK_EX = 2

/** holds flock(2) on `path` from this process until the returned function is called */
export function holdFlock(path: string): () => void {
  const { flock } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600)
  if (flock(fd, LOCK_EX) !== 0) throw new Error(`could not lock ${path}`)
  return () => closeSync(fd)
}
