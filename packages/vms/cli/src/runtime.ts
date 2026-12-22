import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process"
import { accessSync, constants as fsConstants, createWriteStream, openAsBlob, statSync } from "node:fs"
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises"
import { delimiter, dirname, extname, join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { setTimeout as delay } from "node:timers/promises"

/**
 * What the CLI needs from its runtime, on node: APIs only, so Node, Bun and Deno run one code path.
 */

// Windows looks a program up in the current directory before PATH, unless told not to
if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath = "1"

export const sleep = (ms: number): Promise<void> => delay(ms)

export async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isFile() ?? false
}

export const readText = (path: string): Promise<string> => readFile(path, "utf8")

export const readBytes = async (path: string): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await readFile(path))

/** at most the first `limit` bytes */
export async function readHead(path: string, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(path, "r")
  try {
    const buffer = new Uint8Array(limit)
    let length = 0
    while (length < limit) {
      const { bytesRead } = await handle.read(buffer, length, limit - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return buffer.slice(0, length)
  } finally {
    await handle.close()
  }
}

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"))
}

/** writes the whole of `data`, making the directory first */
export async function writeData(path: string, data: string | Uint8Array, mode?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, data, mode === undefined ? undefined : { mode })
}

/** streams `body` into `path`, making the directory first; the bytes written */
export async function writeStream(path: string, body: ReadableStream<Uint8Array> | null, exclusive = false): Promise<number> {
  await mkdir(dirname(path), { recursive: true })
  const out = createWriteStream(path, exclusive ? { flags: "wx", mode: 0o600 } : {})
  if (!body) {
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())))
    return 0
  }
  let size = 0
  const counted = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { size += chunk.byteLength; controller.enqueue(chunk) } }))
  await pipeline(Readable.fromWeb(counted as unknown as import("node:stream/web").ReadableStream<Uint8Array>), out)
  return size
}

/** a file as a Blob read when sent, not loaded whole */
export const fileBlob = (path: string, type = ""): Promise<Blob> => openAsBlob(path, { type })

const MIME: Record<string, string> = {
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".xml": "application/xml", ".yaml": "application/yaml",
  ".yml": "application/yaml", ".toml": "application/toml", ".pdf": "application/pdf", ".zip": "application/zip", ".gz": "application/gzip",
  ".tgz": "application/gzip", ".tar": "application/x-tar", ".zst": "application/zstd", ".wasm": "application/wasm", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".avif": "image/avif", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4", ".webm": "video/webm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
}

/** a file's content type by its extension, or null for one not listed */
export const mimeType = (path: string): string | null => MIME[extname(path).toLowerCase()] ?? null

async function stdinBuffer(): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
  return Buffer.concat(chunks)
}

export const stdinBytes = async (): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await stdinBuffer())

export const stdinText = async (): Promise<string> => (await stdinBuffer()).toString("utf8")

/** `cmd` on PATH, as a shell would find it, or null; a path is taken as it is */
export function which(cmd: string): string | null {
  const candidates = cmd.includes("/") ? [cmd] : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, cmd))
  for (const path of candidates) {
    try {
      if (statSync(path).isFile()) {
        accessSync(path, fsConstants.X_OK)
        return path
      }
    } catch {}
  }
  return null
}

export interface Spawned {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  /** the exit code; a process ended by a signal gives 128 + its number, as a shell would */
  exited: Promise<number>
  kill(): void
}

export interface SpawnOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  /** fed to the process, which otherwise gets none */
  stdin?: string | Uint8Array
  signal?: AbortSignal
}

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGPIPE: 13, SIGTERM: 15 }

/** a process with its output piped; a missing command throws, as Bun.spawn did */
export function spawn(cmd: string[], options: SpawnOptions = {}): Spawned {
  const child = nodeSpawn(cmd[0]!, cmd.slice(1), {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv | undefined,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    signal: options.signal,
  })
  const exited = new Promise<number>((resolve, reject) => {
    let inputError: Error | undefined
    child.stdin?.once("error", (error) => { inputError = error })
    let spawned = false
    child.once("spawn", () => (spawned = true))
    child.once("error", (error) => {
      if (!spawned) reject(error)
    })
    child.once("close", (code, signal) => {
      if (code === 0 && inputError) reject(inputError)
      else resolve(code ?? 128 + (signal ? (SIGNALS[signal] ?? 1) : 1))
    })
  })
  exited.catch(() => {})
  if (options.stdin !== undefined) child.stdin!.end(options.stdin)
  return {
    stdout: Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr!) as unknown as ReadableStream<Uint8Array>,
    exited,
    kill: () => void child.kill(),
  }
}

/** runs `cmd` to its end: exit code (-1 when it could not start) and output */
export async function run(cmd: string[], options: SpawnOptions = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const child = spawn(cmd, options)
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { code, stdout, stderr }
  } catch (error) {
    return { code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) }
  }
}

/** the same, blocking: for what has to finish before the next byte goes to the terminal */
export function runSync(cmd: string[], options: { cwd?: string; stdin?: "inherit" | "ignore" } = {}): { code: number; stdout: string; stderr: string } {
  const result = nodeSpawnSync(cmd[0]!, cmd.slice(1), { cwd: options.cwd, stdio: [options.stdin ?? "ignore", "pipe", "pipe"], encoding: "utf8" })
  return { code: result.error ? -1 : (result.status ?? 1), stdout: result.stdout ?? "", stderr: result.error ? result.error.message : (result.stderr ?? "") }
}

/** starts `cmd` and lets it run on after this process exits */
export function detach(cmd: string[]): void {
  const child = nodeSpawn(cmd[0]!, cmd.slice(1), { stdio: "ignore", detached: true })
  child.on("error", () => {})
  child.unref()
}
