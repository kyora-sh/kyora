import { afterAll, afterEach, beforeEach, expect } from "bun:test"
import { rm } from "node:fs/promises"
import { KEY, TOKEN } from "./fake-vmd"
import { cliCommand, pressCtrlC, tempDir, transcripts, WINDOWS, withProfile } from "./fixtures"

export let root: string

export function useResume() {
  beforeEach(async () => {
    root = await tempDir("resume")
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  afterAll(() => {
    for (const text of transcripts) for (const secret of [KEY, TOKEN]) expect(text).not.toContain(secret)
  })
}

/** quick retries, so a test sees many of them */
export const FAST = { KYORA_VMS_REATTACH_BASE_MS: "40", KYORA_VMS_REATTACH_WINDOW_MS: "20000" }

/** what the command writes, run here */
export function expected(script: string): { stdout: Buffer; stderr: Buffer } {
  const result = Bun.spawnSync(["sh", "-c", script], { stdout: "pipe", stderr: "pipe" })
  return { stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) }
}

export interface RawResult {
  code: number
  stdout: Buffer
  stderr: string
  /** stderr without kyora's own lines: the command's bytes */
  remoteStderr: Buffer
}

/** the CLI with its output as bytes (the fixtures decode text, which would hide a byte out of place) */
export function spawnRaw(args: string[], env: Record<string, string | undefined>, cwd = root) {
  const proc = Bun.spawn({
    cmd: [...cliCommand(), ...args],
    cwd,
    env: Object.fromEntries(Object.entries(withProfile(env)).filter(([, value]) => value !== undefined)) as Record<string, string>,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  if (WINDOWS) pressCtrlC(proc)
  const chunks: Buffer[] = []
  const errors: Buffer[] = []
  const collect = async (stream: ReadableStream<Uint8Array>, into: Buffer[]) => {
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) into.push(Buffer.from(chunk))
  }
  const reading = Promise.all([collect(proc.stdout, chunks), collect(proc.stderr, errors)])
  const done = (async (): Promise<RawResult> => {
    const [code] = await Promise.all([proc.exited, reading])
    const stderr = Buffer.concat(errors)
    const text = stderr.toString("latin1")
    transcripts.push(Buffer.concat(chunks).toString("latin1"), text)
    const remote = text
      .split(/(?<=\n)/)
      .filter((line) => !line.startsWith("[kyora-vms] "))
      .join("")
    return { code, stdout: Buffer.concat(chunks), stderr: stderr.toString("utf8"), remoteStderr: Buffer.from(remote, "latin1") }
  })()
  return { proc, done, stdout: () => Buffer.concat(chunks).toString("utf8") }
}
