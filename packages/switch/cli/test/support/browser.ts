import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { NO_BUNFIG } from "./command"
import type { Machine } from "./machine"

export interface Browser {
  path: string
  /** its command line and pid, then every DevTools method it was sent; only finished lines, as it may still be writing */
  log(): Record<string, any>[]
  methods(): string[]
  argv(): string[]
  /** the profile it was started on */
  profile(): string
}

/** a stand-in for Chrome (fake-browser.ts) for KYORA_SWITCH_BROWSER; `env` are its FAKE_BROWSER_ settings */
export function fakeBrowser(m: Machine, name: string, env: { cookies?: object[]; loginAfter?: number; quitAfter?: number; stubborn?: boolean } = {}): Browser {
  const logFile = m.at(`${name}.log`)
  const settings = {
    FAKE_BROWSER_LOG: logFile,
    ...(env.cookies ? { FAKE_BROWSER_COOKIES: JSON.stringify(env.cookies) } : {}),
    ...(env.loginAfter ? { FAKE_BROWSER_LOGIN_AFTER: String(env.loginAfter) } : {}),
    ...(env.quitAfter ? { FAKE_BROWSER_QUIT_AFTER: String(env.quitAfter) } : {}),
    ...(env.stubborn ? { FAKE_BROWSER_STUBBORN: "1" } : {}),
  }
  const exports = Object.entries(settings).map(([key, value]) => `export ${key}='${value}'`)
  const path = m.write(`browsers/${name}`, `#!/bin/sh\n${exports.join("\n")}\nexec '${process.execPath}' --no-env-file --config=${NO_BUNFIG} '${join(import.meta.dir, "fake-browser.ts")}' "$@"\n`, 0o755)
  const log = () => (existsSync(logFile) ? m.read(logFile).split("\n").slice(0, -1).map((line) => JSON.parse(line)) : [])
  const argv = () => log()[0]!.argv as string[]
  return {
    path: process.platform === "win32" ? `${path}.exe` : path,
    log,
    methods: () => log().flatMap((entry) => entry.method ?? []),
    argv,
    profile: () => argv().find((arg) => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length),
  }
}

/** the throwaway profiles left in the temporary directory */
export const profiles = (m: Machine): string[] => readdirSync(m.at("tmp")).filter((name) => name.startsWith("kyora-switch-web-")).sort()
