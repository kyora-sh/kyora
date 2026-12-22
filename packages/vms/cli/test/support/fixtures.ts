import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { chmod, mkdir, mkdtemp, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { KEY, TOKEN } from "./fake-vmd"

export const ENTRY = join(import.meta.dir, "..", "..", "src", "index.ts")
/** the `kyora` bin; `kyora vms <args…>` is what ENTRY (`kyora-vms`) runs */
export const KYORA_ENTRY = join(import.meta.dir, "..", "..", "src", "kyora.ts")

const native = process.env.KYORA_TEST_BIN && resolve(process.env.KYORA_TEST_BIN)
export const UNDER_NATIVE = Boolean(native)
export const UNDER_DENO = !UNDER_NATIVE && (process.env.KYORA_TEST_RUNTIME ?? "").includes("deno")

export const WINDOWS = process.platform === "win32"
let alias: string | undefined

/** a program built from support/windows, which stands in for what Windows lacks */
export const windowsTool = (name: "shim" | "ctrlc" | "fresh") => join(process.env.KYORA_TEST_TOOLS!, `${name}.exe`)
/** on Windows the home directory is USERPROFILE: a test that sets HOME moves both */
export const withProfile = (env: Record<string, string | undefined>) => (WINDOWS && env.HOME !== undefined ? { USERPROFILE: env.HOME, ...env } : env)

function nativeAlias(bin: string): string {
  if (!alias) {
    const path = join(TEST_HOME, WINDOWS ? "kyora-vms.exe" : "kyora-vms")
    if (WINDOWS) copyFileSync(bin, path)
    else symlinkSync(bin, path)
    alias = path
  }
  return alias
}

/** run KYORA_TEST_BIN first, else the built bin under KYORA_TEST_RUNTIME (JSON argv), else Bun on source */
export function cliCommand(entry = ENTRY, loadDotenv = false): string[] {
  if (native) return entry === ENTRY ? [nativeAlias(native)] : [native]
  const runtime = process.env.KYORA_TEST_RUNTIME
  // the runtime by its full path: some tests narrow PATH (no git) for the CLI they start
  const [bin, ...flags] = runtime ? (JSON.parse(runtime) as string[]) : []
  if (bin && (entry === ENTRY || entry === KYORA_ENTRY)) return [Bun.which(bin) ?? bin, ...flags, join(import.meta.dir, "..", "..", "dist", entry === ENTRY ? "index.js" : "kyora.js")]
  return [process.execPath, ...(loadDotenv ? [] : ["--no-env-file"]), entry]
}

/**
 * The CLI under test gets a HOME of its own even when the package's test preload
 * did not run (a `bun test` from the repo root), so it can never find the
 * developer's real ~/.config/kyora-vms/env.
 */
export const TEST_HOME = mkdtempSync(join(tmpdir(), "kyora-vms-cli-home-"))
process.on("exit", () => rmSync(TEST_HOME, { recursive: true, force: true }))

/** git that can never see the developer's own gitconfig, global excludes or hooks */
export const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
}

export function sh(cmd: string[], cwd?: string): string {
  const result = Bun.spawnSync(cmd, { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

export async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `kyora-vms-test-${prefix}-`))
}

export async function write(root: string, path: string, contents: string, mode?: number): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await Bun.write(join(root, path), contents)
  if (WINDOWS && contents.startsWith("#!") && /(^|[\\/])[\w-]+$/.test(path) && !path.includes(".git/")) copyFileSync(windowsTool("shim"), `${join(root, path)}.exe`)
  if (mode !== undefined) await chmod(join(root, path), mode)
}

export const LONG_NAME = `deep/${"nested-directory-name/".repeat(6)}naïve-ünïcode-file.txt`

/**
 * A repo with every case the packer must get right: ignored build output and
 * secrets, an untracked file, an executable script, an in-tree and an escaping
 * symlink, a file deleted from the worktree but still in the index, a nested
 * repo with its own .gitignore, and a path too long for plain ustar.
 */
