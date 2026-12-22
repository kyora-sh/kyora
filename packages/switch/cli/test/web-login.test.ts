import { expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, symlinkSync, utimesSync } from "node:fs"
import { dirname, join } from "node:path"
import { fakeBrowser, profiles } from "./support/browser"
import { UNDER_NATIVE } from "./support/command"
import { Machine } from "./support/machine"
import { apiKey, inAnHour, putMuseSlot, putWebSession, startPortal, webSessionFile, type Portal } from "./support/muse"
import { startVendor } from "./support/vendor"

/** `muse web-login`: a dev.meta.ai browser session for a slot, logged into by hand in a throwaway profile. It looks at the browser's cookies every two seconds */

const SESSION = { name: "llama_dev_sess", value: "fake-web-session", domain: "dev.meta.ai", path: "/", expires: inAnHour(), session: false, secure: true, httpOnly: true }
const STORED = { name: "llama_dev_sess", value: "fake-web-session", domain: "dev.meta.ai", path: "/", expires: SESSION.expires, secure: true }
/** the cookie the fake browser holds from the start, as it is stored */
const DATR = { name: "datr", value: "fake-datr", domain: ".meta.ai", path: "/", secure: true }

const opening = (path: string) => `[kyora-switch] opening ${path} with a fresh, temporary profile\n`
const WAITING = "[kyora-switch] log in to dev.meta.ai in the browser window; kyora-switch never types into it and waits up to 10 min\n"
const CLOSED = "[kyora-switch] the browser was closed before the login finished\n"
const NO_BROWSER = "[kyora-switch] web-login needs Google Chrome or Chromium (Firefox cannot hand the session back): install one, or run `bunx playwright install chromium`, or point KYORA_SWITCH_BROWSER at a Chromium-family browser's executable\n"
const QUIT = "#!/bin/sh\nexit 0\n"

/** the cases run side by side, each on a machine of its own: web-login's pauses are long */
const on = (run: (m: Machine, portal: Portal) => Promise<void>, options: { keychain?: boolean } = {}) => async () => {
  const m = new Machine(options.keychain ?? false)
  m.start()
  const portal = startPortal(m)
  try {
    await run(m, portal)
  } finally {
    portal.stop()
    m.stop()
  }
}

const putSlot = (m: Machine, name: string) => putMuseSlot(m, name, apiKey(`fake-key-${name}`))
const start = (m: Machine, slot: string, browser: string) => m.spawn(["muse", "web-login", slot], { env: { KYORA_SWITCH_BROWSER: browser } })
const webLogin = (m: Machine, slot: string, browser: string) => start(m, slot, browser).done

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch {
    return true
  }
}

test.concurrent("web-login opens a headful browser on a throwaway profile, waits for the login, keeps the site's own cookies and cleans up", on(async (m, portal) => {
  putSlot(m, "work")
  const cookie = (extra: object) => ({ name: "dpr", value: "2", path: "/", ...extra })
  const browser = fakeBrowser(m, "chrome", {
    loginAfter: 1,
    cookies: [
      SESSION,
      cookie({ domain: ".Dev.Meta.AI", expires: -1, session: true, secure: false }),
      cookie({ name: "_fbp", domain: "dev.meta.ai", path: "", expires: 4_070_908_800.5 }),
      // never sent to the site, not a cookie its requests need, or no cookie at all
      cookie({ domain: "meta.ai" }),
      cookie({ domain: "billing.dev.meta.ai" }),
      cookie({ domain: ".facebook.com" }),
      cookie({ name: "tracker", domain: ".meta.ai" }),
      cookie({ name: 7, domain: "dev.meta.ai" }),
      cookie({ value: null, domain: "dev.meta.ai" }),
    ],
  })
  // a site that is down says nothing about the session, so it is asked again
  portal.refusal = 503
  portal.accepts = () => portal.seen.length > 1
  const before = Date.now()
  expect(await webLogin(m, "work", browser.path)).toMatchObject({ code: 0, out: `muse "work" web session saved: ${m.slot("web-sessions", "muse", "work.json")}\n`, err: opening(browser.path) + WAITING })

  const text = m.read(webSessionFile(m, "work"))
  const { savedAt } = JSON.parse(text)
  const kept = [DATR, STORED, { name: "dpr", value: "2", domain: ".Dev.Meta.AI", path: "/" }, { name: "_fbp", value: "2", domain: "dev.meta.ai", path: "/", expires: 4_070_908_800.5 }]
  expect(text).toBe(`${JSON.stringify({ cookies: kept, userAgent: "FakeChrome/1.0 (fixture)", savedAt })}\n`)
  expect(savedAt).toBeGreaterThanOrEqual(before)
  expect(savedAt).toBeLessThanOrEqual(Date.now())
  expect(m.mode(webSessionFile(m, "work"))).toBe(0o600)
  expect(m.mode(m.slot("web-sessions"))).toBe(0o700)

  expect(portal.seen).toHaveLength(2)
  for (const probe of portal.seen) {
    expect(probe).toMatchObject({ method: "GET", path: "/api/auth/me", body: "", headers: { cookie: "datr=fake-datr; llama_dev_sess=fake-web-session; dpr=2; _fbp=2", "user-agent": "FakeChrome/1.0 (fixture)", accept: "application/json" } })
  }
  expect(dirname(browser.profile())).toBe(m.at("tmp"))
  expect(browser.argv()).toEqual([
    expect.stringMatching(/^--user-data-dir=.*\/kyora-switch-web-[^/]+$/),
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--new-window",
    "https://dev.meta.ai/",
  ])
  expect(browser.methods()).toEqual(["Browser.getVersion", "Storage.getCookies", "Storage.getCookies", "Storage.getCookies", "Browser.close"])
  expect(profiles(m)).toEqual([])
}), 30_000)

