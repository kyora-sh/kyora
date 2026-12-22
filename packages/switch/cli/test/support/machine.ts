import { afterEach, beforeEach, test } from "bun:test"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { command, NO_BUNFIG, UNDER_NATIVE } from "./command"

/** what a change leaves beside the slots: the file it held flock(2) on, which Windows does not have */
export const LOCK_FILE = process.platform === "win32" ? [] : [".switch.lock"]

export type ProviderId = "claude" | "codex" | "opencode" | "muse" | "grok" | "agy"

export interface Result {
  code: number
  out: string
  err: string
  /** stdout then stderr */
  all: string
}

export type Env = Record<string, string | undefined>

/** nothing listens there: a vendor call a test did not set up fails at once and never leaves the machine */
const NOWHERE = "http://127.0.0.1:1/nothing"
const VENDOR_URLS = [
  "KYORA_CLAUDE_USAGE_URL", "KYORA_CLAUDE_TOKEN_URL", "KYORA_CODEX_USAGE_URL", "KYORA_CODEX_TOKENS_URL", "KYORA_OPENCODE_USAGE_URL",
  "KYORA_GROK_USAGE_URL", "KYORA_GROK_TOKEN_URL", "KYORA_MUSE_USAGE_URL", "KYORA_AGY_USAGE_URL", "KYORA_AGY_TOKEN_URL", "KYORA_OPENROUTER_MODELS_URL",
]

/**
 * the Keychain exists on macOS only: the TypeScript CLI is told it runs there, a native binary has to. One that
 * bypassed the fake `security` would reach the login keychain of whoever runs the tests, so natively this is for CI's Macs
 */
export const NO_KEYCHAIN = UNDER_NATIVE && !(process.platform === "darwin" && process.env.CI === "true")
export const keychainTest = test.skipIf(NO_KEYCHAIN)

/** a throwaway machine per test: its own HOME, login locations, slot store, and a PATH with nothing but fake tools */
export class Machine {
  root = ""
  env: Env = {}

  constructor(private readonly keychain: boolean) {}