export async function makeRepo(root: string): Promise<string> {
  const repo = join(root, "repo")
  await mkdir(repo, { recursive: true })
  sh(["git", "init", "--quiet", "-b", "main"], repo)
  await write(repo, ".gitignore", "target/\n*.log\nsecret.env\n")
  await write(repo, "src/main.rs", 'fn main() { println!("hi") }\n')
  await write(repo, "build.sh", "#!/bin/sh\necho built-ok\n", 0o755)
  await write(repo, "gone.txt", "deleted after commit\n")
  await write(repo, LONG_NAME, "long\n")
  await symlink("src/main.rs", join(repo, "link.rs"))
  await symlink("../../outside-secret", join(repo, "escape"))
  sh(["git", "add", "-A"], repo)
  sh(["git", "commit", "--quiet", "-m", "init"], repo)
  sh(["rm", "gone.txt"], repo)

  await write(repo, "notes.txt", "untracked but not ignored\n")
  await write(repo, "secret.env", "TOKEN=hunter2\n")
  await write(repo, "debug.log", "noise\n")
  await write(repo, "target/debug/big.bin", "x".repeat(1024))

  const nested = join(repo, "nested")
  await mkdir(nested)
  sh(["git", "init", "--quiet", "-b", "main"], nested)
  await write(nested, ".gitignore", "cache/\n")
  await write(nested, "lib.txt", "nested repo file\n")
  await write(nested, "cache/junk.bin", "junk\n")
  return repo
}

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

export interface CliOptions {
  nohup?: boolean
  cwd?: string
  /** replaces the default URL/key env entirely when given */
  env?: Record<string, string | undefined>
  stdin?: string
  /** run without --no-env-file, the way `bun src/index.ts` would */
  loadDotenv?: boolean
  /** the script to run instead of ENTRY */
  entry?: string
}

/** every stdout and stderr any test saw, checked for the key at the end */
export const transcripts: string[] = []

/** BROWSER=none: nothing a test runs may open a real browser on the developer's desktop; nor look for a newer release */
export function baseEnv(url: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { ...GIT_ENV, HOME: TEST_HOME, XDG_CONFIG_HOME: undefined, KYORA_VMS_URL: url, KYORA_VMS_KEY: KEY, BROWSER: "none", NO_COLOR: "1", KYORA_NO_UPDATE_NOTIFIER: "1", ...extra }
}

/** the same, pointed at a fake kyora cloud with a personal token */
export function platformEnv(url: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return baseEnv(url, { KYORA_VMS_KEY: undefined, KYORA_TOKEN: TOKEN, ...extra })
}

/** makes kill("SIGINT") press Ctrl-C in the hidden console of `proc`: Windows has no signals to send */
export function pressCtrlC(proc: Bun.Subprocess): void {
  const kill = proc.kill.bind(proc)
  proc.kill = (signal) => {
    if (signal !== "SIGINT") return kill(signal)
    void Bun.spawn([windowsTool("ctrlc"), String(proc.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).exited.then((code) => code && console.error(`ctrlc: error ${code}`))
  }
}

export function spawnCli(args: string[], options: CliOptions & { env: Record<string, string | undefined> }) {
  const proc = Bun.spawn({
    cmd: [...(options.nohup ? ["nohup"] : []), ...cliCommand(options.entry, options.loadDotenv), ...args],
    cwd: options.cwd,
    env: Object.fromEntries(Object.entries(withProfile(options.env)).filter(([, value]) => value !== undefined)) as Record<string, string>,
    stdin: options.stdin !== undefined ? Buffer.from(options.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  if (WINDOWS) pressCtrlC(proc)
  let stdout = ""
  let stderr = ""
  const read = async (stream: ReadableStream<Uint8Array>, append: (text: string) => void) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) append(decoder.decode(chunk, { stream: true }))
  }
  const reading = Promise.all([read(proc.stdout, (text) => (stdout += text)), read(proc.stderr, (text) => (stderr += text))])
  const done = (async (): Promise<CliResult> => {
    const [code] = await Promise.all([proc.exited, reading])
    transcripts.push(stdout, stderr)
    return { code, stdout, stderr }
  })()
  return { proc, done, stdout: () => stdout, stderr: () => stderr }
}

export async function cli(args: string[], options: CliOptions & { env: Record<string, string | undefined> }): Promise<CliResult> {
  return spawnCli(args, options).done
}

export async function waitFor<T>(check: () => T | undefined | null | false, timeoutMs = 10_000, what = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = check()
    if (value) return value
    await Bun.sleep(20)
  }
  throw new Error(`timed out waiting for ${what}`)
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** resident memory of a process in bytes, 0 once it is gone */
export function rssOf(pid: number): number {
  const result = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" })
  return (Number.parseInt(result.stdout.toString().trim(), 10) || 0) * 1024
}
