import { spawn } from "node:child_process"
import { open } from "node:fs/promises"
import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"

/**
 * What kyora-switch needs from its runtime, on node: APIs, so Node, Bun and Deno run one code path. The two
 * things node: has no common form for live here too: SQLite (bun:sqlite, else node:sqlite) and flock(2),
 * which only Bun reaches (bun:ffi). The slot lock uses atomic directory replacement on every runtime.
 */

export const sleep = (ms: number): Promise<void> => delay(ms)

/** at most the first `limit` bytes of a file, as UTF-8 text */
export async function readHead(path: string, limit: number): Promise<string> {
  const handle = await open(path, "r")
  try {
    const buffer = Buffer.alloc(limit)
    let length = 0
    while (length < limit) {
      const { bytesRead } = await handle.read(buffer, length, limit - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return buffer.subarray(0, length).toString("utf8")
  } finally {
    await handle.close()
  }
}

/** runs `cmd` to its end: exit code (-1 when it could not start or ran past `timeoutMs`) and output */
export function run(cmd: string[], options: { stdin?: string; timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: options.timeoutMs, killSignal: "SIGKILL" })
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.once("error", (error) => resolve({ code: -1, stdout, stderr: stderr || error.message }))
    let inputError: Error | undefined
    child.stdin?.once("error", (error) => { inputError = error })
    child.once("close", (code) => {
      if (code === 0 && inputError) resolve({ code: -1, stdout, stderr: stderr || inputError.message })
      else resolve({ code: code ?? -1, stdout, stderr })
    })
    if (options.stdin !== undefined) child.stdin!.end(options.stdin)
  })
}

const load = createRequire(import.meta.url)

export interface Statement {
  all(...params: unknown[]): unknown[]
  /** null when there is no row */
  get(...params: unknown[]): unknown
  run(...params: unknown[]): unknown
  iterate(...params: unknown[]): IterableIterator<unknown>
}

export interface Database {
  query(sql: string): Statement
  prepare(sql: string): Statement
  exec(sql: string): void
  close(): void
}

interface Native {
  prepare(sql: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown; run(...p: unknown[]): unknown; iterate(...p: unknown[]): IterableIterator<unknown> }
  exec(sql: string): void
  close(): void
}

/** node:sqlite says it is experimental on every load; that line is not the user's business */
function quietly<T>(open: () => T): T {
  const emit = process.emitWarning
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message
    if (/SQLite/i.test(text)) return
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    return open()
  } finally {
    process.emitWarning = emit
  }
}

function nativeOpen(path: string, options: { readonly?: boolean; create?: boolean }): Native {
  if (process.versions.bun) {
    const { Database } = load("bun:sqlite") as { Database: new (path: string, options: object | number) => Native }
    return new Database(path, path.startsWith("file:") ? 0x01 | 0x40 : options.readonly ? { readonly: true } : { create: options.create ?? false })
  }
  const { DatabaseSync } = quietly(() => load("node:sqlite")) as { DatabaseSync: new (path: string, options: object) => Native }
  return new DatabaseSync(path, { readOnly: options.readonly ?? false })
}

/**
 * A SQLite database, read only or not; a `file:` path is a URI (`?immutable=1`), opened read only.
 * `create` makes the file when it is missing (node:sqlite always does for a writable open).
 */
export function openDatabase(path: string, options: { readonly?: boolean; create?: boolean } = {}): Database {
  const db = nativeOpen(path, options)
  // bound as bun:sqlite binds them: node:sqlite refuses undefined and booleans
  const bind = (params: unknown[]) => params.map((value) => (value === undefined ? null : typeof value === "boolean" ? Number(value) : value))
  const statement = (sql: string): Statement => {
    const native = db.prepare(sql)
    return {
      all: (...params) => native.all(...bind(params)),
      get: (...params) => native.get(...bind(params)) ?? null,
      run: (...params) => native.run(...bind(params)),
      iterate: (...params) => native.iterate(...bind(params)),
    }
  }
  return { query: statement, prepare: statement, exec: (sql) => db.exec(sql), close: () => db.close() }
}

/** flock(2) where the runtime can call it (Bun), else null */
export function loadFlock(): ((fd: number, operation: number) => number) | null {
  if (!process.versions.bun) return null
  const { dlopen, FFIType } = load("bun:ffi") as typeof import("bun:ffi")
  const libraries = ["libSystem.B.dylib", "libc.so.6", "libc.so"]
  if (process.platform !== "darwin") libraries.push(libraries.shift()!)
  for (const library of libraries) {
    try {
      return dlopen(library, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock
    } catch {}
  }
  return null
}