  start(): void {
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "kyora-switch-test-")))
    for (const dir of ["home", "bin", "tmp", "running"]) mkdirSync(this.at(dir))
    this.env = {
      PATH: this.at("bin"),
      HOME: this.at("home"),
      ...(process.platform === "win32" ? { USERPROFILE: this.at("home") } : {}),
      USER: userInfo().username,
      TMPDIR: this.at("tmp"),
      ...(process.platform === "win32" ? { TMP: this.at("tmp"), TEMP: this.at("tmp") } : {}),
      TZ: "UTC",
      XDG_CONFIG_HOME: this.at("home", ".config"),
      XDG_DATA_HOME: this.at("home", ".local", "share"),
      XDG_STATE_HOME: this.at("home", ".local", "state"),
      CLAUDE_CONFIG_DIR: this.at("home", ".claude"),
      CODEX_HOME: this.at("home", ".codex"),
      GROK_HOME: this.at("home", ".grok"),
      ANTIGRAVITY_GEMINI_DIR: this.at("home", ".gemini"),
      KYORA_SWITCH_DIR: this.at("home", ".kyora", "switch"),
      KYORA_SWITCH_NO_KEYCHAIN: this.keychain ? "0" : "1",
      ...Object.fromEntries(VENDOR_URLS.map((name) => [name, NOWHERE])),
    }
    this.tool("pgrep", `name="\${2%%(*}"\n[ -e "${this.at("running")}/$name" ] || exit 1\nwhile read -r pid; do echo "$pid"; done < "${this.at("running")}/$name"`)
    this.tool("ps", "exit 0")
    if (this.keychain) {
      this.env.FAKE_KEYCHAIN = this.at("keychain.json")
      this.env.FAKE_KEYCHAIN_LOG = this.at("keychain.log")
      this.tool("security", `exec "${process.execPath}" --no-env-file --config=${NO_BUNFIG} "${join(import.meta.dir, "fake-security.ts")}" "$@"`)
      this.write("darwin.ts", 'Object.defineProperty(process, "platform", { value: "darwin" })\n')
    }
  }

  stop(): void {
    rmSync(this.root, { recursive: true, force: true })
  }

  at(...parts: string[]): string {
    return join(this.root, ...parts)
  }

  /** a path under the slot store: `slot("claude", "work", "credentials.json")` */
  slot(...parts: string[]): string {
    return join(this.env.KYORA_SWITCH_DIR!, ...parts)
  }

  /** writes a file (an object as JSON), making its directories; a relative path is under the root */
  write(path: string, contents: string | object, mode?: number): string {
    const target = isAbsolute(path) ? path : this.at(path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, typeof contents === "string" ? contents : JSON.stringify(contents), { mode })
    if (process.platform === "win32" && typeof contents === "string" && contents.startsWith("#!")) copyFileSync(join(process.env.KYORA_TEST_TOOLS!, "shim.exe"), `${target}.exe`)
    return target
  }

  read(path: string): string {
    return readFileSync(isAbsolute(path) ? path : this.at(path), "utf8")
  }

  json(path: string): any
  json<T>(path: string): T
  json<T>(path: string): T {
    return JSON.parse(this.read(path)) as T
  }

  exists(path: string): boolean {
    return existsSync(isAbsolute(path) ? path : this.at(path))
  }

  mode(path: string): number {
    const info = statSync(isAbsolute(path) ? path : this.at(path))
    // Windows has no modes: what is private elsewhere counts as that
    if (process.platform === "win32") return info.isDirectory() ? 0o700 : 0o600
    return info.mode & 0o777
  }

  /** a shell script on the CLI's PATH, which holds no other tool: builtins and absolute paths only; null removes it */
  tool(name: string, script: string | null): void {
    rmSync(this.at("bin", name), { force: true })
    rmSync(this.at("bin", `${name}.exe`), { force: true })
    if (script !== null) this.write(this.at("bin", name), `#!/bin/sh\n${script}\n`, 0o755)
  }

  /** makes `pgrep` find a provider's CLI running, or idle with no pids; it may change while the CLI under test runs */
  running(provider: ProviderId, ...pids: number[]): void {
    if (pids.length === 0) rmSync(this.at("running", provider), { force: true })
    else this.write(this.at("running", provider), `${pids.join("\n")}\n`)
  }

  /** a stored slot, as `save` writes one: slot.json, then the provider's own files */
  putSlot(provider: ProviderId, name: string, identity: object, files: Record<string, string | object> = {}, meta: object = {}): void {
    this.write(this.slot(provider, name, "slot.json"), { name, provider, identity, createdAt: 1, updatedAt: 1, ...meta })
    for (const [file, contents] of Object.entries(files)) this.write(this.slot(provider, name, file), contents, 0o600)
  }

  /** the fake Keychain's items by `<service>/<account>`; `account` defaults to the user running the tests */
  keychainItem(service: string, account = userInfo().username): string | undefined {
    return this.exists("keychain.json") ? this.json<Record<string, string>>("keychain.json")[`${service}/${account}`] : undefined
  }

  setKeychainItem(service: string, value: string | null, account = userInfo().username): void {
    const items = this.exists("keychain.json") ? this.json<Record<string, string>>("keychain.json") : {}
    if (value === null) delete items[`${service}/${account}`]
    else items[`${service}/${account}`] = value
    this.write("keychain.json", items)
  }

  spawn(args: string[], options: { env?: Env; cwd?: string; stdin?: string } = {}) {
    const env = Object.fromEntries(Object.entries({ ...this.env, ...options.env }).filter(([, value]) => value !== undefined)) as Record<string, string>
    const proc = Bun.spawn([...command(this.keychain && process.platform !== "darwin" ? this.at("darwin.ts") : undefined), ...args], {
      cwd: options.cwd ?? this.env.HOME,
      env,
      stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
    })
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(([out, err, code]): Result => ({ code, out, err, all: `${out}${err}` }))
    return { proc, done }
  }

  run(...args: string[]): Promise<Result> {
    return this.spawn(args).done
  }

  runWith(env: Env, ...args: string[]): Promise<Result> {
    return this.spawn(args, { env }).done
  }
}

export function useMachine(options: { keychain?: boolean } = {}): Machine {
  const machine = new Machine(options.keychain ?? false)
  beforeEach(() => machine.start())
  afterEach(() => machine.stop())
  return machine
}
