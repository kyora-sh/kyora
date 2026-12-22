import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assertHttpsOrigin, cookieHeader, findBrowser, keepCookies, webHeaders, webLogin, type WebSessionConfig } from "./web-session"

let dir: string
const previousRoot = process.env.KYORA_SWITCH_DIR

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kyora-switch-webtest-"))
  process.env.KYORA_SWITCH_DIR = join(dir, "slots")
})

afterEach(async () => {
  if (previousRoot === undefined) delete process.env.KYORA_SWITCH_DIR
  else process.env.KYORA_SWITCH_DIR = previousRoot
  delete process.env.KYORA_TEST_SITE_URL
  await rm(dir, { recursive: true, force: true })
})

const FAR = Math.floor(Date.now() / 1000) + 86_400
const SITE: WebSessionConfig = {
  origin: "https://dev.example.test",
  originEnv: "KYORA_TEST_SITE_URL",
  cookieDomains: ["dev.example.test", "example.test"],
  sessionCookies: ["site_sess"],
  probe: { path: "/api/auth/me" },
}

const session = { name: "site_sess", value: "fake-session-value", domain: "dev.example.test", path: "/", expires: FAR, session: false, secure: true, httpOnly: true }

test("without an allowlist every cookie of the configured domains that reaches the origin is kept", () => {
  const kept = keepCookies(SITE, [
    session,
    { name: "wide", value: "w", domain: ".example.test", path: "/", expires: -1, session: true },
    { name: "apex_only", value: "a", domain: "example.test", path: "/" },
    { name: "billing", value: "b", domain: "billing.dev.example.test", path: "/" },
    { name: "other", value: "o", domain: ".facebook.test", path: "/" },
    { name: 7, value: "x", domain: "dev.example.test" },
  ])
  expect(kept).toEqual([
    { name: "site_sess", value: "fake-session-value", domain: "dev.example.test", path: "/", expires: FAR, secure: true },
    { name: "wide", value: "w", domain: ".example.test", path: "/" },
  ])
})

test("a site's origin must be https", async () => {
  expect(() => assertHttpsOrigin({ ...SITE, origin: "http://dev.example.test" })).toThrow("is not https")
  expect(() => webHeaders({ ...SITE, origin: "http://127.0.0.1:1" }, { cookies: [], savedAt: 0 }, "/")).toThrow("is not https")
  await expect(webLogin({ ...SITE, origin: "http://dev.example.test" }, { browser: "/nonexistent" })).rejects.toThrow("is not https")
})

test("a secure cookie is not sent over http", () => {
  const cookies = [
    { name: "a", value: "1", domain: ".example.test", path: "/" },
    { name: "d", value: "4", domain: "dev.example.test", path: "/", secure: true },
  ]
  expect(cookieHeader(cookies, new URL("https://dev.example.test/"))).toBe("a=1; d=4")
  expect(cookieHeader(cookies, new URL("http://dev.example.test/"))).toBe("a=1")
})

test("on macOS findBrowser prefers Chrome or Chromium, then Playwright's newest Chromium, then Edge or Brave, and never Firefox", async () => {
  const home = join(dir, "home")
  const apps = join(dir, "Applications")
  const touch = async (path: string) => {
    await mkdir(join(path, ".."), { recursive: true })
    await Bun.write(path, "")
    await chmod(path, 0o755)
  }
  const mac = () => findBrowser({}, "darwin", home, [apps])
  await touch(join(apps, "Firefox.app/Contents/MacOS/firefox"))
  expect(mac()).toBeUndefined()
  await touch(join(apps, "Brave Browser.app/Contents/MacOS/Brave Browser"))
  expect(mac()).toBe(join(apps, "Brave Browser.app/Contents/MacOS/Brave Browser"))
  const playwright = join(home, "Library/Caches/ms-playwright")
  await mkdir(join(playwright, "chromium_headless_shell-1300/chrome-mac-arm64"), { recursive: true })
  await touch(join(playwright, "chromium-1223/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"))
  await touch(join(playwright, "chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"))
  expect(mac()).toBe(join(playwright, "chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"))
  await touch(join(apps, "Chromium.app/Contents/MacOS/Chromium"))
  expect(mac()).toBe(join(apps, "Chromium.app/Contents/MacOS/Chromium"))
  await touch(join(apps, "Google Chrome.app/Contents/MacOS/Google Chrome"))
  expect(mac()).toBe(join(apps, "Google Chrome.app/Contents/MacOS/Google Chrome"))
})

/** a launcher script for the fake browser, so the test needs no executable bit in git */
async function fakeBrowser(env: Record<string, string>): Promise<{ path: string; log: () => Promise<Record<string, unknown>[]> }> {
  const logPath = join(dir, "browser.log")
  const path = join(dir, "fake-chrome")
  const exports = Object.entries({ ...env, FAKE_BROWSER_LOG: logPath }).map(([key, value]) => `export ${key}='${value.replace(/'/g, `'\\''`)}'`)
  await Bun.write(path, `#!/bin/sh\n${exports.join("\n")}\nexec '${process.execPath}' '${join(import.meta.dir, "..", "test", "support", "fake-browser.ts")}' "$@"\n`)
  await chmod(path, 0o755)
  return {
    path,
    log: async () => (await Bun.file(logPath).text()).trim().split("\n").map((line) => JSON.parse(line)),
  }
}

function site() {
  const seen: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const cookie = request.headers.get("cookie") ?? ""
      seen.push(`${new URL(request.url).pathname} ${cookie} ${request.headers.get("user-agent")}`)
      return cookie.includes("site_sess=fake-session-value") ? Response.json({ id: "fixture" }) : Response.json({ error: "login" }, { status: 401 })
    },
  })
  process.env.KYORA_TEST_SITE_URL = server.url.href
  return { seen, [Symbol.dispose]: () => server.stop(true) }
}

const profileOf = (argv: string[]) => argv.find((arg) => arg.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length)

test("a login that never comes ends with nothing kept and the profile deleted", async () => {
  using server = site()
  const never = await fakeBrowser({ FAKE_BROWSER_COOKIES: JSON.stringify([{ ...session, value: "not-accepted" }]) })
  await expect(webLogin(SITE, { browser: never.path, pollMs: 20, timeoutMs: 1500 })).rejects.toThrow("no login within")
  const log = await never.log()
  expect(log.at(-1)).toEqual({ method: "Browser.close" })
  expect(existsSync(profileOf(log[0]!.argv as string[]))).toBe(false)
  expect(server.seen).toHaveLength(1)
})