test.concurrent("web-login and web-logout refuse a slot that is not there, a bad name and a provider without a site, starting no browser", on(async (m) => {
  const browser = fakeBrowser(m, "chrome", { cookies: [SESSION] })
  m.env.KYORA_SWITCH_BROWSER = browser.path
  m.putSlot("claude", "work", { account: "a@acme.dev" })
  for (const command of ["web-login", "web-logout"]) {
    const refusals: [string[], string][] = [
      [["muse", command, "missing"], 'no muse slot "missing"'],
      [["muse", command, "../x"], 'invalid slot name "../x": use letters, digits, dot, dash or underscore'],
      [["muse", command], `${command} needs a slot name`],
      [["claude", command, "work"], `${command} is not available for claude`],
    ]
    for (const [args, why] of refusals) expect(await m.run(...args)).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${why}\n` })
  }
  expect(browser.log()).toEqual([])
}), 30_000)

test.concurrent("a slot removed during the login gets no session", on(async (m, portal) => {
  putSlot(m, "work")
  portal.accepts = () => {
    rmSync(m.slot("muse", "work"), { recursive: true })
    return true
  }
  const browser = fakeBrowser(m, "chrome", { cookies: [SESSION] })
  expect(await webLogin(m, "work", browser.path)).toMatchObject({ code: 2, out: "", err: `${opening(browser.path)}${WAITING}[kyora-switch] muse slot "work" was removed during the login; nothing saved\n` })
  expect(m.exists(m.slot("web-sessions"))).toBe(false)
}), 30_000)

test.concurrent("a session the site refuses, or answers with a redirect, is not kept, nor asked about again while it stays the same", on(async (m) => {
  const site = startVendor(({ headers }) => {
    const status = Number(/llama_dev_sess=(\d+)/.exec(headers.cookie ?? "")![1])
    return new Response(null, { status, headers: status === 302 ? { location: `${site.url}/login` } : {} })
  })
  m.env.KYORA_MUSE_USAGE_URL = site.url
  try {
    const refused = [401, 403, 302].map((status) => {
      putSlot(m, `slot-${status}`)
      // two more looks at the cookies, then the user gives up
      return webLogin(m, `slot-${status}`, fakeBrowser(m, `refused-${status}`, { cookies: [{ ...SESSION, value: `${status}` }], quitAfter: 3 }).path)
    })
    for (const result of await Promise.all(refused)) {
      expect(result).toMatchObject({ code: 2, out: "" })
      expect(result.err).toEndWith(WAITING + CLOSED)
    }
    expect(site.seen.map(({ path, headers }) => `${path} ${headers.cookie}`).sort()).toEqual([302, 401, 403].map((status) => `/api/auth/me datr=fake-datr; llama_dev_sess=${status}`))
    expect(m.exists(m.slot("web-sessions"))).toBe(false)
  } finally {
    site.stop()
  }
}), 30_000)

test.concurrent("a browser closed before the login ends with nothing kept, what was stored untouched and the profile deleted", on(async (m) => {
  putSlot(m, "work")
  const before = m.read(putWebSession(m, "work"))
  const browser = fakeBrowser(m, "chrome", { quitAfter: 1 })
  expect(await webLogin(m, "work", browser.path)).toMatchObject({ code: 2, out: "", err: opening(browser.path) + WAITING + CLOSED })
  expect(browser.methods()).toEqual(["Browser.getVersion", "Storage.getCookies"])
  const gone = m.write("browsers/quitter", QUIT, 0o755)
  expect(await webLogin(m, "work", gone)).toMatchObject({ code: 2, out: "", err: opening(gone) + CLOSED })
  const unstartable = m.write("browsers/unstartable", "not a program")
  const failed = await webLogin(m, "work", unstartable)
  expect(failed).toMatchObject({ code: 2, out: "" })
  expect(failed.err).toStartWith(opening(unstartable))
  expect(m.read(webSessionFile(m, "work"))).toBe(before)
  expect(profiles(m)).toEqual([])
}), 30_000)

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test.concurrent(`${signal} during the login stops the browser and deletes the profile, saving nothing`, on(async (m) => {
    putSlot(m, "work")
    const browser = fakeBrowser(m, "chrome")
    const login = start(m, "work", browser.path)
    while (!browser.methods().includes("Storage.getCookies")) await Bun.sleep(20)
    expect(m.read(join(browser.profile(), "kyora-switch.pid"))).toBe(`${login.proc.pid}\n`)
    expect(m.mode(browser.profile())).toBe(0o700)
    login.proc.kill(signal)
    expect(await login.done).toMatchObject({ code: 2, out: "", err: `${opening(browser.path)}${WAITING}[kyora-switch] interrupted; nothing saved\n` })
    expect(browser.log().at(-1)).toEqual({ method: "Browser.close" })
    expect(isGone(browser.log()[0]!.pid)).toBe(true)
    expect(m.exists(m.slot("web-sessions"))).toBe(false)
    expect(profiles(m)).toEqual([])
  }), 30_000)
}

test.concurrent("a browser that answers nothing and ignores SIGTERM is killed, five seconds a step, and its profile still deleted", on(async (m) => {
  putSlot(m, "work")
  const browser = fakeBrowser(m, "chrome", { stubborn: true })
  const login = await webLogin(m, "work", browser.path)
  const { pid } = browser.log()[0]!
  const killed = isGone(pid)
  if (!killed) process.kill(pid, "SIGKILL")
  expect(killed).toBe(true)
  expect(login).toMatchObject({ code: 2, out: "", err: `${opening(browser.path)}[kyora-switch] the browser did not answer Browser.getVersion\n` })
  expect(browser.log().slice(1)).toEqual([{ method: "Browser.getVersion" }, { method: "Browser.close" }, { ignored: "SIGTERM" }])
  expect(profiles(m)).toEqual([])
}), 60_000)

test.concurrent("the throwaway profiles of a web-login that died are swept by the next, live ones and others kept", on(async (m) => {
  putSlot(m, "work")
  const dead = Bun.spawn(["/bin/sh", "-c", "exit 0"])
  await dead.exited
  const make = (name: string, owner: string | number | undefined, minutesOld: number) => {
    mkdirSync(m.at("tmp", name, "Default"), { recursive: true })
    if (owner !== undefined) m.write(`tmp/${name}/kyora-switch.pid`, `${owner}\n`)
    const at = Date.now() / 1000 - minutesOld * 60
    utimesSync(m.at("tmp", name), at, at)
  }
  make("kyora-switch-web-dead", dead.pid, 0)
  make("kyora-switch-web-live", process.pid, 120)
  // one with no owner may be starting right now, for an hour
  make("kyora-switch-web-fresh", undefined, 0)
  make("kyora-switch-web-abandoned", undefined, 61)
  make("kyora-switch-web-unnamed", "nobody", 61)
  make("kyora-switch-other", dead.pid, 120)
  expect((await webLogin(m, "work", m.write("browsers/quitter", QUIT, 0o755))).code).toBe(2)
  expect(profiles(m)).toEqual(["kyora-switch-web-fresh", "kyora-switch-web-live"])
  expect(existsSync(m.at("tmp", "kyora-switch-other"))).toBe(true)
}), 30_000)

test.concurrent("KYORA_SWITCH_BROWSER is the browser, and nothing else is tried when it is not a usable one: Firefox never is", on(async (m) => {
  putSlot(m, "work")
  symlinkSync(m.write("browsers/quitter", QUIT, 0o755), m.at("browsers", "chrome"))
  const firefox = m.write("browsers/Firefox.app/Contents/MacOS/firefox", QUIT, 0o755)
  symlinkSync(firefox, m.at("browsers", "disguised"))
  expect((await webLogin(m, "work", m.at("browsers", "chrome"))).err).toBe(opening(m.at("browsers", "chrome")) + CLOSED)
  for (const unusable of [m.at("browsers", "missing"), m.at("browsers"), firefox, m.at("browsers", "disguised")]) {
    expect(await webLogin(m, "work", unusable)).toMatchObject({ code: 2, out: "", err: NO_BROWSER })
  }
}), 30_000)

/** Linux only: on macOS it would find, and open, the real browsers in /Applications */
test.concurrent.skipIf(process.platform === "darwin")("the browser is Chrome or Chromium on the PATH, else Playwright's newest Chromium, else Edge or Brave", on(async (m) => {
  putSlot(m, "work")
  const playwright = (revision: string, path: string) => m.write(`home/.cache/ms-playwright/${revision}/${path}`, QUIT, 0o755)
  const order = [
    ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) => m.at("bin", name)),
    playwright("chromium-1243", "chrome-linux64/chrome"),
    playwright("chromium-999", "chrome-linux/chrome"),
    ...["microsoft-edge", "microsoft-edge-stable", "brave-browser"].map((name) => m.at("bin", name)),
  ]
  for (const path of [...order, m.at("bin", "firefox")]) m.write(path, QUIT, 0o755)
  playwright("chromium_headless_shell-1300", "chrome-linux64/chrome")
  for (const path of order) {
    expect((await m.run("muse", "web-login", "work")).err).toBe(opening(path) + CLOSED)
    rmSync(path)
  }
  expect(await m.run("muse", "web-login", "work")).toMatchObject({ code: 2, out: "", err: NO_BROWSER })
  const elsewhere = m.write("playwright/chromium-1300/chrome-linux/chrome", QUIT, 0o755)
  expect((await m.runWith({ PLAYWRIGHT_BROWSERS_PATH: m.at("playwright") }, "muse", "web-login", "work")).err).toBe(opening(elsewhere) + CLOSED)
}), 30_000)

test.concurrent.skipIf(UNDER_NATIVE && process.platform !== "darwin")("on macOS a session goes into the keychain, and one too long for its stdin into the private file instead, never both", on(async (m, portal) => {
  const item = (slot: string) => m.keychainItem(`kyora-switch.muse-web.${slot}`)
  const inKeychain = (slot: string) => `muse "${slot}" web session saved: macOS keychain: kyora-switch.muse-web.${slot}\n`
  const long = "v".repeat(2000)
  const cookies = (value: string) => ({ cookies: [DATR, { ...STORED, value }], userAgent: "FakeChrome/1.0 (fixture)", savedAt: expect.any(Number) })
  const login = async (slot: string, value: string) => {
    putSlot(m, slot)
    const result = await webLogin(m, slot, fakeBrowser(m, slot, { cookies: [{ ...SESSION, value }] }).path)
    expect(result.code).toBe(0)
    expect(result.all).not.toContain(value)
    return result.out
  }
  m.setKeychainItem("kyora-switch.muse-web.longer", "what it held before")
  putWebSession(m, "shorter")
  const [first, longer, shorter] = await Promise.all([login("first", "fake-web-session"), login("longer", long), login("shorter", "fake-web-session")])

  expect(first).toBe(inKeychain("first"))
  expect(JSON.parse(item("first")!)).toEqual(cookies("fake-web-session"))
  expect(existsSync(webSessionFile(m, "first"))).toBe(false)
  expect(longer).toBe(`muse "longer" web session saved: ${webSessionFile(m, "longer")}\n`)
  expect(m.json(webSessionFile(m, "longer"))).toEqual(cookies(long))
  expect(m.mode(webSessionFile(m, "longer"))).toBe(0o600)
  expect(item("longer")).toBeUndefined()
  expect(shorter).toBe(inKeychain("shorter"))
  expect(JSON.parse(item("shorter")!)).toEqual(cookies("fake-web-session"))
  expect(existsSync(webSessionFile(m, "shorter"))).toBe(false)
  // `security` gets a session over stdin alone, plain or as the hex it also takes
  const calls = m.read("keychain.log").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; stdin?: string })
  const argv = JSON.stringify(calls.map((call) => call.args)).toLowerCase()
  for (const value of ["fake-web-session", long]) {
    expect(argv).not.toContain(value)
    expect(argv).not.toContain(Buffer.from(value).toString("hex"))
  }

  portal.asked()
  expect((await m.run("muse", "usage")).out.match(/70% left/g)).toHaveLength(3)
  expect(new Set(portal.asked().map((line) => line.split("llama_dev_sess=")[1]))).toEqual(new Set(["fake-web-session", long]))
}, { keychain: true }), 30_000)
